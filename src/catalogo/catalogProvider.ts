import { QualityDetector } from '../lib/qualityDetector.js';
import { StreamFormatter } from '../stream/streamFormatter.js';
import { Stream } from '../types/index.js';
import { analisarMagnet } from '../magnet/magnetHelper.js';
import { Logger } from '../utils/logger.js';
import { TorrentScraperService } from '../services/scraper/TorrentScraperService.js';
import { TrackerScrapeService } from '../services/scraper/TrackerScrapeService.js';
import { RemuxDbService } from '../services/mediainfo/RemuxDbService.js';
import { ImdbScraperService, ImdbTitles } from '../catalogo/ImdbScraperService.js';
import { TitleFilter } from '../titulos/titleFilter.js';
import { AutoMagnetService } from '../debrid/AutoMagnetService.js';
import { metricsService } from '../catalogo/MetricsService.js';
import { INDICADORES_INTERNACIONAL_TORRENTS, extrairRangeEpisodios, temporadaAlvoNoRange, normalizarTexto, isCollectionTitle, TipoConteudo } from '../titulos/TechnicalWords.js';
import { detectarReleaseRuim, isBadReleaseForAnime } from '../titulos/badReleaseFilter.js';

const LEGENDADO_REGEX = new RegExp(
  '\\b(' + INDICADORES_INTERNACIONAL_TORRENTS
    .filter(w => /^leg/i.test(w))
    .join('|') + ')\\b',
  'i'
);

interface ScrapedTorrent {
  title: string;
  htmlTitle?: string;
  canonicalName?: string;
  infoHash?: string;
  originalTitle?: string;
  year?: number;
  years?: number[];
  magnet: string;
  seeders: number;
  leechers: number;
  size: string;
  sizeInBytes?: number;
  quality: string;
  provider: string;
  language: string;
  type: 'movie' | 'series';
  episode?: number;
  imdbConfirmed?: boolean;
}

export interface TmdbSearchData {
  searchTitle: string;
  imdbTitles: ImdbTitles | null;
  seasonYear: number | null;
  mediaType: string | null;
}

interface CacheEntry<T> {
  data: T;
  timestamp: number;
}

export class CatalogProvider {
  private readonly logger: Logger;
  private readonly qualityDetector: QualityDetector;
  private readonly streamFormatter: StreamFormatter;
  private readonly torrentScraper: TorrentScraperService;
  private readonly imdbScraper: ImdbScraperService;
  private readonly titleFilter: TitleFilter;
  private readonly autoMagnetService: AutoMagnetService;

  private readonly streamCache = new Map<string, CacheEntry<Stream[]> & { isEmpty: boolean }>();
  private readonly STREAM_TTL = 6 * 60 * 60 * 1000;
  private readonly STREAM_EMPTY_TTL = 10 * 1000;
  private readonly MAX_STREAM_CACHE_SIZE = 5000;

  private readonly inFlightScraping: Set<string> = new Set();
  private readonly inFlightLivePromises = new Map<string, Promise<Stream[]>>();
  private readonly inFlightBackground = new Set<string>();
  private readonly bgRefreshCooldown = new Map<string, number>();
  private readonly BG_REFRESH_COOLDOWN_MS = 30 * 60 * 1000;
  private readonly BG_REFRESH_COOLDOWN_MAX = 3000;

  private cleanupTimer: ReturnType<typeof setInterval> | null = null;
  private readonly CACHE_CLEANUP_INTERVAL = 5 * 60 * 1000;

  constructor() {
    this.logger = new Logger('CatalogProvider');
    this.qualityDetector = QualityDetector.getInstance();
    this.streamFormatter = StreamFormatter.getInstance();
    this.torrentScraper = new TorrentScraperService();
    this.imdbScraper = ImdbScraperService.getInstance();
    this.titleFilter = TitleFilter.getInstance();
    this.autoMagnetService = new AutoMagnetService();
    this.startCacheCleanup();
  }

  private startCacheCleanup(): void {
    if (this.cleanupTimer) return;
    this.cleanupTimer = setInterval(() => {
      const now = Date.now();

      for (const [key, entry] of this.streamCache.entries()) {
        const ttl = entry.isEmpty ? this.STREAM_EMPTY_TTL : this.STREAM_TTL;
        if (now - entry.timestamp > ttl) {
          this.streamCache.delete(key);
        }
      }
    }, this.CACHE_CLEANUP_INTERVAL);
    this.cleanupTimer.unref?.();
  }

  private getFromMap<T>(
    map: Map<string, CacheEntry<T>>,
    key: string,
    ttl: number
  ): T | null {
    const entry = map.get(key);
    if (!entry) return null;
    if (Date.now() - entry.timestamp > ttl) {
      map.delete(key);
      return null;
    }
    return entry.data;
  }

  private setToMap<T>(
    map: Map<string, CacheEntry<T>>,
    key: string,
    data: T,
    maxSize: number
  ): void {
    if (map.size >= maxSize) {
      const firstKey = map.keys().next().value;
      if (firstKey) map.delete(firstKey);
    }
    map.set(key, { data, timestamp: Date.now() });
  }

