import axios from 'axios';
import { getAxiosNetworkConfig } from '../utils/proxyAgent.js';
import { Logger } from '../utils/logger.js';

export interface ResolvedAnimeId {
  imdbId: string;
  type: 'movie' | 'series';
  season?: number;
  episode?: number;
  canonicalId: string;
  isAnime: true;
}

interface AniZipCacheEntry {
  imdbId: string | null;
  isMovie: boolean;
  defaultSeason: number;
  episodes: Map<number, { season: number; episode: number }>;
  ts: number;
  ttlMs: number;
}

const logger = new Logger('AnimeIdMapper');

const POSITIVE_TTL_MS = 24 * 60 * 60 * 1000; // 24h
const NEGATIVE_TTL_MS = 15 * 60 * 1000; // 15m
const CACHE_MAX = 3000;

const cache = new Map<string, AniZipCacheEntry>();

function evictIfNeeded(): void {
  if (cache.size <= CACHE_MAX) return;
  const remove = cache.size - CACHE_MAX;
  const iter = cache.keys();
  for (let i = 0; i < remove; i++) {
    const n = iter.next();
    if (n.done) break;
    cache.delete(n.value);
  }
}

type AnimeSource = 'kitsu' | 'mal' | 'anilist' | 'anidb';

const ANIZIP_PARAM: Record<AnimeSource, string> = {
  kitsu: 'kitsu_id',
  mal: 'mal_id',
  anilist: 'anilist_id',
  anidb: 'anidb_id',
};

const ARM_SOURCE: Record<AnimeSource, string> = {
  kitsu: 'kitsu',
  mal: 'myanimelist',
  anilist: 'anilist',
  anidb: 'anidb',
};

async function fetchMapping(source: AnimeSource, extId: string): Promise<AniZipCacheEntry> {
  const key = `${source}:${extId}`;
  const now = Date.now();
  const cached = cache.get(key);
  if (cached && now - cached.ts <= cached.ttlMs) {
    return cached;
  }

  // 1. Tenta api.ani.zip (traz imdb_id + mapeamento exato de temporada/episódio por episódio)
  try {
    const resp = await axios.get('https://api.ani.zip/mappings', {
      ...getAxiosNetworkConfig(),
      params: { [ANIZIP_PARAM[source]]: extId },
      timeout: 5000,
      headers: { 'User-Agent': 'ProwJack/1.0', Accept: 'application/json' },
    });

    const mappings = resp.data?.mappings;
    const rawImdb = typeof mappings?.imdb_id === 'string' ? mappings.imdb_id.trim() : '';
    const imdbId = /^tt\d+$/i.test(rawImdb) ? rawImdb.toLowerCase() : null;
    const isMovie = String(mappings?.type || '').toUpperCase() === 'MOVIE';

    const episodes = new Map<number, { season: number; episode: number }>();
    let defaultSeason = 1;
    const rawEps = resp.data?.episodes;
    if (rawEps && typeof rawEps === 'object') {
      for (const [epKey, epVal] of Object.entries<any>(rawEps)) {
        const epKeyNum = parseInt(epKey, 10);
        if (!Number.isFinite(epKeyNum) || epKeyNum <= 0) continue;
        const sNum = Number(epVal?.seasonNumber);
        const eNum = Number(epVal?.episodeNumber);
        const season = Number.isFinite(sNum) && sNum > 0 ? sNum : 1;
        const episode = Number.isFinite(eNum) && eNum > 0 ? eNum : epKeyNum;
        episodes.set(epKeyNum, { season, episode });
        if (epKeyNum === 1 && season > 0) defaultSeason = season;
      }
    }

    if (imdbId) {
      const entry: AniZipCacheEntry = {
        imdbId,
        isMovie,
        defaultSeason,
        episodes,
        ts: Date.now(),
        ttlMs: POSITIVE_TTL_MS,
      };
      cache.set(key, entry);
      evictIfNeeded();
      return entry;
    }
  } catch (err: any) {
    logger.debug(`ani.zip falhou para ${key}: ${err?.response?.status || err?.code || err?.message}`);
  }

  // 2. Fallback: arm.haglund.dev
  try {
    const resp = await axios.get('https://arm.haglund.dev/api/v2/ids', {
      ...getAxiosNetworkConfig(),
      params: { source: ARM_SOURCE[source], id: extId },
      timeout: 5000,
      headers: { 'User-Agent': 'ProwJack/1.0', Accept: 'application/json' },
    });

    const rawImdb = typeof resp.data?.imdb === 'string' ? resp.data.imdb.trim() : '';
    const imdbId = /^tt\d+$/i.test(rawImdb) ? rawImdb.toLowerCase() : null;
    const isMovie = String(resp.data?.media || '').toUpperCase() === 'MOVIE';
    const rawSeason = Number(resp.data?.['themoviedb-season'] || resp.data?.['thetvdb-season'] || 1);
    const defaultSeason = Number.isFinite(rawSeason) && rawSeason > 0 ? rawSeason : 1;

    const entry: AniZipCacheEntry = {
      imdbId,
      isMovie,
      defaultSeason,
      episodes: new Map(),
      ts: Date.now(),
      ttlMs: imdbId ? POSITIVE_TTL_MS : NEGATIVE_TTL_MS,
    };
    cache.set(key, entry);
    evictIfNeeded();
    return entry;
  } catch (err: any) {
    logger.debug(`arm.haglund.dev falhou para ${key}: ${err?.response?.status || err?.code || err?.message}`);
  }

  const empty: AniZipCacheEntry = {
    imdbId: null,
    isMovie: false,
    defaultSeason: 1,
    episodes: new Map(),
    ts: Date.now(),
    ttlMs: NEGATIVE_TTL_MS,
  };
  cache.set(key, empty);
  return empty;
}

