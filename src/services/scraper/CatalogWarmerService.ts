import axios from 'axios';
import http from 'http';
import https from 'https';
import { Op, QueryTypes } from 'sequelize';
import { sequelize, Torrent } from '../../database/models.js';
import { StreamHandler } from '../../stream/StreamHandler.js';
import { resolveExternalAnimeId } from '../../catalogo/AnimeIdMapper.js';
import { Logger } from '../../utils/logger.js';
import { getAxiosNetworkConfig } from '../../utils/proxyAgent.js';

const logger = new Logger('CatalogWarmer');

const directHttpAgent = new http.Agent({ keepAlive: true });
const directHttpsAgent = new https.Agent({ keepAlive: true });

interface StremioCatalogDef {
  type: string;
  id: string;
  name?: string;
  extra?: Array<{ name: string; isRequired?: boolean }>;
}

interface StremioMeta {
  id?: string;
  imdb_id?: string;
  type?: string;
  name?: string;
}

interface WarmCandidate {
  imdbId: string;
  type: 'movie' | 'series';
  name: string;
  catalogLabel: string;
  isAnime?: boolean;
}

export interface WarmerConfig {
  enabled: boolean;
  manifestUrls: string[];
  catalogFilters: string[];
  bootDelayMs: number;
  intervalMs: number;
  delayBetweenItemsMs: number;
  maxItemsPerRun: number;
  maxPerCatalog: number;
  refreshDays: number;
  emptyRetryHours: number;
  seriesMode: 'latest' | 'first' | 'both';
}

function isInternalHost(urlStr: string): boolean {
  try {
    const host = new URL(urlStr).hostname.toLowerCase();
    if (!host) return false;
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1') return true;
    // Hostnames internos de containers Docker sem ponto (ex.: aiometadata, aiostreams)
    if (!host.includes('.')) return true;
    if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host)) return true;
    return false;
  } catch {
    return false;
  }
}

function parseListEnv(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
}