  async getTmdbSearchData(imdbId: string, season?: number): Promise<TmdbSearchData> {
    let imdbTitles: ImdbTitles | null = null;
    let searchTitle = '';
    let seasonYear: number | null = null;
    let mediaType: string | null = null;

    try {
      imdbTitles = await this.imdbScraper.getTitlesFromImdbId(imdbId, season);
      if (imdbTitles?.allTitles.length) {
        searchTitle = imdbTitles.allTitles[imdbTitles.allTitles.length - 1] || imdbTitles.allTitles[0];
        seasonYear = imdbTitles.year || null;
        mediaType = imdbTitles.mediaType || null;
      }
    } catch (error) {
      this.logger.warn('Erro ao obter dados TMDB', { imdbId, season, error: error instanceof Error ? error.message : 'Erro' });
    }

    return { searchTitle, imdbTitles, seasonYear, mediaType };
  }

  async getSeasonYear(imdbId: string, season: number): Promise<number | null> {
    const tmdb = await this.getTmdbSearchData(imdbId, season);
    return tmdb.seasonYear;
  }

  async getStreamsFromCatalog(request: any): Promise<Stream[]> {
    const { season, episode } = this.extractSeasonEpisodeFromRequest(request);
    const cacheKey = this.generateCacheKey(request, season, episode);

    const cached = this.getFromCache(cacheKey);
    if (cached !== null) {
      this.logger.debug('CATALOG_CACHE_HIT', { cacheKey, totalStreams: cached.length });
      return this.streamFormatter.sortStreamsByQuality(cached);
    }

    const inFlightKey = this.generateInFlightKey(request, season, episode);
    const existingLive = this.inFlightLivePromises.get(inFlightKey);
    if (existingLive) {
      this.logger.info('⏳ Aguardando scraping em andamento (coalescing)', {
        inFlightKey,
        imdbId: request.imdbId || request.id,
      });
      return existingLive;
    }

    this.logger.debug('CATALOG_START', {
      cacheKey,
      temCache: false,
      request: { id: request.id, imdbId: request.imdbId, type: request.type }
    });

    const livePromise = (async (): Promise<Stream[]> => {
      this.markScrapingStart(request, season, episode);
      try {
        const scraped = await this.performIntelligentScraping(request, season, episode);
        const uniqueStreams = this.removeDuplicatesByInfoHash(scraped);
        const sorted = this.streamFormatter.sortStreamsByQuality(uniqueStreams);
        sorted.forEach(s => metricsService.recordStreamReturned(request.type, this.extractStreamQuality(s)));
        this.logger.info('📋 Catálogo', {
          imdbId: request.imdbId || request.id,
          season,
          episode,
          total: sorted.length,
          qualidades: [...new Set(sorted.map(s => this.extractStreamQuality(s)))],
        });
        this.saveToCache(cacheKey, sorted);
        return sorted;
      } finally {
        this.markScrapingEnd(request, season, episode);
        this.inFlightLivePromises.delete(inFlightKey);
      }
    })();

    this.inFlightLivePromises.set(inFlightKey, livePromise);
    return livePromise;
  }

  private getLiveScraperSoftTimeoutMs(): number {
    const raw = parseInt(process.env.SCRAPER_SOFT_TIMEOUT_MS || '6000', 10);
    if (!Number.isFinite(raw) || raw < 0) return 6000;
    return raw;
  }

  public async warmCatalogItem(
    imdbId: string,
    type: 'movie' | 'series',
    season?: number,
    episode?: number,
    onlyFastSources = false,
    isAnime = false
  ): Promise<{ scraped: number; saved: number; skippedInFlight?: boolean }> {
    const request = {
      id: type === 'series' && season !== undefined
        ? `${imdbId}:${season}:${episode ?? 1}`
        : imdbId,
      imdbId,
      type,
      isAnime,
    };

    const shouldScrape = await this.shouldAttemptScraping(request, season, episode);
    if (!shouldScrape) {
      return { scraped: 0, saved: 0, skippedInFlight: true };
    }

    this.markScrapingStart(request, season, episode);
    try {
      // Warmer já roda em segundo plano — espera todos os scrapers sem corte rápido
      const { scrapedCount, valid } = await this.scrapeValidateAndSave(
        request, season, episode, 0, onlyFastSources
      );
      return { scraped: scrapedCount, saved: valid.length };
    } finally {
      this.markScrapingEnd(request, season, episode);
    }
  }