/**
 * Converte IDs de catálogos de anime (ex.: `kitsu:46231:1`, `mal:52991:1`, `anilist:154587:1`,
 * `anidb:17495:1`) para o formato IMDb canônico (`tt22248376:1:1` ou `tt...` para filmes).
 * Retorna `null` se o ID já for IMDb ou não puder ser resolvido.
 */
export async function resolveExternalAnimeId(rawId: string): Promise<ResolvedAnimeId | null> {
  if (!rawId || typeof rawId !== 'string') return null;
  const trimmed = rawId.trim();

  // Normaliza prefixo "imdb:tt1234567" -> "tt1234567"
  if (/^imdb:tt\d+/i.test(trimmed)) {
    const clean = trimmed.replace(/^imdb:/i, '');
    const m = clean.match(/^(tt\d+)(?::(\d+):(\d+))?/i);
    if (!m) return null;
    const season = m[2] ? parseInt(m[2], 10) : undefined;
    const episode = m[3] ? parseInt(m[3], 10) : undefined;
    return {
      imdbId: m[1].toLowerCase(),
      type: season !== undefined ? 'series' : 'movie',
      season,
      episode,
      canonicalId: clean,
      isAnime: true,
    };
  }

  // Suporta:
  //   kitsu:46231:1       (id + ep)
  //   kitsu:46231:1:1     (id + season + ep)
  //   kitsu:46231         (filme ou sem episódio)
  //   mal:52991:1 / anilist:154587:1 / anidb:17495:1
  const match = trimmed.match(/^(kitsu|mal|anilist|anidb):(\d+)(?::(\d+))?(?::(\d+))?$/i);
  if (!match) return null;

  const source = match[1].toLowerCase() as AnimeSource;
  const extId = match[2];
  const part3 = match[3] ? parseInt(match[3], 10) : undefined;
  const part4 = match[4] ? parseInt(match[4], 10) : undefined;

  const mapping = await fetchMapping(source, extId);
  if (!mapping.imdbId) return null;

  if (mapping.isMovie && part3 === undefined) {
    return {
      imdbId: mapping.imdbId,
      type: 'movie',
      canonicalId: mapping.imdbId,
      isAnime: true,
    };
  }

  let season: number;
  let episode: number;

  if (part3 !== undefined && part4 !== undefined) {
    season = part3;
    episode = part4;
  } else if (part3 !== undefined) {
    const mappedEp = mapping.episodes.get(part3);
    if (mappedEp) {
      season = mappedEp.season;
      episode = mappedEp.episode;
    } else {
      season = mapping.defaultSeason;
      episode = part3;
    }
  } else {
    season = mapping.defaultSeason;
    episode = 1;
  }

  logger.info(`🎌 Anime ID resolvido: ${trimmed} → ${mapping.imdbId}:${season}:${episode}`);

  return {
    imdbId: mapping.imdbId,
    type: 'series',
    season,
    episode,
    canonicalId: `${mapping.imdbId}:${season}:${episode}`,
    isAnime: true,
  };
}
