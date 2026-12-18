import { TorboxService } from '../debrid/RealDebridService.js';
import { CacheService } from '../debrid/CacheService.js';
import { Logger } from '../utils/logger.js';
import { Stream, StreamRequest, CuratedMagnet } from '../types/index.js';
import { Op } from 'sequelize';
import { Torrent } from '../database/models.js';
import { QualityDetector } from '../lib/qualityDetector.js';
import { CatalogProvider } from '../catalogo/catalogProvider.js';
import { TrackerScrapeService } from '../services/scraper/TrackerScrapeService.js';
import { RemuxDbService } from '../services/mediainfo/RemuxDbService.js';
import { StreamFormatter } from '../stream/streamFormatter.js';
import { StaticResponseService, StaticResponse } from './StaticResponseService.js';
import { StreamStatusException } from './StreamStatusException.js';
import { INDICADORES_INTERNACIONAL_TORRENTS } from '../titulos/TechnicalWords.js';
import { verificarQualidade } from '../lib/filtroQualidadeStream.js';
import { isBadRelease, isBadReleaseForAnime } from '../titulos/badReleaseFilter.js';
import { resolveExternalAnimeId } from '../catalogo/AnimeIdMapper.js';

const LEGENDADO_REGEX = new RegExp(
  '\\b(' + INDICADORES_INTERNACIONAL_TORRENTS
    .filter(w => /^leg/i.test(w))
    .join('|') + ')\\b',
  'i'
);

interface DatabaseStreamResult {
  success: boolean;
  streams: Stream[];
  source: 'database' | 'catalog' | 'scraping';
  processingTime: number;
  StreamsAtuaisBanco: number;
  newestLastSeenMs?: number;
  distinctProviders?: number;
  existingHashes?: Set<string>;
}

interface SeedsCheckEntry {
  ts: number;
  sucesso: boolean;
  seeds: number;
  peers: number;
  size: number;
}

export class StreamHandler {
  private static instance: StreamHandler;
  private readonly torboxService: TorboxService;
  private readonly cacheService: CacheService;
  private readonly logger: Logger;
  private staticResponseService: StaticResponseService;
  private readonly qualityDetector: QualityDetector;
  private readonly streamFormatter: StreamFormatter;
  private readonly catalogProvider: CatalogProvider;

  private readonly seedsCheckedAt = new Map<string, SeedsCheckEntry>();
  private readonly SEEDS_TTL_SUCESSO = 60 * 60 * 1000;
  private readonly SEEDS_TTL_FALHA = 5 * 60 * 1000;
  private readonly SEEDS_BG_CONCURRENCY = 2;
  private readonly SEEDS_BG_TIMEOUT_SEC = 4;
  private readonly SEEDS_CACHE_MAX = 5000;
  private readonly INLINE_ENRICH_MAX_HASHES = 5;
  private readonly INLINE_ENRICH_TIMEOUT_SEC = 2;
  private readonly INLINE_ENRICH_BUDGET_MS = 2500;

  private stats = {
    totalRequests: 0,
    servedFromDatabase: 0,
    servedFromCatalog: 0,
    duplicatesRemoved: 0,
    servedInformativeStreams: 0
  };

  private constructor(baseUrl?: string) {
    this.torboxService = TorboxService.getInstance(baseUrl);
    this.cacheService = new CacheService();
    this.logger = new Logger('StreamHandler');
    this.staticResponseService = new StaticResponseService(baseUrl);
    this.qualityDetector = QualityDetector.getInstance();
    this.streamFormatter = StreamFormatter.getInstance();
    this.catalogProvider = new CatalogProvider();
  }

  public static getInstance(baseUrl?: string): StreamHandler {
    if (!StreamHandler.instance) {
      StreamHandler.instance = new StreamHandler(baseUrl);
    }
    if (baseUrl && StreamHandler.instance.staticResponseService.getBaseUrl() !== baseUrl) {
      StreamHandler.instance.setStaticResponseBaseUrl(baseUrl);
    }
    return StreamHandler.instance;
  }

  public get torbox(): TorboxService {
    return this.torboxService;
  }