  /**
   * Atualiza um título em segundo plano (sem bloquear a resposta servida do PostgreSQL)
   * usando todas as fontes sem corte rápido, respeitando cooldown por item/episódio.
   */
  public async refreshInBackground(
    request: any,
    existingHashes?: Set<string>,
    reason = 'stale_or_sparse'
  ): Promise<void> {
    const { season, episode } = this.extractSeasonEpisodeFromRequest(request);
    const imdbId = this.extractBaseImdbId(request.imdbId || request.id);
    if (!imdbId) return;

    const bgKey = this.generateInFlightKey(request, season, episode);
    const now = Date.now();
    const lastRefresh = this.bgRefreshCooldown.get(bgKey);
    if (lastRefresh && now - lastRefresh < this.BG_REFRESH_COOLDOWN_MS) {
      return;
    }
    if (this.inFlightBackground.has(bgKey) || this.inFlightLivePromises.has(bgKey)) {
      return;
    }

    if (this.bgRefreshCooldown.size >= this.BG_REFRESH_COOLDOWN_MAX) {
      const firstKey = this.bgRefreshCooldown.keys().next().value;
      if (firstKey) this.bgRefreshCooldown.delete(firstKey);
    }
    this.bgRefreshCooldown.set(bgKey, now);
    this.inFlightBackground.add(bgKey);

    const startedAt = Date.now();
    try {
      this.logger.info('🔄 Refresh em background iniciado', {
        imdbId,
        type: request.type,
        season,
        episode,
        reason,
        hashesNoBanco: existingHashes?.size ?? 0,
      });

      const { scrapedCount, valid } = await this.scrapeValidateAndSave(
        request,
        season,
        episode,
        0,
        false,
        existingHashes
      );

      if (valid.length > 0) {
        this.invalidateStreamCacheForImdb(imdbId);
      }

      this.logger.info('🔄 Refresh em background concluído', {
        imdbId,
        season,
        episode,
        duracaoMs: Date.now() - startedAt,
        candidatos: scrapedCount,
        novosSalvos: valid.length,
      });
    } catch (err: any) {
      this.logger.warn('🔄 Erro no refresh em background', {
        imdbId,
        error: err?.message || 'erro',
      });
    } finally {
      this.inFlightBackground.delete(bgKey);
    }
  }

  private async persistValidatedBatch(
    torrents: ScrapedTorrent[],
    request: any,
    imdbId: string | null,
    finalSeason: number | undefined,
    finalEpisode: number | undefined,
    tmdb: TmdbSearchData,
    mediaTypeEfetivo: TipoConteudo,
    isAnime = false
  ): Promise<{ valid: ScrapedTorrent[]; invalidCount: number }> {
    const { valid, invalid } = await this.filterAndValidateTorrents(
      torrents, imdbId, request, finalSeason, finalEpisode,
      tmdb.imdbTitles, mediaTypeEfetivo, isAnime
    );

    if (valid.length === 0) {
      return { valid: [], invalidCount: invalid.length };
    }

    const hasExactEpisode = finalEpisode !== undefined && valid.some(t =>
      /s\d+e\d+/i.test(t.title) && this.extractEpisodeNumber(t.title) === finalEpisode
    );
    const hasCompletePack = valid.some(t =>
      /\b(?:temporada completa|season pack|complete pack)\b/i.test(t.title) ||
      (() => {
        const r = extrairRangeEpisodios(t.canonicalName || t.title);
        return r !== null && r.seasonStart > 0 && r.episodeStart === 0 && r.episodeEnd === 0 && temporadaAlvoNoRange(r, finalSeason);
      })()
    );

    let episodeToSave: number | null | undefined = finalEpisode;
    if (!hasExactEpisode && hasCompletePack && finalSeason) {
      episodeToSave = null;
    }

    // Enriquece em paralelo: seeds/peers via BEP-15 UDP + tamanho/áudio/qualidade reais via RemuxDB (ambos sem TorBox)
    const hashesSemSwarm = valid
      .filter(t => t.infoHash && ((t.seeders || 0) <= 0 || (t.leechers || 0) <= 0))
      .map(t => t.infoHash!.toLowerCase());
    const itensRemux = imdbId
      ? valid
          .filter(t => !!t.infoHash)
          .map(t => ({
            infoHash: t.infoHash!.toLowerCase(),
            filename: t.canonicalName || t.title,
            size: t.sizeInBytes && t.sizeInBytes > 0 ? t.sizeInBytes : undefined,
          }))
      : [];

    if (hashesSemSwarm.length > 0 || itensRemux.length > 0) {
      try {
        const [swarmMap, remuxMap] = await Promise.all([
          hashesSemSwarm.length > 0
            ? TrackerScrapeService.getInstance().scrapeHashes(hashesSemSwarm, {
                magnets: valid.map(t => t.magnet).filter(Boolean),
                timeoutMs: 1200,
              })
            : Promise.resolve(new Map<string, { seeds: number; peers: number }>()),
          imdbId && itensRemux.length > 0
            ? RemuxDbService.getInstance().enrichHashesForImdb(
                imdbId,
                itensRemux,
                finalSeason,
                episodeToSave ?? undefined,
                1800
              )
            : Promise.resolve(new Map<string, { size?: number; resolution?: string; language?: string }>()),
        ]);

        for (const t of valid) {
          const h = t.infoHash?.toLowerCase();
          if (!h) continue;
          const stats = swarmMap.get(h);
          if (stats) {
            if (stats.seeds > 0 && (t.seeders || 0) <= 0) t.seeders = stats.seeds;
            if (stats.peers > 0 && (t.leechers || 0) <= 0) t.leechers = stats.peers;
          }
          const rInfo = remuxMap.get(h);
          if (rInfo) {
            if (rInfo.size && rInfo.size > 0 && (!t.sizeInBytes || t.sizeInBytes <= 0)) {
              t.sizeInBytes = rInfo.size;
              t.size = String(rInfo.size);
            }
            if (rInfo.resolution && (!t.quality || t.quality === 'HD' || t.quality === 'Desconhecido')) {
              t.quality = rInfo.resolution;
            }
            if (
              (rInfo.language === 'Dual' || rInfo.language === 'Multi') &&
              (!t.language || t.language === 'PT-BR' || t.language === 'Desconhecido' || t.language === 'unknown')
            ) {
              t.language = rInfo.language;
            }
          }
        }
      } catch {
        // silencioso
      }
    }

    await this.saveValidTorrentsToCatalog(valid, request, finalSeason, episodeToSave,
      tmdb.imdbTitles, !hasExactEpisode && hasCompletePack);

    return { valid, invalidCount: invalid.length };
  }