function parsePositiveInt(value: string | undefined, fallback: number, min = 0): number {
  if (!value) return fallback;
  const n = parseInt(value, 10);
  if (!Number.isFinite(n) || n < min) return fallback;
  return n;
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

const WARMER_TZ = process.env.TZ || 'America/Sao_Paulo';

function getTodayDateKey(): string {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: WARMER_TZ,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date());
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

function getStartOfTodayUtc(): Date {
  const dayKey = getTodayDateKey();
  // Calcula meia-noite no fuso WARMER_TZ (padrão BRT UTC-03:00)
  const parsedBrt = new Date(`${dayKey}T00:00:00-03:00`);
  if (!isNaN(parsedBrt.getTime())) return parsedBrt;
  const fallback = new Date();
  fallback.setUTCHours(0, 0, 0, 0);
  return fallback;
}

export class CatalogWarmerService {
  private static instance: CatalogWarmerService;

  private readonly config: WarmerConfig;
  private timer: NodeJS.Timeout | null = null;
  private isRunning = false;
  private isBackfillingSources = false;
  private isStopping = false;
  private readonly recentlyEmpty = new Map<string, number>();
  private readonly scrapedSeriesDay = new Map<string, string>();
  private readonly MAX_EMPTY_CACHE = 10000;

  private backfillStats = {
    isRunning: false,
    runsCompleted: 0,
    lastRunProcessed: 0,
    lastRunTotal: 0,
    lastRunSavedTorrents: 0,
    lastRunEnd: null as string | null,
  };

  private stats = {
    runsCompleted: 0,
    lastRunStart: null as string | null,
    lastRunEnd: null as string | null,
    lastRunDurationMs: 0,
    nextRunAt: null as string | null,
    currentItem: null as string | null,
    lastRunCatalogs: [] as Array<{ label: string; metas: number }>,
    lastRunProcessed: 0,
    lastRunSavedItems: 0,
    lastRunSavedTorrents: 0,
    lastRunSkippedDb: 0,
    lastRunSkippedEmptyCooldown: 0,
    totalItemsScraped: 0,
    totalTorrentsSaved: 0,
    lastError: null as string | null,
  };

  private constructor() {
    const manifestUrls = parseListEnv(process.env.WARMER_CATALOG_MANIFESTS);
    const catalogFilters = parseListEnv(process.env.WARMER_CATALOG_IDS);
    const enabled =
      String(process.env.WARMER_ENABLED || '').toLowerCase() === 'true' &&
      manifestUrls.length > 0;

    const rawSeriesMode = (process.env.WARMER_SERIES_MODE || 'latest').toLowerCase().trim();
    const seriesMode: 'latest' | 'first' | 'both' =
      rawSeriesMode === 'first' || rawSeriesMode === 'both' ? rawSeriesMode : 'latest';

    this.config = {
      enabled,
      manifestUrls,
      catalogFilters,
      bootDelayMs: parsePositiveInt(process.env.WARMER_BOOT_DELAY_MS, 60_000, 1000),
      intervalMs: parsePositiveInt(process.env.WARMER_INTERVAL_HOURS, 6, 1) * 60 * 60 * 1000,
      delayBetweenItemsMs: parsePositiveInt(process.env.WARMER_DELAY_MS, 15_000, 2000),
      maxItemsPerRun: parsePositiveInt(process.env.WARMER_MAX_ITEMS_PER_RUN, 60, 1),
      maxPerCatalog: parsePositiveInt(process.env.WARMER_MAX_PER_CATALOG, 25, 1),
      refreshDays: parsePositiveInt(process.env.WARMER_REFRESH_DAYS, 7, 1),
      emptyRetryHours: parsePositiveInt(process.env.WARMER_EMPTY_RETRY_HOURS, 24, 1),
      seriesMode,
    };
  }

  public static getInstance(): CatalogWarmerService {
    if (!CatalogWarmerService.instance) {
      CatalogWarmerService.instance = new CatalogWarmerService();
    }
    return CatalogWarmerService.instance;
  }

  public start(): void {
    if (!this.config.enabled) {
      logger.info('CatalogWarmer desativado (defina WARMER_ENABLED=true e WARMER_CATALOG_MANIFESTS para ativar)');
      return;
    }
    if (this.timer) {
      logger.warn('CatalogWarmer já está agendado');
      return;
    }

    this.isStopping = false;
    const nextRun = new Date(Date.now() + this.config.bootDelayMs);
    this.stats.nextRunAt = nextRun.toISOString();

    logger.info('🔥 CatalogWarmer iniciado', {
      manifests: this.config.manifestUrls.length,
      filtros: this.config.catalogFilters,
      primeiroCicloEmSeg: Math.round(this.config.bootDelayMs / 1000),
      intervaloHoras: this.config.intervalMs / (60 * 60 * 1000),
      delayEntreItensMs: this.config.delayBetweenItemsMs,
      maxItensPorCiclo: this.config.maxItemsPerRun,
      refreshDias: this.config.refreshDays,
      seriesMode: this.config.seriesMode,
    });

    this.timer = setTimeout(() => {
      void this.runCycle();
    }, this.config.bootDelayMs);
  }

  public stop(): void {
    this.isStopping = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.stats.nextRunAt = null;
    logger.info('CatalogWarmer parado');
  }

  public triggerManualRun(): { started: boolean; reason?: string } {
    if (this.config.manifestUrls.length === 0) {
      return { started: false, reason: 'WARMER_CATALOG_MANIFESTS não configurado' };
    }
    if (this.isRunning) {
      return { started: false, reason: 'Já existe uma rodada em andamento' };
    }
    void this.runCycle();
    return { started: true };
  }

  public getStatus() {
    return {
      enabled: this.config.enabled,
      isRunning: this.isRunning,
      config: {
        manifests: this.config.manifestUrls.map(u => u.replace(/\/stremio\/[^/]+\//, '/stremio/***/')),
        catalogFilters: this.config.catalogFilters,
        intervalHours: this.config.intervalMs / (60 * 60 * 1000),
        delayBetweenItemsMs: this.config.delayBetweenItemsMs,
        maxItemsPerRun: this.config.maxItemsPerRun,
        maxPerCatalog: this.config.maxPerCatalog,
        refreshDays: this.config.refreshDays,
        emptyRetryHours: this.config.emptyRetryHours,
        seriesMode: this.config.seriesMode,
      },
      stats: {
        ...this.stats,
        emptyCooldownCacheSize: this.recentlyEmpty.size,
      },
      sourcesBackfill: { ...this.backfillStats },
    };
  }

  /**
   * Povoa títulos JÁ existentes no PostgreSQL com as fontes rápidas (StremThru, Bitmagnet, BeTor)
   * sem re-raspar scrapers HTML lentos e com 0 chamadas ao TorBox.
   * Quando `forceAll = true`, reprocessa também títulos que já possuíam resultados antigos de
   * StremThru/Bitmagnet (útil após ampliar grupos BR DUAL, limit=500 ou RemuxDB).
   */
  public async backfillExistingTitlesWithFastSources(
    limit = 150,
    delayMs = 1500,
    forceAll = false
  ): Promise<{ started: boolean; processed: number; saved: number }> {
    if (this.isBackfillingSources) {
      return { started: false, processed: 0, saved: 0 };
    }
    this.isBackfillingSources = true;
    this.backfillStats.isRunning = true;
    this.backfillStats.lastRunProcessed = 0;
    this.backfillStats.lastRunTotal = 0;
    this.backfillStats.lastRunSavedTorrents = 0;

    const start = Date.now();
    let processed = 0;
    let saved = 0;

    try {
      const rows = forceAll
        ? await sequelize.query<{ imdbId: string; type: string; imdbSeason: number | null; imdbEpisode: number | null }>(
            `SELECT t1."imdbId" AS "imdbId",
                    MAX(t1.type) AS "type",
                    t1."imdbSeason" AS "imdbSeason",
                    t1."imdbEpisodeStart" AS "imdbEpisode",
                    MAX(t1."lastSeen") AS "ultimaAtividade"
             FROM torrents t1
             WHERE t1."imdbId" LIKE 'tt%'
             GROUP BY t1."imdbId", t1."imdbSeason", t1."imdbEpisodeStart"
             ORDER BY MAX(t1."lastSeen") DESC NULLS LAST
             LIMIT :limit`,
            {
              replacements: { limit },
              type: QueryTypes.SELECT,
            }
          )
        : await sequelize.query<{ imdbId: string; type: string; imdbSeason: number | null; imdbEpisode: number | null }>(
            `SELECT DISTINCT t1."imdbId" AS "imdbId",
                    t1.type AS "type",
                    t1."imdbSeason" AS "imdbSeason",
                    NULL::int AS "imdbEpisode"
             FROM torrents t1
             WHERE t1."imdbId" LIKE 'tt%'
               AND NOT EXISTS (
                 SELECT 1 FROM torrents t2
                 WHERE t2."imdbId" = t1."imdbId"
                   AND COALESCE(t2."imdbSeason", 0) = COALESCE(t1."imdbSeason", 0)
                   AND (t2.provider LIKE 'StremThru%' OR t2.provider LIKE 'Bitmagnet%')
               )
             ORDER BY t1."imdbId" DESC
             LIMIT :limit`,
            {
              replacements: { limit },
              type: QueryTypes.SELECT,
            }
          );

      if (rows.length === 0) {
        logger.debug('Backfill de novas fontes: nenhum título pendente no Postgres');
        return { started: true, processed: 0, saved: 0 };
      }

      this.backfillStats.lastRunTotal = rows.length;
      logger.info(
        `🚀 Backfill de fontes rápidas (${forceAll ? 'force=ALL' : 'somente ausentes'}) iniciado para ${rows.length} itens do Postgres`
      );
      const catalog = StreamHandler.getInstance().catalog;

      for (const row of rows) {
        if (this.isStopping) break;
        const type: 'movie' | 'series' = row.type === 'series' ? 'series' : 'movie';
        const season = type === 'series' && typeof row.imdbSeason === 'number' && row.imdbSeason > 0
          ? row.imdbSeason
          : undefined;
        const episode = season !== undefined
          ? (typeof row.imdbEpisode === 'number' && row.imdbEpisode > 0 ? row.imdbEpisode : 1)
          : undefined;
        try {
          const res = await catalog.warmCatalogItem(
            row.imdbId,
            type,
            season,
            episode,
            true // onlyFastSources: StremThru + Bitmagnet + BeTor
          );
          processed++;
          saved += res.saved;
          this.backfillStats.lastRunProcessed = processed;
          this.backfillStats.lastRunSavedTorrents = saved;
        } catch (err: any) {
          logger.debug(`Backfill fontes falhou para ${row.imdbId}: ${err?.message || 'erro'}`);
        }
        if (!this.isStopping && processed < rows.length) {
          await sleep(delayMs);
        }
      }

      this.backfillStats.runsCompleted++;
      logger.info('🏁 Backfill de fontes rápidas no Postgres concluído', {
        forceAll,
        titulosProcessados: processed,
        torrentsNovosSalvos: saved,
        duracaoSeg: Math.round((Date.now() - start) / 1000),
      });
      return { started: true, processed, saved };
    } catch (err: any) {
      logger.warn('Erro no backfill de novas fontes', { error: err?.message || 'erro' });
      return { started: true, processed, saved };
    } finally {
      this.isBackfillingSources = false;
      this.backfillStats.isRunning = false;
      this.backfillStats.lastRunEnd = new Date().toISOString();
    }
  }

  private async fetchJson<T = any>(url: string): Promise<T> {
    const internal = isInternalHost(url);
    const networkConfig = internal
      ? { httpAgent: directHttpAgent, httpsAgent: directHttpsAgent, proxy: false }
      : getAxiosNetworkConfig();

    const res = await axios.get<T>(url, {
      ...networkConfig,
      timeout: 15000,
      headers: {
        'User-Agent': 'ProwJack-CatalogWarmer/1.0',
        Accept: 'application/json',
      },
    });
    return res.data;
  }

  private catalogMatchesFilter(cat: StremioCatalogDef): boolean {
    if (cat.type !== 'movie' && cat.type !== 'series' && cat.type !== 'anime') return false;

    // Ignora catálogos que exigem parâmetro extra obrigatório (ex.: search)
    if (Array.isArray(cat.extra) && cat.extra.some(e => e.isRequired)) {
      return false;
    }

    if (this.config.catalogFilters.length === 0) return true;

    const idLower = (cat.id || '').toLowerCase();
    const nameLower = (cat.name || '').toLowerCase();
    const typedId = `${cat.type}:${idLower}`;

    return this.config.catalogFilters.some(rawFilter => {
      const f = rawFilter.toLowerCase();
      return f === typedId || f === idLower || (nameLower.length > 0 && nameLower.includes(f));
    });
  }

  private extractImdbId(meta: StremioMeta): string | null {
    const raw = (meta.imdb_id || meta.id || '').trim();
    const match = raw.match(/^(tt\d+)/i);
    return match ? match[1].toLowerCase() : null;
  }

  private async fetchCatalogMetasPaginated(
    baseUrl: string,
    cat: StremioCatalogDef,
    maxMetas: number
  ): Promise<StremioMeta[]> {
    const collected: StremioMeta[] = [];
    const seenIds = new Set<string>();
    const supportsSkip = !Array.isArray(cat.extra) || cat.extra.length === 0 || cat.extra.some(e => e.name === 'skip');
    const maxPages = 5;

    for (let page = 0; page < maxPages && collected.length < maxMetas; page++) {
      if (this.isStopping) break;
      const catUrl = page === 0
        ? `${baseUrl}/catalog/${encodeURIComponent(cat.type)}/${encodeURIComponent(cat.id)}.json`
        : `${baseUrl}/catalog/${encodeURIComponent(cat.type)}/${encodeURIComponent(cat.id)}/skip=${collected.length}.json`;

      const payload = await this.fetchJson<{ metas?: StremioMeta[] }>(catUrl);
      const batch = Array.isArray(payload?.metas) ? payload.metas : [];
      if (batch.length === 0) break;

      let addedThisPage = 0;
      for (const meta of batch) {
        const key = (meta.imdb_id || meta.id || '').trim();
        if (!key || seenIds.has(key)) continue;
        seenIds.add(key);
        collected.push(meta);
        addedThisPage++;
        if (collected.length >= maxMetas) break;
      }

      if (!supportsSkip || addedThisPage === 0) break;
    }

    return collected;
  }

  private async collectCandidates(): Promise<{
    candidates: WarmCandidate[];
    catalogSummary: Array<{ label: string; metas: number }>;
  }> {
    const seen = new Set<string>();
    const candidates: WarmCandidate[] = [];
    const catalogSummary: Array<{ label: string; metas: number }> = [];

    for (const manifestUrl of this.config.manifestUrls) {
      if (this.isStopping) break;
      try {
        const manifest = await this.fetchJson<{ name?: string; catalogs?: StremioCatalogDef[] }>(manifestUrl);
        const baseUrl = manifestUrl.replace(/\/manifest\.json(?:\?.*)?$/i, '');
        const catalogs = Array.isArray(manifest?.catalogs) ? manifest.catalogs : [];
        const matched = catalogs.filter(c => this.catalogMatchesFilter(c));

        logger.info('📚 Manifest de catálogo lido', {
          addon: manifest?.name || 'unknown',
          totalCatalogos: catalogs.length,
          selecionados: matched.map(c => `[${c.type}] ${c.name || c.id} (${c.id})`),
        });

        for (const cat of matched) {
          if (this.isStopping) break;
          const label = `[${cat.type}] ${cat.name || cat.id}`;
          const isAnimeCatalog =
            cat.type === 'anime' ||
            /anime/i.test(cat.name || '') ||
            /anilist|kitsu|mal|anime/i.test(cat.id || '');

          try {
            const metas = await this.fetchCatalogMetasPaginated(baseUrl, cat, this.config.maxPerCatalog);
            catalogSummary.push({ label, metas: metas.length });

            for (const meta of metas) {
              let imdbId = this.extractImdbId(meta);
              let resolvedType: 'movie' | 'series' =
                (meta.type === 'series' || meta.type === 'anime' || cat.type === 'series' || cat.type === 'anime')
                  ? 'series'
                  : 'movie';

              // Se o item de anime veio com ID externo (anilist:/kitsu:/mal:), resolve para IMDb
              if (!imdbId && meta.id && /^(kitsu|mal|anilist|anidb):/i.test(meta.id)) {
                const resolved = await resolveExternalAnimeId(meta.id).catch(() => null);
                if (resolved) {
                  imdbId = resolved.imdbId;
                  resolvedType = resolved.type;
                }
              }

              if (!imdbId) continue;
              const isAnime = isAnimeCatalog || meta.type === 'anime';
              const key = `${resolvedType}:${imdbId}`;
              if (seen.has(key)) continue;
              seen.add(key);
              candidates.push({
                imdbId,
                type: resolvedType,
                name: meta.name || imdbId,
                catalogLabel: label,
                isAnime,
              });
            }
          } catch (err: any) {
            logger.warn(`Falha ao ler catálogo ${label}: ${err?.message || 'erro'}`);
          }
        }
      } catch (err: any) {
        logger.warn(`Falha ao ler manifest de catálogo: ${err?.message || 'erro'}`);
      }
    }

    return { candidates, catalogSummary };
  }

  private wasScrapedToday(key: string): boolean {
    const day = this.scrapedSeriesDay.get(key);
    if (!day) return false;
    const today = getTodayDateKey();
    if (day !== today) {
      this.scrapedSeriesDay.delete(key);
      return false;
    }
    return true;
  }

  private markScrapedToday(key: string): void {
    if (this.scrapedSeriesDay.size >= this.MAX_EMPTY_CACHE) {
      const oldest = this.scrapedSeriesDay.keys().next().value;
      if (oldest) this.scrapedSeriesDay.delete(oldest);
    }
    this.scrapedSeriesDay.set(key, getTodayDateKey());
  }

  private async isCachedFreshInDb(
    imdbId: string,
    type: 'movie' | 'series',
    season?: number,
    isAnime = false
  ): Promise<boolean> {
    // Para séries e animes: pula apenas se já foi raspado HOJE (podendo ser raspado novamente amanhã).
    // Para filmes (não-anime): mantém janela de refreshDays (padrão 7 dias).
    const cutoff = (type === 'series' || isAnime)
      ? getStartOfTodayUtc()
      : new Date(Date.now() - this.config.refreshDays * 24 * 60 * 60 * 1000);

    const where: any = {
      [Op.or]: [
        { imdbId },
        { imdbIds: { [Op.contains]: imdbId } },
      ],
      lastSeen: { [Op.gte]: cutoff },
    };

    if (isAnime) {
      where.provider = {
        [Op.or]: [
          { [Op.like]: 'StremThru%' },
          { [Op.like]: 'Bitmagnet%' },
        ],
      };
    }

    if (type === 'series' && season !== undefined) {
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
      ];
    }

    const count = await Torrent.count({ where });
    return count > 0;
  }

  private isInEmptyCooldown(key: string): boolean {
    const ts = this.recentlyEmpty.get(key);
    if (!ts) return false;
    const ttlMs = this.config.emptyRetryHours * 60 * 60 * 1000;
    if (Date.now() - ts > ttlMs) {
      this.recentlyEmpty.delete(key);
      return false;
    }
    return true;
  }

  private markEmptyCooldown(key: string): void {
    if (this.recentlyEmpty.size >= this.MAX_EMPTY_CACHE) {
      const oldest = this.recentlyEmpty.keys().next().value;
      if (oldest) this.recentlyEmpty.delete(oldest);
    }
    this.recentlyEmpty.set(key, Date.now());
  }

  private async resolveTargetSeasons(imdbId: string): Promise<number[]> {
    if (this.config.seriesMode === 'first') return [1];

    try {
      const catalog = StreamHandler.getInstance().catalog;
      const tmdb = await catalog.getTmdbSearchData(imdbId);
      const counts = tmdb?.imdbTitles?.seasonEpisodeCounts;
      if (counts && typeof counts === 'object') {
        const seasons = Object.keys(counts)
          .map(Number)
          .filter(n => Number.isFinite(n) && n > 0)
          .sort((a, b) => a - b);

        if (seasons.length > 0) {
          const latest = seasons[seasons.length - 1];
          if (this.config.seriesMode === 'both' && latest !== 1) {
            return [latest, 1];
          }
          return [latest];
        }
      }
    } catch {
      // fallback para temporada 1
    }
    return [1];
  }

  private scheduleNext(): void {
    if (this.isStopping || !this.config.enabled) return;
    if (this.timer) clearTimeout(this.timer);
    const nextRun = new Date(Date.now() + this.config.intervalMs);
    this.stats.nextRunAt = nextRun.toISOString();
    this.timer = setTimeout(() => {
      void this.runCycle();
    }, this.config.intervalMs);
  }

  private async runCycle(): Promise<void> {
    if (this.isRunning) return;
    this.isRunning = true;
    const startedAt = Date.now();
    this.stats.lastRunStart = new Date(startedAt).toISOString();
    this.stats.lastError = null;
    this.stats.lastRunProcessed = 0;
    this.stats.lastRunSavedItems = 0;
    this.stats.lastRunSavedTorrents = 0;
    this.stats.lastRunSkippedDb = 0;
    this.stats.lastRunSkippedEmptyCooldown = 0;

    try {
      const { candidates, catalogSummary } = await this.collectCandidates();
      this.stats.lastRunCatalogs = catalogSummary;

      if (candidates.length === 0) {
        logger.info('CatalogWarmer: nenhum candidato encontrado nos catálogos selecionados');
        return;
      }

      logger.info('🔥 CatalogWarmer iniciando aquecimento sequencial', {
        candidatosUnicos: candidates.length,
        limitePorRodada: this.config.maxItemsPerRun,
        delayMs: this.config.delayBetweenItemsMs,
      });

      const catalog = StreamHandler.getInstance().catalog;
      let scrapedThisRun = 0;

      for (const candidate of candidates) {
        if (this.isStopping || scrapedThisRun >= this.config.maxItemsPerRun) break;

        const seasonsToWarm: Array<number | undefined> =
          candidate.type === 'series'
            ? await this.resolveTargetSeasons(candidate.imdbId)
            : [undefined];

        for (const season of seasonsToWarm) {
          if (this.isStopping || scrapedThisRun >= this.config.maxItemsPerRun) break;

          const itemKey = `${candidate.type}:${candidate.imdbId}:${season ?? 0}`;
          const itemLabel = season !== undefined
            ? `${candidate.name} (${candidate.imdbId} S${season})`
            : `${candidate.name} (${candidate.imdbId})`;

          const isSeriesOrAnime = candidate.type === 'series' || Boolean(candidate.isAnime);

          // 1. Para séries e animes: se já foi raspado HOJE (nesta sessão ou no Postgres), pula até amanhã.
          //    Para filmes: pula se já estiver fresco nos últimos refreshDays.
          if (isSeriesOrAnime && this.wasScrapedToday(itemKey)) {
            this.stats.lastRunSkippedDb++;
            continue;
          }

          try {
            const fresh = await this.isCachedFreshInDb(
              candidate.imdbId,
              candidate.type,
              season,
              Boolean(candidate.isAnime)
            );
            if (fresh) {
              if (isSeriesOrAnime) this.markScrapedToday(itemKey);
              this.stats.lastRunSkippedDb++;
              continue;
            }
          } catch (dbErr: any) {
            logger.warn(`Erro ao checar Postgres para ${itemLabel}: ${dbErr?.message || 'erro'}`);
          }

          // 2. Filmes tentados recentemente sem resultados respeitam emptyRetryHours
          if (!isSeriesOrAnime && this.isInEmptyCooldown(itemKey)) {
            this.stats.lastRunSkippedEmptyCooldown++;
            continue;
          }

          // 3. Aquece no banco (zero chamadas TorBox)
          this.stats.currentItem = itemLabel;
          try {
            const result = await catalog.warmCatalogItem(
              candidate.imdbId,
              candidate.type,
              season,
              season !== undefined ? 1 : undefined,
              false,
              Boolean(candidate.isAnime)
            );

            if (result.skippedInFlight) continue;

            if (isSeriesOrAnime) {
              this.markScrapedToday(itemKey);
            }

            scrapedThisRun++;
            this.stats.lastRunProcessed++;
            this.stats.totalItemsScraped++;

            if (result.saved > 0) {
              this.stats.lastRunSavedItems++;
              this.stats.lastRunSavedTorrents += result.saved;
              this.stats.totalTorrentsSaved += result.saved;
              logger.info(`✅ Aquecido: ${itemLabel}`, {
                salvos: result.saved,
                raspados: result.scraped,
                catalogo: candidate.catalogLabel,
                anime: Boolean(candidate.isAnime),
              });
            } else {
              if (!isSeriesOrAnime) {
                this.markEmptyCooldown(itemKey);
              }
              logger.debug(`⚪ Sem torrents ainda: ${itemLabel}`, {
                raspados: result.scraped,
                proximaTentativa: isSeriesOrAnime ? 'amanhã' : `${this.config.emptyRetryHours}h`,
              });
            }
          } catch (err: any) {
            logger.warn(`Erro ao aquecer ${itemLabel}: ${err?.message || 'erro'}`);
          }

          // Pausa educada entre buscas reais (animes só usam StremThru/Bitmagnet, podem ir mais ágeis)
          if (!this.isStopping && scrapedThisRun < this.config.maxItemsPerRun) {
            const delay = candidate.isAnime
              ? Math.min(this.config.delayBetweenItemsMs, 3500)
              : this.config.delayBetweenItemsMs;
            await sleep(delay);
          }
        }
      }

      this.stats.runsCompleted++;
      logger.info('🏁 CatalogWarmer ciclo concluído', {
        duracaoSeg: Math.round((Date.now() - startedAt) / 1000),
        processados: this.stats.lastRunProcessed,
        itensComTorrents: this.stats.lastRunSavedItems,
        torrentsSalvos: this.stats.lastRunSavedTorrents,
        puladosJaEmCache: this.stats.lastRunSkippedDb,
        puladosCooldownVazio: this.stats.lastRunSkippedEmptyCooldown,
      });
    } catch (err: any) {
      this.stats.lastError = err?.message || 'Erro desconhecido';
      logger.error('CatalogWarmer erro na rodada', { error: this.stats.lastError });
    } finally {
      this.stats.currentItem = null;
      this.stats.lastRunEnd = new Date().toISOString();
      this.stats.lastRunDurationMs = Date.now() - startedAt;
      this.isRunning = false;
      this.scheduleNext();
    }
  }
}