  public get catalog(): CatalogProvider {
    return this.catalogProvider;
  }

  public setStaticResponseBaseUrl(baseUrl: string): void {
    this.staticResponseService.setBaseUrl(baseUrl);
    this.torboxService.setStaticResponseBaseUrl(baseUrl);
  }

  public async handleStreamRequest(request: StreamRequest): Promise<{ streams: Stream[] }> {
    const requestId = request.id;
    this.stats.totalRequests++;

    if (!request.apiKey) return { streams: [] };

    try {
      // Converte IDs de anime externos (kitsu:/mal:/anilist:/anidb:) para IMDb canônico (tt...:S:E)
      if (!/^tt\d+/i.test(request.id)) {
        const resolvedAnime = await resolveExternalAnimeId(request.id);
        if (resolvedAnime) {
          request = {
            ...request,
            id: resolvedAnime.canonicalId,
            imdbId: resolvedAnime.imdbId,
            type: resolvedAnime.type,
            isAnime: true,
          };
        }
      }

      const imdbId = this.extractImdbIdFromRequest(request);
      let tmdbTitles: string[] | undefined;
      let tmdbYear: number | undefined;
      let tmdbIsAnime = Boolean(request.isAnime);

      // Tenta pegar títulos do TMDB só pra enriquecer o stream; falha aqui não interrompe nada
      if (imdbId) {
        try {
          const tmdbData = await this.catalogProvider.getTmdbSearchData(imdbId);
          if (tmdbData.imdbTitles?.allTitles?.length) {
            tmdbTitles = tmdbData.imdbTitles.allTitles;
          }
          if (tmdbData.imdbTitles?.year) {
            tmdbYear = tmdbData.imdbTitles.year;
          }
          if (tmdbData.imdbTitles?.isAnime) {
            tmdbIsAnime = true;
          }
        } catch {
          // silencioso de propósito
        }
      }

      if (tmdbIsAnime && !request.isAnime) {
        request = { ...request, isAnime: true };
      }

      const dbResult = await this.getStreamsFromDatabase(request, tmdbYear, tmdbIsAnime);
      if (dbResult.success && dbResult.streams.length > 0) {
        this.stats.servedFromDatabase++;

        const originalCount = dbResult.streams.length;

        const deduped = this.catalogProvider.removeDuplicatesByInfoHash(dbResult.streams);

        this.stats.duplicatesRemoved += originalCount - deduped.length;

        const withCacheStatus = await this.annotateTorboxCacheStatus(deduped, request.apiKey, request);
        const sorted = this.streamFormatter.sortStreamsByQuality(withCacheStatus);

        this.registerTitlesForStreams(sorted, tmdbTitles, tmdbYear);

        // Dispara refresh em background (sem atrasar a resposta) quando os dados do banco
        // estiverem antigos ou escassos, para buscar novos releases nas demais fontes.
        const ageMs = dbResult.newestLastSeenMs ? Math.max(0, Date.now() - dbResult.newestLastSeenMs) : Infinity;
        const staleLimitMs = (request.type === 'series' || tmdbIsAnime) ? 6 * 60 * 60 * 1000 : 24 * 60 * 60 * 1000;
        const sparseAgeMs = 10 * 60 * 1000;
        const isStale = ageMs > staleLimitMs;
        const isSparse = (sorted.length < 4 || (!tmdbIsAnime && (dbResult.distinctProviders ?? 0) < 2)) && ageMs > sparseAgeMs;
        if (isStale || isSparse) {
          const reason = isStale
            ? `stale_${Math.round(ageMs / 3600000)}h`
            : `sparse_${sorted.length}streams_${dbResult.distinctProviders ?? 0}prov`;
          void this.catalogProvider.refreshInBackground(request, dbResult.existingHashes, reason);
        }

        return { streams: sorted };
      }

      const catalogResult = await this.getStreamsFromCatalog(request);
      if (catalogResult.success && catalogResult.streams.length > 0) {
        this.stats.servedFromCatalog++;
        const originalCount = catalogResult.streams.length;
        const deduped = this.catalogProvider.removeDuplicatesByInfoHash(catalogResult.streams);
        this.stats.duplicatesRemoved += originalCount - deduped.length;
        const withCacheStatus = await this.annotateTorboxCacheStatus(deduped, request.apiKey, request);
        const sorted = this.streamFormatter.sortStreamsByQuality(withCacheStatus);
        this.registerTitlesForStreams(sorted, tmdbTitles, tmdbYear);
        return { streams: sorted };
      }

      this.logger.info('📭 Nada encontrado', {
        requestId,
        imdbId,
        type: request.type,
        dbStreams: dbResult.streams.length,
        catalogStreams: catalogResult.streams.length,
      });

      return { streams: [] };
    } catch (error) {
      this.logger.error('Falha no processamento', {
        requestId,
        error: error instanceof Error ? error.message : 'Erro desconhecido'
      });

      if (error instanceof StreamStatusException) {
        const informativeStream = this.createInformativeStreamFromException(error, requestId);
        this.stats.servedInformativeStreams++;
        return { streams: [informativeStream] };
      }

      const errorStream = this.staticResponseService.createInformativeStream(
        StaticResponse.FAILED_UNEXPECTED,
        requestId
      );
      return { streams: [this.convertToStreamFormat(errorStream)] };
    }
  }