  private async scrapeValidateAndSave(
    request: any,
    season?: number,
    episode?: number,
    softTimeoutMs = 0,
    onlyFastSources = false,
    skipExistingHashes?: Set<string>
  ): Promise<{
    scrapedCount: number;
    valid: ScrapedTorrent[];
    finalSeason?: number;
    finalEpisode?: number;
    tmdbYear?: number;
  }> {
    const type = request.type;
    const imdbId = this.extractBaseImdbId(request.imdbId || request.id);
    const match = request.id.match(/tt\d+:(\d+):(\d+)/);
    const finalSeason = season ?? (match ? parseInt(match[1]) : undefined);
    const finalEpisode = episode ?? (match ? parseInt(match[2]) : undefined);

    const tmdb = imdbId ? await this.getTmdbSearchData(imdbId, finalSeason) : null;
    if (!tmdb || !tmdb.searchTitle) {
      this.logger.warn('Sem título para scraping', { imdbId });
      return { scrapedCount: 0, valid: [], finalSeason, finalEpisode };
    }

    const isAnime = Boolean(request.isAnime || request.type === 'anime' || tmdb.imdbTitles?.isAnime);

    const mediaTypeEfetivo: TipoConteudo =
      type === 'movie' ? 'movie' :
        type === 'series' ? 'series' :
          (tmdb.mediaType === 'movie' || tmdb.mediaType === 'tv') ? tmdb.mediaType :
            undefined;

    if (finalSeason !== undefined && tmdb.imdbTitles?.episodeTitles) {
      const lista = tmdb.imdbTitles.episodeTitles;
      const statusEp = lista.length === 0 ? 'VAZIO' : `${lista.length} eps`;
      const epAlvo = finalEpisode !== undefined ? lista.find(e => e.episodeNumber === finalEpisode) : undefined;
      this.logger.info('🎯 Episódio alvo (scraping)', {
        alvo: finalEpisode !== undefined ? `${finalSeason}x${finalEpisode}` : `S${finalSeason}`,
        episodeTitles: statusEp,
        namePt: epAlvo?.namePt || '-',
        nameEn: epAlvo?.nameEn || '-',
      });
    }

    let searchQuery = tmdb.searchTitle;
    if (type === 'series' && finalSeason) {
      searchQuery = `${searchQuery} Temporada ${finalSeason}`;
    }

    // Guarda hashes já processados no caminho rápido para que resultados tardios
    // em background persistam apenas torrents novos/diferentes no PostgreSQL.
    const seenFastHashes = new Set<string>();
    const cacheKey = this.generateCacheKey(request, finalSeason, finalEpisode);
    let resolveFastBatchReady!: () => void;
    const fastBatchReady = new Promise<void>(resolve => {
      resolveFastBatchReady = resolve;
    });

    const onLateResults = softTimeoutMs > 0
      ? async (scraperName: string, lateResults: ScrapedTorrent[], durationMs: number) => {
        try {
          await fastBatchReady;
          await this.enrichTorrentsWithMagnetData(lateResults);
          const dedupedLate = await this.deduplicateTorrentsByMagnet(lateResults);
          const onlyNew = dedupedLate.filter(t => {
            const h = t.infoHash?.toLowerCase();
            if (!h) return true;
            if (seenFastHashes.has(h)) return false;
            seenFastHashes.add(h);
            return true;
          });

          if (onlyNew.length === 0) {
            this.logger.info(`🐢 Background [${scraperName}] concluiu em ${durationMs}ms | brutos=${lateResults.length} novos=0 (duplicados do lote rápido)`, { imdbId });
            return;
          }

          const { valid, invalidCount } = await this.persistValidatedBatch(
            onlyNew, request, imdbId, finalSeason, finalEpisode, tmdb, mediaTypeEfetivo, isAnime
          );

          if (valid.length > 0) {
            // Limpa cache em memória para todo o imdbId (inclui packs de temporada)
            if (imdbId) {
              this.invalidateStreamCacheForImdb(imdbId);
            } else {
              this.streamCache.delete(cacheKey);
            }
            this.logger.info(`🐢 Background [${scraperName}] salvou ${valid.length} novos torrents no Postgres`, {
              imdbId,
              season: finalSeason,
              episode: finalEpisode,
              durationMs,
              brutos: lateResults.length,
              candidatosNovos: onlyNew.length,
              rejeitados: invalidCount,
            });
          } else {
            this.logger.info(`🐢 Background [${scraperName}] concluiu em ${durationMs}ms | brutos=${lateResults.length} novos=${onlyNew.length} salvos=0 (rejeitados=${invalidCount})`, { imdbId });
          }
        } catch (err: any) {
          this.logger.warn(`🐢 Background [${scraperName}] erro ao persistir tardios: ${err?.message || 'erro'}`);
        }
      }
      : undefined;

    let torrentResults: ScrapedTorrent[] = [];
    try {
      torrentResults = await this.torrentScraper.searchTorrents(
        searchQuery, type, finalSeason, tmdb.seasonYear ?? undefined, imdbId || undefined,
        mediaTypeEfetivo, finalEpisode,
        (softTimeoutMs > 0 || onlyFastSources || isAnime)
          ? { softTimeoutMs, onlyFastSources, isAnime, onLateResults }
          : undefined
      );

      this.logarResumo('PÓS-SCRAPER', torrentResults);

      await this.enrichTorrentsWithMagnetData(torrentResults);
      this.logarResumo('PÓS-ENRICH', torrentResults);

      const imdbConfirmados = torrentResults.filter(t => t.imdbConfirmed);
      if (imdbConfirmados.length > 0) {
        const porProvider = new Map<string, number>();
        for (const t of imdbConfirmados) {
          porProvider.set(t.provider, (porProvider.get(t.provider) || 0) + 1);
        }
        const resumo = [...porProvider.entries()].map(([p, n]) => `${p}=${n}`).join(', ');
        this.logger.debug(`IMDB_CONFIRMADOS | total=${imdbConfirmados.length} | ${resumo}`);
      }

      const uniqueTorrents = await this.deduplicateTorrentsByMagnet(torrentResults);
      for (const t of uniqueTorrents) {
        if (t.infoHash) seenFastHashes.add(t.infoHash.toLowerCase());
      }
      resolveFastBatchReady();

      const torrentsParaValidar = skipExistingHashes && skipExistingHashes.size > 0
        ? uniqueTorrents.filter(t => !t.infoHash || !skipExistingHashes.has(t.infoHash.toLowerCase()))
        : uniqueTorrents;

      if (torrentsParaValidar.length === 0) {
        return { scrapedCount: uniqueTorrents.length, valid: [], finalSeason, finalEpisode, tmdbYear: tmdb.imdbTitles?.year };
      }

      const { valid, invalidCount } = await this.persistValidatedBatch(
        torrentsParaValidar, request, imdbId, finalSeason, finalEpisode, tmdb, mediaTypeEfetivo, isAnime
      );

      if (valid.length === 0) {
        this.logger.info('📋 Scraping: todos torrents filtrados — 0 válidos', {
          imdbId, season: finalSeason, episode: finalEpisode,
          totalScraped: uniqueTorrents.length, totalInvalid: invalidCount
        });
        return { scrapedCount: uniqueTorrents.length, valid: [], finalSeason, finalEpisode };
      }

      return {
        scrapedCount: uniqueTorrents.length,
        valid,
        finalSeason,
        finalEpisode,
        tmdbYear: tmdb.imdbTitles?.year,
      };
    } finally {
      resolveFastBatchReady();
    }
  }