  // Verifica se um hash precisa ser re-checado. Sucesso tem TTL longo, falha tem TTL curto.
  private precisaChecarSeeds(hash: string, agora: number): boolean {
    const entry = this.seedsCheckedAt.get(hash);
    if (!entry) return true;
    const ttl = entry.sucesso ? this.SEEDS_TTL_SUCESSO : this.SEEDS_TTL_FALHA;
    return (agora - entry.ts) > ttl;
  }

  // Eviction FIFO quando o cache estoura — descarta as entradas mais antigas.
  private evictSeedsCache(): void {
    if (this.seedsCheckedAt.size <= this.SEEDS_CACHE_MAX) return;
    const remover = this.seedsCheckedAt.size - this.SEEDS_CACHE_MAX;
    const iter = this.seedsCheckedAt.keys();
    for (let i = 0; i < remover; i++) {
      const next = iter.next();
      if (next.done) break;
      this.seedsCheckedAt.delete(next.value);
    }
  }

  // Persiste seeds, peers e/ou size descobertos no PostgreSQL sem sobrescrever valores já preenchidos com zero.
  private async persistMetadataToDb(hash: string, seeds: number, size: number, peers = 0): Promise<void> {
    if (seeds <= 0 && size <= 0 && peers <= 0) return;
    try {
      const swarmUpdate: Record<string, any> = {};
      if (seeds > 0) swarmUpdate.seeders = seeds;
      if (peers > 0) swarmUpdate.peers = peers;
      if (Object.keys(swarmUpdate).length > 0) {
        await Torrent.update(swarmUpdate, { where: { infoHash: hash } }).catch(() => { });
      }
      if (size > 0) {
        await Torrent.update(
          { size },
          {
            where: {
              infoHash: hash,
              [Op.or]: [{ size: { [Op.is]: null } }, { size: { [Op.lte]: 0 } }],
            } as any,
          }
        ).catch(() => { });
      }
    } catch {
      // silencioso
    }
  }

  // Dispara em background a checagem de seeders e tamanho via torrentinfo. Não bloqueia a resposta.
  private fireAndForgetSeeders(hashesInput: string[], apiKey: string): void {
    const hashes = [...new Set(
      hashesInput
        .map(h => (h || '').toLowerCase())
        .filter((h): h is string => typeof h === 'string' && h.length >= 32)
    )];

    const agora = Date.now();
    const paraChecar = hashes.filter(h => this.precisaChecarSeeds(h, agora));

    if (paraChecar.length === 0) return;

    void this.enrichSeedersEmBackground(paraChecar, apiKey).catch(() => { });
  }