  private async performIntelligentScraping(request: any, season?: number, episode?: number): Promise<Stream[]> {
    const softTimeoutMs = this.getLiveScraperSoftTimeoutMs();
    const { valid, finalSeason, finalEpisode, tmdbYear } = await this.scrapeValidateAndSave(
      request, season, episode, softTimeoutMs
    );
    if (valid.length === 0) return [];
    return this.processTorrentsWithOptimization(valid, request, finalSeason, finalEpisode, tmdbYear);
  }

  private logarResumo(prefixo: string, torrents: ScrapedTorrent[]): void {
    if (torrents.length === 0) {
      this.logger.debug(`${prefixo} | total=0`);
      return;
    }

    const porProvider = new Map<string, number>();
    for (const t of torrents) {
      porProvider.set(t.provider, (porProvider.get(t.provider) || 0) + 1);
    }

    const resumo = [...porProvider.entries()]
      .map(([p, n]) => `${p}=${n}`)
      .join(', ');

    this.logger.debug(`${prefixo} | total=${torrents.length} | ${resumo}`);
  }

  private extractEpisodeNumber(title: string): number | null {
    const match = title.match(/e(\d+)/i);
    return match ? parseInt(match[1]) : null;
  }

  private async enrichTorrentsWithMagnetData(torrents: ScrapedTorrent[]): Promise<void> {
    const needData = torrents.filter(t => !t.infoHash || !t.canonicalName);
    if (needData.length === 0) return;

    const results = await Promise.all(needData.map(t => analisarMagnet(t.magnet).catch(() => null)));

    let atualizados = 0;
    needData.forEach((t, i) => {
      const r = results[i];
      if (r?.nome) t.canonicalName = r.nome;
      if (r?.infoHash) t.infoHash = r.infoHash.toLowerCase();
      if (r?.nome || r?.infoHash) atualizados++;
    });

    this.logger.debug(`ENRICH | precisavam=${needData.length} atualizados=${atualizados} total=${torrents.length}`);
  }