  // Busca seeds e size reais com concorrência limitada. Marca o hash só após a resposta:
  // (seeds > 0 || size > 0) = sucesso (TTL longo); ambos 0 = falha (TTL curto); exceção de rede = não marca.
  private async enrichSeedersEmBackground(hashes: string[], apiKey: string): Promise<void> {
    const start = Date.now();
    let atualizados = 0;
    let vazios = 0;
    let erros = 0;

    for (let i = 0; i < hashes.length; i += this.SEEDS_BG_CONCURRENCY) {
      const batch = hashes.slice(i, i + this.SEEDS_BG_CONCURRENCY);

      await Promise.all(batch.map(async hash => {
        try {
          const meta = await this.torboxService.getTorrentMetadataByHash(hash, apiKey, this.SEEDS_BG_TIMEOUT_SEC);

          if (meta === null) {
            erros++;
          } else if (meta.seeds > 0 || meta.peers > 0 || meta.size > 0) {
            await this.persistMetadataToDb(hash, meta.seeds, meta.size, meta.peers);
            atualizados++;
            this.seedsCheckedAt.set(hash, {
              ts: Date.now(),
              sucesso: true,
              seeds: meta.seeds,
              peers: meta.peers,
              size: meta.size,
            });
          } else {
            vazios++;
            this.seedsCheckedAt.set(hash, {
              ts: Date.now(),
              sucesso: false,
              seeds: 0,
              peers: 0,
              size: 0,
            });
          }
        } catch {
          erros++;
        }
      }));
    }

    this.evictSeedsCache();

    this.logger.debug('METADATA_BG', {
      hashes: hashes.length,
      atualizados,
      vazios,
      erros,
      durationMs: Date.now() - start,
      cacheSize: this.seedsCheckedAt.size,
    });
  }

  private extractStreamInfoHash(stream: Stream): string | null {
    if (stream.infoHash && /^[a-f0-9]{40}$/i.test(stream.infoHash)) {
      return stream.infoHash.toLowerCase();
    }
    if (stream.url) {
      const m = stream.url.match(/\/resolve\/torbox\/[^/]+\/([a-f0-9]{40})(?:\/|$|\?)/i);
      if (m) return m[1].toLowerCase();
    }
    return null;
  }

  /**
   * 1) Consulta em lote o status de cache + tamanho exato no TorBox (/torrents/checkcached).
   * 2) Aplica metadados já conhecidos do cache em memória (`seedsCheckedAt`) e do `checkcached`.
   * 3) Para streams ainda sem `seeders` ou `videoSize`, faz enriquecimento rápido inline
   *    (até 5 hashes em paralelo, teto de 2.5s) via `/torrents/torrentinfo` e deixa o restante
   *    em background, persistindo `seeders` e `size` no PostgreSQL.
   */
  private async annotateTorboxCacheStatus(streams: Stream[], apiKey?: string, request?: StreamRequest): Promise<Stream[]> {
    if (streams.length === 0) return streams;

    const hashes = streams
      .map(s => this.extractStreamInfoHash(s))
      .filter((h): h is string => !!h);

    const hashesNeedingSwarm = streams
      .filter(s => {
        const hasSeeds = typeof s.behaviorHints?.seeders === 'number' && s.behaviorHints.seeders > 0;
        const hasPeers = typeof s.behaviorHints?.peers === 'number' && s.behaviorHints.peers > 0;
        return !hasSeeds || !hasPeers;
      })
      .map(s => this.extractStreamInfoHash(s))
      .filter((h): h is string => !!h);

    const imdbIdForRemux = request ? this.extractImdbIdFromRequest(request) : null;
    const seMatch = request?.type === 'series' ? request.id.match(/tt\d+:(\d+):(\d+)/) : null;
    const remuxSeason = seMatch ? parseInt(seMatch[1], 10) : undefined;
    const remuxEpisode = seMatch ? parseInt(seMatch[2], 10) : undefined;
    const itemsNeedingRemux = imdbIdForRemux
      ? streams
          .map(s => {
            const hash = this.extractStreamInfoHash(s);
            if (!hash) return null;
            const missingSize = !(typeof s.behaviorHints?.videoSize === 'number' && s.behaviorHints.videoSize > 0);
            if (!missingSize) return null;
            return {
              infoHash: hash,
              filename: s.behaviorHints?.filename,
              fileIdx: s.fileIdx,
              size: s.behaviorHints?.videoSize,
            };
          })
          .filter((x): x is NonNullable<typeof x> => x !== null)
      : [];

    // Roda em paralelo: TorBox checkcached + BEP-15 UDP tracker scrape + RemuxDB (via Gluetun)
    const [cachedMap, udpSwarmMap, remuxMap] = await Promise.all([
      apiKey && hashes.length > 0
        ? this.torboxService.checkCachedHashes(hashes, apiKey)
        : Promise.resolve(new Map<string, { cached: boolean; size?: number; name?: string }>()),
      hashesNeedingSwarm.length > 0
        ? TrackerScrapeService.getInstance().scrapeHashes(hashesNeedingSwarm, { timeoutMs: 1200 })
        : Promise.resolve(new Map<string, { seeds: number; peers: number }>()),
      imdbIdForRemux && itemsNeedingRemux.length > 0
        ? RemuxDbService.getInstance().enrichHashesForImdb(imdbIdForRemux, itemsNeedingRemux, remuxSeason, remuxEpisode, 1500)
        : Promise.resolve(new Map<string, { size?: number }>()),
    ]);

    const agora = Date.now();

    // 1. Primeira passada: aplica checkcached (cached + size), UDP tracker scrape (seeds + peers), RemuxDB (size) e cache em memória
    let annotated = streams.map(stream => {
      const hash = this.extractStreamInfoHash(stream);
      const cachedInfo = hash ? cachedMap.get(hash) : undefined;
      const udpStats = hash ? udpSwarmMap.get(hash) : undefined;
      const remuxInfo = hash ? remuxMap.get(hash) : undefined;
      const memMeta = hash ? this.seedsCheckedAt.get(hash) : undefined;
      const memValido = memMeta && (agora - memMeta.ts) <= (memMeta.sucesso ? this.SEEDS_TTL_SUCESSO : this.SEEDS_TTL_FALHA);

      const isCached = stream.behaviorHints?.cached === true || Boolean(cachedInfo?.cached);
      const baseName = (stream.name || 'ProwJack').replace(/^\[TB[⚡⏳]\]\s*/u, '');
      const badge = isCached ? '[TB⚡]' : '[TB⏳]';

      const extraSize =
        cachedInfo?.size ||
        (remuxInfo?.size && remuxInfo.size > 0 ? remuxInfo.size : undefined) ||
        (memValido && memMeta.size > 0 ? memMeta.size : undefined);
      const extraSeeds =
        (udpStats && udpStats.seeds > 0 ? udpStats.seeds : undefined) ??
        (memValido && memMeta.seeds > 0 ? memMeta.seeds : undefined);
      const extraPeers =
        (udpStats && udpStats.peers > 0 ? udpStats.peers : undefined) ??
        (memValido && memMeta.peers > 0 ? memMeta.peers : undefined);

      // Persiste no PostgreSQL em background qualquer dado novo descoberto (size, seeds ou peers)
      if (hash) {
        const saveSize = extraSize && extraSize > 0 && !(stream.behaviorHints?.videoSize > 0) ? extraSize : 0;
        const saveSeeds = extraSeeds && !(stream.behaviorHints?.seeders > 0) ? extraSeeds : 0;
        const savePeers = extraPeers && !(stream.behaviorHints?.peers > 0) ? extraPeers : 0;
        if (saveSize > 0 || saveSeeds > 0 || savePeers > 0) {
          void this.persistMetadataToDb(hash, saveSeeds, saveSize, savePeers);
        }
      }

      let updated: Stream = {
        ...stream,
        name: `${badge} ${baseName}`,
        behaviorHints: {
          ...(stream.behaviorHints || {}),
          service: 'torbox',
          cached: isCached,
        },
      };

      if (extraSize || extraSeeds || extraPeers) {
        updated = this.streamFormatter.applyMetadataToStream(updated, {
          sizeBytes: extraSize,
          seeds: extraSeeds,
          peers: extraPeers,
        });
      }

      return updated;
    });

    // 2. Fallback via TorBox /torrents/torrentinfo apenas para streams que AINDA estão sem size ou sem seeds+peers
    if (apiKey) {
      const missingHashes: string[] = [];
      const seenMissing = new Set<string>();

      for (const s of annotated) {
        const hash = this.extractStreamInfoHash(s);
        if (!hash || seenMissing.has(hash)) continue;
        const missingSize = !(typeof s.behaviorHints?.videoSize === 'number' && s.behaviorHints.videoSize > 0);
        const missingSwarm =
          !(typeof s.behaviorHints?.seeders === 'number' && s.behaviorHints.seeders > 0) &&
          !(typeof s.behaviorHints?.peers === 'number' && s.behaviorHints.peers > 0);
        if ((missingSize || missingSwarm) && this.precisaChecarSeeds(hash, agora)) {
          seenMissing.add(hash);
          missingHashes.push(hash);
        }
      }

      if (missingHashes.length > 0) {
        const inlineBatch = missingHashes.slice(0, this.INLINE_ENRICH_MAX_HASHES);
        const bgBatch = missingHashes.slice(this.INLINE_ENRICH_MAX_HASHES);
        const inlineResults = new Map<string, { seeds: number; peers: number; size: number }>();

        const inlineTasks = Promise.all(
          inlineBatch.map(async hash => {
            const meta = await this.torboxService.getTorrentMetadataByHash(
              hash,
              apiKey,
              this.INLINE_ENRICH_TIMEOUT_SEC
            );
            if (meta === null) return;
            const ok = meta.seeds > 0 || meta.peers > 0 || meta.size > 0;
            this.seedsCheckedAt.set(hash, {
              ts: Date.now(),
              sucesso: ok,
              seeds: meta.seeds,
              peers: meta.peers,
              size: meta.size,
            });
            if (ok) {
              inlineResults.set(hash, { seeds: meta.seeds, peers: meta.peers, size: meta.size });
              void this.persistMetadataToDb(hash, meta.seeds, meta.size, meta.peers);
            }
          })
        );

        let budgetTimer: NodeJS.Timeout | undefined;
        await Promise.race([
          inlineTasks.finally(() => { if (budgetTimer) clearTimeout(budgetTimer); }),
          new Promise<void>(resolve => {
            budgetTimer = setTimeout(resolve, this.INLINE_ENRICH_BUDGET_MS);
          }),
        ]);

        this.evictSeedsCache();

        if (inlineResults.size > 0) {
          annotated = annotated.map(stream => {
            const hash = this.extractStreamInfoHash(stream);
            const found = hash ? inlineResults.get(hash) : undefined;
            if (!found) return stream;
            return this.streamFormatter.applyMetadataToStream(stream, {
              sizeBytes: found.size > 0 ? found.size : undefined,
              seeds: found.seeds > 0 ? found.seeds : undefined,
              peers: found.peers > 0 ? found.peers : undefined,
            });
          });
        }

        // Restante segue em background sem travar a resposta
        if (bgBatch.length > 0) {
          this.fireAndForgetSeeders(bgBatch, apiKey);
        }
      }
    }

    return annotated;
  }