  private async deduplicateTorrentsByMagnet(torrents: ScrapedTorrent[]): Promise<ScrapedTorrent[]> {
    const seen = new Set<string>();
    const unique: ScrapedTorrent[] = [];
    let removidos = 0;

    for (const t of torrents) {
      const hash = t.infoHash;
      const chave = hash ? hash.toLowerCase() : (t.title || t.canonicalName || '').toLowerCase().trim();
      if (seen.has(chave)) {
        removidos++;
        continue;
      }
      seen.add(chave);
      unique.push(t);
    }

    this.logger.debug(`DEDUP | entrada=${torrents.length} saida=${unique.length} removidos=${removidos}`);
    return unique;
  }

  private mencionaTituloTmdb(texto: string | undefined, imdbTitles: ImdbTitles | null): boolean {
    if (!texto || !imdbTitles) return false;

    const palavras = normalizarTexto(texto).split(' ').filter(p => p.length > 3);
    if (palavras.length === 0) return false;

    const palavrasTmdb = new Set(
      imdbTitles.allTitles
        .flatMap(t => normalizarTexto(t).split(' '))
        .filter(p => p.length > 3)
    );

    return palavras.some(p => palavrasTmdb.has(p));
  }

  private escolherTituloParaValidar(
    original: string | undefined,
    title: string | undefined,
    htmlTitle: string | undefined,
    canonicalName: string | undefined,
    isCollection: boolean,
    imdbTitles: ImdbTitles | null
  ): string {
    if (isCollection) {
      if (this.mencionaTituloTmdb(htmlTitle, imdbTitles)) return htmlTitle!;
      if (this.mencionaTituloTmdb(canonicalName, imdbTitles)) return canonicalName!;
      if (htmlTitle && normalizarTexto(htmlTitle).length > 0) return htmlTitle;
      if (canonicalName && normalizarTexto(canonicalName).length > 0) return canonicalName;
    }
    if (original && normalizarTexto(original).length > 0) return original;
    return title || '';
  }

  private async filterAndValidateTorrents(
    torrents: ScrapedTorrent[],
    imdbId: string | null,
    request: any,
    season?: number,
    episode?: number,
    imdbTitles: ImdbTitles | null = null,
    mediaType?: TipoConteudo,
    isAnime = false
  ): Promise<{ valid: ScrapedTorrent[]; invalid: ScrapedTorrent[] }> {
    if (!imdbId) return { valid: torrents, invalid: [] };

    const dubbedCandidates: ScrapedTorrent[] = [];
    const animeSubCandidates: ScrapedTorrent[] = [];

    for (const t of torrents) {
      const isLegLang = Boolean(t.language && LEGENDADO_REGEX.test(t.language));
      const motivoRuim = detectarReleaseRuim(t.canonicalName, t.title, t.htmlTitle);

      if (!isLegLang && !motivoRuim) {
        dubbedCandidates.push(t);
        continue;
      }

      if (isAnime && !isBadReleaseForAnime(t.canonicalName, t.title, t.htmlTitle)) {
        // Candidato legendado para fallback em anime (caso nenhum dublado passe na validação)
        animeSubCandidates.push({
          ...t,
          language: 'Legendado',
        });
        continue;
      }

      if (motivoRuim) {
        this.logger.debug(`🚫 Release ruim descartado (${motivoRuim})`, {
          title: (t.canonicalName || t.title || '').substring(0, 70),
          provider: t.provider,
        });
      }
    }

    const validateList = async (list: ScrapedTorrent[]) => {
      const results = await Promise.allSettled(
        list.map(async (t) => {
          const isCollection = isCollectionTitle(t.originalTitle || t.title, mediaType);
          if (isCollection) {
            t.canonicalName = t.originalTitle || t.title || t.canonicalName;
          }

          const tituloParaValidar = this.escolherTituloParaValidar(
            t.originalTitle, t.title, t.htmlTitle, t.canonicalName, isCollection, imdbTitles
          );
          const tituloParaIdioma = t.title || t.originalTitle || '';

          const result = await this.titleFilter.titulosCombinam(
            tituloParaValidar,
            imdbId,
            season,
            episode,
            tituloParaIdioma,
            t.year,
            imdbTitles,
            t.htmlTitle,
            t.episode,
            t.imdbConfirmed,
            t.years,
            mediaType
          );

          return { torrent: t, result };
        })
      );

      const valid: ScrapedTorrent[] = [];
      const invalid: ScrapedTorrent[] = [];

      results.forEach((res, i) => {
        if (res.status === 'fulfilled') {
          const { torrent, result } = res.value;
          if (result.matches) {
            this.logger.info('🎯 ACEITO', {
              imdbId,
              alvo: (season !== undefined || episode !== undefined) ? `S${season ?? '?'}E${episode ?? '?'}` : 'filme',
              torrent: (torrent.canonicalName || torrent.title).substring(0, 70),
              quality: torrent.quality,
              provider: torrent.provider,
              infoHash: torrent.infoHash?.substring(0, 12) || 'N/A',
              reason: result.reason
            });
            valid.push(torrent);
          } else {
            invalid.push(torrent);
          }
        } else {
          invalid.push(list[i]);
        }
      });

      return { valid, invalid, results };
    };

    const dubbedEval = await validateList(dubbedCandidates);
    let finalValid = dubbedEval.valid;
    let finalInvalid = dubbedEval.invalid;
    let finalResults = dubbedEval.results;
    let baseCount = dubbedCandidates.length;

    // Fallback para animes: só usa legendados quando NÃO há nenhum dublado válido
    if (isAnime && finalValid.length === 0 && animeSubCandidates.length > 0) {
      const subEval = await validateList(animeSubCandidates);
      if (subEval.valid.length > 0) {
        this.logger.info(`🎌 Anime sem dublado — ativando fallback legendado (${subEval.valid.length} streams)`, {
          imdbId,
          season,
          episode,
        });
        finalValid = subEval.valid;
        finalInvalid = [...finalInvalid, ...subEval.invalid];
        finalResults = [...finalResults, ...subEval.results];
        baseCount = dubbedCandidates.length + animeSubCandidates.length;
      }
    }

    if (finalInvalid.length > 0) {
      const razoes: Record<string, number> = {};
      finalResults.forEach((res) => {
        if (res.status === 'fulfilled' && !res.value.result.matches) {
          const motivo = res.value.result.reason?.split('|')[0]?.trim() || 'desconhecido';
          razoes[motivo] = (razoes[motivo] || 0) + 1;
        } else if (res.status === 'rejected') {
          razoes['erro interno'] = (razoes['erro interno'] || 0) + 1;
        }
      });
      const topRazoes = Object.entries(razoes).sort((a, b) => b[1] - a[1]).slice(0, 5)
        .map(([k, v]) => `${v}x ${k}`).join(' | ');
      this.logger.info('📋 Rejeitados', {
        imdbId,
        alvo: `S${season ?? '?'}E${episode ?? '?'}`,
        total: finalInvalid.length,
        motivos: topRazoes,
        aceitos: finalValid.length,
        scraped: torrents.length,
        lendario: torrents.length - baseCount,
      });
    }

    return { valid: finalValid, invalid: finalInvalid };
  }

  private async saveValidTorrentsToCatalog(
    torrents: ScrapedTorrent[],
    request: any,
    season?: number,
    episode?: number | null,
    imdbTitles: ImdbTitles | null = null,
    isPackFallback = false
  ): Promise<void> {
    if (process.env.SKIP_DB_WRITE === 'true') return;

    const imdbId = this.extractBaseImdbId(request.imdbId || request.id);
    if (!imdbId || torrents.length === 0) return;

    const batchSize = 5;
    for (let i = 0; i < torrents.length; i += batchSize) {
      const batch = torrents.slice(i, i + batchSize);
      await Promise.allSettled(batch.map(async torrent => {
        try {
          const episodeValue = isPackFallback ? null : episode;
          await this.autoMagnetService.autoAddMagnet(
            torrent.magnet,
            torrent.title || torrent.canonicalName || '',
            imdbId,
            request.type,
            torrent.seeders,
            torrent.quality,
            torrent.size,
            season,
            episodeValue,
            torrent.infoHash,
            torrent.provider,
            torrent.originalTitle,
            torrent.htmlTitle,
            torrent.leechers || 0,
            torrent.language
          );
        } catch (error) {
          this.logger.error('Erro ao salvar magnet', { title: torrent.title.substring(0, 60), error: error instanceof Error ? error.message : 'Erro' });
        }
      }));
    }
  }

  private async processInBatches<T>(
    items: T[],
    processItem: (item: T) => Promise<Stream[]>,
    batchSize = 5
  ): Promise<Stream[]> {
    const streams: Stream[] = [];
    for (let i = 0; i < items.length; i += batchSize) {
      const batch = items.slice(i, i + batchSize);
      const results = await Promise.allSettled(batch.map(processItem));
      for (const r of results) {
        if (r.status === 'fulfilled') streams.push(...r.value);
      }
    }
    return streams;
  }