  // Guarda os títulos TMDB no cache do Torbox pra usar no fallback de nome de arquivo.
  private registerTitlesForStreams(streams: Stream[], titles?: string[], year?: number): void {
    if (!titles || titles.length === 0) return;

    const enrichedTitles = year
      ? titles.map(t => `${t} ${year}`)
      : titles;

    for (const stream of streams) {
      if (stream.infoHash) {
        try {
          this.torboxService.setTitlesForHash(stream.infoHash, enrichedTitles);
        } catch {
          // silencioso de propósito
        }
      }
    }
  }

  private createInformativeStreamFromException(exception: StreamStatusException, requestId: string): Stream {
    const informativeStream = this.staticResponseService.createInformativeStream(
      exception.staticResponse,
      requestId
    );
    return this.convertToStreamFormat(informativeStream);
  }

  private convertToStreamFormat(informativeStream: any): Stream {
    return {
      name: informativeStream.name || 'ProwJack - Mensagem Informativa',
      description: informativeStream.description || informativeStream.title || 'Mensagem informativa do addon ProwJack',
      url: informativeStream.url || 'data:text/plain,ProwJack%20-%20Mensagem%20informativa',
      behaviorHints: { notWebReady: false, bingeGroup: 'pj-info' },
    };
  }

  private async getStreamsFromDatabase(request: StreamRequest, tmdbYear?: number, isAnime = false): Promise<DatabaseStreamResult> {
    const startTime = Date.now();
    try {
      const imdbId = this.extractImdbIdFromRequest(request);
      if (!imdbId) return {
        StreamsAtuaisBanco: 0,
        success: false,
        streams: [],
        source: 'database',
        processingTime: Date.now() - startTime
      };

      const where: any = {
        [Op.or]: [
          { imdbId },
          {
            imdbIds: {
              [Op.contains]: imdbId
            }
          },
        ],
      };

      if (request.type === 'series') {
        const seasonMatch = request.id.match(/tt\d+:(\d+):(\d+)/);
        if (seasonMatch) {
          const season = parseInt(seasonMatch[1]);
          const episode = parseInt(seasonMatch[2]);

          // Temporada: aceita range [imdbSeason, imdbSeasonEnd] ou torrent sem season declarada.
          where[Op.and] = [
            {
              [Op.or]: [
                { imdbSeason: null },
                {
                  [Op.and]: [
                    { imdbSeason: { [Op.lte]: season } },
                    { imdbSeasonEnd: { [Op.gte]: season } },
                  ],
                },
              ],
            },
            {
              [Op.or]: [
                { imdbEpisodeStart: null },
                { imdbEpisodeEnd: null },
                {
                  imdbEpisodeStart: { [Op.lte]: episode },
                  imdbEpisodeEnd: { [Op.gte]: episode },
                },
              ],
            },
          ];
        }
      }

      // Para animes, considera apenas resultados provenientes de StremThru e Bitmagnet
      // (exclui BeTor e scrapers nativos HTML que costumam misturar filmes e episódios).
      if (isAnime) {
        where.provider = {
          [Op.or]: [
            { [Op.like]: 'StremThru%' },
            { [Op.like]: 'Bitmagnet%' },
          ],
        };
      }

      // Ele salva o numero de quantos torrents tem no banco salvos. Antes do filtro de qualidade passar por ele.
      const totalNoBanco = await Torrent.count({ where })
      console.log('TotalNoBanco:', totalNoBanco)


      // Aqui funciona a lógica irada de filtro de qualidade, ou melhor, onde acontece a decisão.
      const filtrarQualidades = request.config?.quality

      //Se os um dos dois for valor, ele roda o código. No caso é para previnir undefined.
      if (filtrarQualidades && filtrarQualidades.every(function (item) {
        const resultadoItem = verificarQualidade(item)

        return resultadoItem
      })) {
        where.qualidade = [...filtrarQualidades, 'HD']
      }

      const torrents = await Torrent.findAll({
        where,
        limit: request.type === 'movie' ? 20 : 30,
        order: [['seeders', 'DESC']],
        raw: true
      });

      // Enriquecimento de seeders/size agora acontece no annotateTorboxCacheStatus (inline rápido + background)

      const dubbedStreams: Stream[] = [];
      const animeSubStreams: Stream[] = [];

      for (const t of torrents) {
        const idioma = (t.idioma || '').toLowerCase();
        const titleLower = (t.title || '').toLowerCase();
        const isLegendado = idioma === 'legendado' || LEGENDADO_REGEX.test(titleLower);

        if (idioma === 'en' || idioma === 'es' || idioma === 'fr') continue;

        if (!isLegendado && !isBadRelease(t.title)) {
          const stream = await this.convertTorrentToStream(t, request, tmdbYear);
          if (stream && !isBadRelease(stream.behaviorHints?.filename, stream.description || stream.title)) {
            dubbedStreams.push(stream);
          }
          continue;
        }

        if (isAnime && isLegendado && !isBadReleaseForAnime(t.title)) {
          const stream = await this.convertTorrentToStream({ ...t, idioma: 'Legendado' }, request, tmdbYear);
          if (stream && !isBadReleaseForAnime(stream.behaviorHints?.filename, stream.description || stream.title)) {
            animeSubStreams.push(stream);
          }
        }
      }

      const existingHashes = new Set<string>();
      const providersSet = new Set<string>();
      let newestLastSeenMs = 0;

      for (const t of torrents as any[]) {
        if (t.infoHash) existingHashes.add(String(t.infoHash).toLowerCase());
        if (t.provider) providersSet.add(String(t.provider).split('·')[0].trim().toLowerCase());
        const ts = t.lastSeen ? new Date(t.lastSeen).getTime() : 0;
        if (Number.isFinite(ts) && ts > newestLastSeenMs) newestLastSeenMs = ts;
      }

      const streams = dubbedStreams.length > 0 ? dubbedStreams : (isAnime ? animeSubStreams : []);

      return {
        success: true, streams,
        source: 'database',
        processingTime: Date.now() - startTime,
        StreamsAtuaisBanco: totalNoBanco,
        newestLastSeenMs: newestLastSeenMs || undefined,
        distinctProviders: providersSet.size,
        existingHashes,
      };

    } catch (error) {
      this.logger.error('Erro na busca no banco', {
        error: error instanceof Error ? error.message : 'Erro desconhecido',
        tempo: Date.now() - startTime
      });
      return { success: false, streams: [], source: 'database', processingTime: Date.now() - startTime, StreamsAtuaisBanco: 0 };
    }
  }