  private async processTorrentsWithOptimization(
    torrents: ScrapedTorrent[], request: any, season?: number, episode?: number, tmdbYear?: number
  ): Promise<Stream[]> {
    return this.processInBatches(
      torrents,
      async (torrent: ScrapedTorrent) => {
        return await this.streamFormatter.createMultipleQualityStreams(
          torrent, request, null,
          request.type === 'series' ? 'series' : 'movie',
          season, episode, false,
          undefined, undefined, undefined, tmdbYear
        );
      }
    );
  }

  private generateCacheKey(request: any, season?: number, episode?: number): string {
    return `${request.imdbId || request.id}|${request.type}|${season ?? ''}|${episode ?? ''}`;
  }

  private generateInFlightKey(request: any, season?: number, episode?: number): string {
    const base = this.extractBaseImdbId(request.imdbId || request.id) || request.id;
    return `${base}:${request.type}:${season ?? ''}:${episode ?? ''}`;
  }

  private invalidateStreamCacheForImdb(imdbId: string): void {
    const prefix = `${imdbId}|`;
    for (const key of this.streamCache.keys()) {
      if (key.startsWith(prefix)) {
        this.streamCache.delete(key);
      }
    }
  }

  private getFromCache(key: string): Stream[] | null {
    const entry = this.streamCache.get(key);
    if (!entry) {
      metricsService.recordCacheMiss();
      return null;
    }
    const ttl = entry.isEmpty ? this.STREAM_EMPTY_TTL : this.STREAM_TTL;
    if (Date.now() - entry.timestamp > ttl) {
      this.streamCache.delete(key);
      metricsService.recordCacheMiss();
      return null;
    }
    metricsService.recordCacheHit();
    return entry.data;
  }

  private saveToCache(key: string, streams: Stream[]): void {
    const isEmpty = streams.length === 0;
    this.setToMap(
      this.streamCache as Map<string, CacheEntry<Stream[]>>,
      key,
      streams,
      this.MAX_STREAM_CACHE_SIZE
    );
    const entry = this.streamCache.get(key);
    if (entry) {
      entry.isEmpty = isEmpty;
    }
  }

  private async shouldAttemptScraping(request: any, season?: number, episode?: number): Promise<boolean> {
    const key = this.generateInFlightKey(request, season, episode);
    return !this.inFlightScraping.has(key);
  }

  private markScrapingStart(request: any, season?: number, episode?: number): void {
    const key = this.generateInFlightKey(request, season, episode);
    this.inFlightScraping.add(key);
  }

  private markScrapingEnd(request: any, season?: number, episode?: number): void {
    const key = this.generateInFlightKey(request, season, episode);
    this.inFlightScraping.delete(key);
  }

  public removeDuplicatesByInfoHash(streams: Stream[]): Stream[] {
    const seen = new Set<string>();
    const unique: Stream[] = [];

    for (const s of streams) {
      let hash = (s.infoHash || '').toLowerCase();

      if (!hash && s.url) {
        const m = s.url.match(/\/resolve\/torbox\/[^/]+\/([a-z0-9]+)/i);
        if (m) hash = m[1].toLowerCase();
      }

      const streamText = s.description || s.title || '';
      if (!hash) hash = (streamText || s.name || 'unknown').toLowerCase();

      let quality = (s.behaviorHints as any)?.streamQuality || '';
      if (!quality && s.name) {
        const qm = s.name.match(/\b(\d{3,4}p|4k|uhd|hd|sd)\b/i);
        if (qm) quality = qm[1].toLowerCase();
      }
      if (!quality && streamText) {
        quality = this.qualityDetector.extractBestQuality(streamText) || 'unknown';
      }
      if (!quality) quality = 'unknown';

      const key = `${hash}_${quality}`;
      if (seen.has(key)) continue;
      seen.add(key);
      unique.push(s);
    }

    return unique;
  }

  private extractStreamQuality(stream: Stream): string {
    return (stream.behaviorHints as any)?.streamQuality ||
      this.qualityDetector.extractBestQuality(stream.name || stream.description || stream.title || '') ||
      'unknown';
  }

  private extractSeasonEpisodeFromRequest(request: any) {
    let season = request.season;
    let episode = request.episode;
    if (!season && request.type === 'series' && request.id) {
      const m = request.id.match(/tt\d+:(\d+):(\d+)/);
      if (m) {
        season = parseInt(m[1]);
        episode = parseInt(m[2]);
      }
    }
    return { season, episode };
  }

  private extractBaseImdbId(id: string): string | null {
    const m = id.match(/^tt\d+/);
    return m ? m[0] : null;
  }

  clearTmdbCache(): void {
    ImdbScraperService.clearGlobalCache();
  }

  getStats() {
    return {
      cacheSize: this.streamCache.size,
      inFlightScraping: this.inFlightScraping.size,
    };
  }
}