  private async convertTorrentToStream(torrent: any, request: StreamRequest, tmdbYear?: number): Promise<Stream | null> {
    try {
      const quality = torrent.qualidade || this.qualityDetector.extractQualityFromFilename(torrent.title);

      let season: number | undefined;
      let episode: number | undefined;

      if (request.type === 'series') {
        const match = request.id.match(/tt\d+:(\d+):(\d+)/);
        if (match) {
          season = parseInt(match[1]);
          episode = parseInt(match[2]);
        }
      }

      const magnetCompleto = torrent.magnet || `magnet:?xt=urn:btih:${torrent.infoHash}`;

      const torrentWithMagnet = {
        ...torrent,
        magnet: magnetCompleto,
        magnet_link: magnetCompleto,
        quality,
        language: torrent.idioma || 'PT-BR',
      };

      const streams = await this.streamFormatter.createMultipleQualityStreams(
        torrentWithMagnet,
        request,
        null,
        request.type,
        season,
        episode,
        false,
        0,
        undefined,
        undefined,
        tmdbYear
      );

      return streams[0] || null;
    } catch (error) {
      this.logger.error('Erro ao converter torrent para stream', {
        error: error instanceof Error ? error.message : 'Erro desconhecido'
      });
      return null;
    }
  }

  private async getStreamsFromCatalog(request: StreamRequest): Promise<DatabaseStreamResult> {
    const startTime = Date.now();
    try {
      const streams = await this.catalogProvider.getStreamsFromCatalog(request);
      return { success: true, streams, source: 'catalog', processingTime: Date.now() - startTime, StreamsAtuaisBanco: 0 };
    } catch (error) {
      return { success: false, streams: [], source: 'catalog', processingTime: Date.now() - startTime, StreamsAtuaisBanco: 0 };
    }
  }

  private extractImdbIdFromRequest(request: StreamRequest): string | null {
    if (request.imdbId) return request.imdbId;
    const imdbMatch = request.id.match(/^(tt\d+)/);
    return imdbMatch ? imdbMatch[1] : null;
  }

  public clearCache(): void {
    this.cacheService.clear();
    this.catalogProvider.clearTmdbCache();
    this.seedsCheckedAt.clear();
  }

  public getStats() {
    return {
      totalRequests: this.stats.totalRequests,
      servedFromDatabase: this.stats.servedFromDatabase,
      servedFromCatalog: this.stats.servedFromCatalog,
      servedInformativeStreams: this.stats.servedInformativeStreams,
      duplicatesRemoved: this.stats.duplicatesRemoved,
      seedsCheckedHashes: this.seedsCheckedAt.size,
    };
  }
}