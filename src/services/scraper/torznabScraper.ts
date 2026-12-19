import axios from 'axios';
import * as cheerio from 'cheerio';
import { Logger } from '../../utils/logger.js';
import { getAxiosNetworkConfig } from '../../utils/proxyAgent.js';
import { QualityDetector } from '../../lib/qualityDetector.js';
import {
  extrairAno,
  extrairRangeEpisodios,
  TipoConteudo,
} from '../../titulos/TechnicalWords.js';
import { isBadRelease, isBadReleaseForAnime } from '../../titulos/badReleaseFilter.js';
import { RemuxDbService, RemuxDbEnrichment } from '../mediainfo/RemuxDbService.js';
import { TorrentResult } from './torrentTypes.js';

const logger = new Logger('TorznabScraper');

export const STREMTHRU_TORZNAB_URL = (
  process.env.STREMTHRU_TORZNAB_URL ||
  'https://stremthru.13377001.xyz/v0/torznab/api'
).trim();

export const STREMTHRU_TORZNAB_FALLBACK_URL = (
  process.env.STREMTHRU_TORZNAB_FALLBACK_URL ||
  'https://stremthrufortheweebs.midnightignite.me/v0/torznab/api'
).trim();

export const BITMAGNET_TORZNAB_URL = (
  process.env.BITMAGNET_TORZNAB_URL ||
  'https://bitmagnetfortheweebs.midnightignite.me/torznab/api'
).trim();

const TORZNAB_TIMEOUT_MS = 9000;
const NEGATIVE_TTL_MS = 30 * 60 * 1000;
const NEGATIVE_MAX = 5000;
const MAX_RESULTS_PER_SOURCE = 25;

interface NegativeEntry {
  ts: number;
  ttlMs: number;
}

const negativeCache = new Map<string, NegativeEntry>();

function isNegativeCached(key: string): boolean {
  const entry = negativeCache.get(key);
  if (!entry) return false;
  if (Date.now() - entry.ts > entry.ttlMs) {
    negativeCache.delete(key);
    return false;
  }
  return true;
}

function markNegative(key: string, ttlMs = NEGATIVE_TTL_MS): void {
  if (negativeCache.size >= NEGATIVE_MAX) {
    const first = negativeCache.keys().next().value;
    if (first) negativeCache.delete(first);
  }
  negativeCache.set(key, { ts: Date.now(), ttlMs });
}

interface ParsedTorznabItem {
  title: string;
  infoHash: string;
  magnet: string;
  sizeBytes: number;
  seeders: number;
  leechers: number;
  languages: string[];
  resolution?: string;
  site?: string;
  year?: number;
  season?: number;
  episode?: number;
  pubDate?: Date;
}

const EXPLICIT_PT_TITLE_REGEX =
  /(?<![a-z0-9])(?:pt[\s._-]?br|ptbr|portugu[eê]s(?:e)?|brazilian|dublad[oa]|nacional)(?![a-z0-9])/i;

// Código ISO-639-2 "POR" dentro de lista explícita de idiomas (ex.: "Eng.Fre.Ger.Ita.Por.Spa")
const MULTI_LANG_LIST_POR_REGEX =
  /(?:eng|fre|fra|ger|deu|ita|spa|lat|latino|castellano|rus|hin|hindi|jpn|cze|pol|hun|tur)[\s._-]+por(?:[\s._-]+|$)|(?:^|[\s._-])por[\s._-]+(?:eng|fre|fra|ger|deu|ita|spa|lat|latino|castellano|rus|hin|hindi|jpn|cze|pol|hun|tur)/i;

// Grupos/trackers brasileiros inconfundíveis (mesmo sem "DUAL-" imediatamente antes)
const KNOWN_BR_STANDALONE_GROUP_REGEX =
  /(?<![a-z0-9])(?:bludv|comandotorrents|wolverdon|wolverdonfilmes|lapumia|starckfilmes|redetorrent|semtorrent|memoriadatv|andrehsa|hiro360|douglasvip|lucas[\s._-]?firmo|bioma|ninasat|luanharper|micoleaodublado|piratadigital|amantedoharpia|oscarniemeyer|spaghettimancer|xiquexique|brremux|rarbr|anitsu|iceblue|darkmahou|subanimes|animestc)(?![a-z0-9])/i;

// Grupos brasileiros que usam a convenção "DUAL-<grupo>" (ex.: DUAL-BiOMA, DUAL-PiA, DUAL-RptK)
const KNOWN_BR_DUAL_TAG_GROUPS = [
  '100real', '3lton', '7sprite7', 'aconduta', 'adamantium', 'alfahd', 'amantedoharpia',
  'andrehsa', 'anitsu', 'anonimo', 'anonymous07', 'asm', 'asy', 'azx', 'bad', 'bdc',
  'big', 'bioma', 'bludv', 'bnd', 'brhd', 'brremux', 'brt', 'bs', 'btm', 'byjames',
  'byoutou', 'c', 'c0ral', 'c76', 'cbr', 'chronod', 'comando', 'cory', 'ct', 'cypher',
  'cza', 'dalmaciojr', 'dks', 'dm', 'domlara', 'dsb', 'eck', 'eduvaldxd', 'elm4g0',
  'emmid', 'eri', 'estagiario', 'extr3muss', 'fabr', 'fantasma223', 'ff', 'fido',
  'filehd', 'fly', 'foxx', 'franceira', 'franzopl', 'freddiegellar', 'freedomhd',
  'frncr', 'fusion', 'g4ris', 'gjumandi', 'gmn', 'gong', 'got', 'gris', 'gueira',
  'hdr', 'inss', 'izards', 'jk', 'jkr', 'joekerr', 'jus', 'kallango', 'kld', 'kldr',
  'lapumia', 'lcd', 'levaculik', 'lmb', 'ltda', 'luanharper', 'lucano22', 'lukas',
  'madruga', 'master', 'mdg', 'mdl', 'mico', 'micoleaodublado', 'mlh', 'n3g4n',
  'netope', 'nex', 'ninasat', 'nogroup', 'nous3r', 'ntz', 'olympus', 'oscarniemeyer',
  'pd', 'pf', 'pia', 'piratadigital', 'plushd', 'potatin', 'princeputt20', 'professorx',
  'rarbr', 'riper', 'rk', 'rlee', 'rmb', 'ro455', 'rptk', 'sacerdoti', 'sf', 'sh4down',
  'shaka', 'shelby', 'sherlock', 'sigla', 'siz3d', 'spaghettimancer', 'tars', 'tdf',
  'thecs', 'thr', 'tijuco', 'titans', 'tontom', 'toonshub', 'tossato', 'treecher',
  'troidex', 'tupac', 'unknown96', 'upd', 'varyg', 'vnlls', 'wastake', 'witchhunter',
  'wolverdon', 'wtv', 'wyrm', 'xar', 'xiquexique', 'xprince00', 'yatogam1', 'zmg', 'znm',
];

const BR_DUAL_LONG_GROUPS = KNOWN_BR_DUAL_TAG_GROUPS.filter(g => g.length >= 3);
const BR_DUAL_SHORT_GROUPS = KNOWN_BR_DUAL_TAG_GROUPS.filter(g => g.length < 3);

const KNOWN_BR_DUAL_TAG_LONG_REGEX = new RegExp(
  `(?<![a-z0-9])dual[\\s._-]?(?:${BR_DUAL_LONG_GROUPS.join('|')})(?![a-z0-9])`,
  'i'
);

const KNOWN_BR_DUAL_TAG_SHORT_REGEX = new RegExp(
  `(?<![a-z0-9])(?:dual[-._](?:${BR_DUAL_SHORT_GROUPS.join('|')})(?![a-z0-9])|dual\\s+(?:${BR_DUAL_SHORT_GROUPS.join('|')})(?=\\s*(?:\\.(?:mkv|mp4|avi)|\\[|\\(|$)))`,
  'i'
);

// Grupo PiA (BR): aceita "-PiA" no final do release (com ou sem "DUAL" imediatamente antes)
const KNOWN_BR_PIA_SUFFIX_REGEX = /(?<![a-z0-9])(?:dual[\s._-]?pia|-pia)(?=\s*(?:\.(?:mkv|mp4|avi)|\[|\(|$))/i;

// Grupos/tags de anime estritamente legendados (sem dublagem PT, salvo se RemuxDB confirmar áudio PT real)
const ANIME_SUB_ONLY_MARKER_REGEX =
  /(?<![a-z0-9])(?:erai[\s._-]?raws|subsplease|tsundere[\s._-]?raws|multiple[\s._-]?subtitles?|multi[\s._-]?subs?|multisub|softsub|hardsub)(?![a-z0-9])/i;

// Grupos/tags confiáveis de anime legendado (Multi-Subs com PT-BR / Crunchyroll) para fallback quando não há dublado
const ANIME_SUB_GROUP_OR_TAG_REGEX =
  /(?<![a-z0-9])(?:legendad[oa]s?|pt[\s._-]?br|ptbr|portugu[eê]s(?:e)?|multi[\s._-]?subs?|subsplease|erai[\s._-]?raws|judas|ember|asw|toonshub|varyg|tsundere[\s._-]?raws|b[\s._-]?global|dkb|hr[\s._-]?rg|crunchyroll|cr[\s._-]web[\s._-]?dl)(?![a-z0-9])/i;

const EXPLICIT_PT_ATTR_REGEX = /^(?:pt|pt-br|pt_br|por|pob|portuguese|brazilian)$/i;

function formatBytesHuman(bytes: number): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return 'N/A';
  if (bytes >= 1024 ** 4) return `${(bytes / 1024 ** 4).toFixed(2)} TB`;
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(2)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(2)} KB`;
  return `${Math.round(bytes)} B`;
}

function qualityRank(q: string): number {
  const lower = (q || '').toLowerCase();
  if (lower === '2160p' || lower === '4k') return 5;
  if (lower === '1440p') return 4;
  if (lower === '1080p') return 3;
  if (lower === '720p') return 2;
  if (lower === '480p') return 1;
  return 0;
}

function normalizeReleaseKey(name: string): string {
  if (!name) return '';
  return name
    .trim()
    .replace(/^(?:https?:\/\/)?(?:www\.)?[a-z0-9-]+\.[a-z]{2,6}(?:\.br)?\s*[-–—:]\s*/i, '')
    .replace(/\.(?:mkv|mp4|avi|mov|wmv|m4v|webm|ts|m2ts)$/i, '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function extractInfoHashFromText(text: string): string | null {
  if (!text) return null;
  const btih = text.match(/btih:([a-f0-9]{40})/i);
  if (btih) return btih[1].toLowerCase();
  const bare = text.match(/(?:^|[^a-f0-9])([a-f0-9]{40})(?:[^a-f0-9]|$)/i);
  return bare ? bare[1].toLowerCase() : null;
}

function parseTorznabXml(xml: string): ParsedTorznabItem[] {
  if (!xml || typeof xml !== 'string') return [];
  const $ = cheerio.load(xml, { xmlMode: true });
  const items: ParsedTorznabItem[] = [];

  $('item').each((_, el) => {
    const $el = $(el);
    const title = $el.find('title').first().text().trim();
    if (!title) return;

    const attrs = new Map<string, string[]>();
    $el.find('torznab\\:attr, attr').each((__, attrEl) => {
      const name = ($(attrEl).attr('name') || '').trim().toLowerCase();
      const value = ($(attrEl).attr('value') || '').trim();
      if (!name || !value) return;
      const list = attrs.get(name) || [];
      list.push(value);
      attrs.set(name, list);
    });

    const firstAttr = (k: string) => attrs.get(k)?.[0];
    const linkText = $el.find('link').first().text().trim();
    const guidText = $el.find('guid').first().text().trim();
    const magnetAttr = firstAttr('magneturl') || '';

    const rawHash =
      firstAttr('infohash') ||
      extractInfoHashFromText(magnetAttr) ||
      extractInfoHashFromText(linkText) ||
      extractInfoHashFromText(guidText) ||
      '';
    const infoHash = rawHash.trim().toLowerCase();
    if (!/^[a-f0-9]{40}$/.test(infoHash)) return;

    const magnet =
      magnetAttr.startsWith('magnet:')
        ? magnetAttr
        : linkText.startsWith('magnet:')
          ? linkText
          : `magnet:?xt=urn:btih:${infoHash}&dn=${encodeURIComponent(title)}`;

    const rawSize = Number($el.find('size').first().text().trim() || firstAttr('size') || 0);
    const sizeBytes = Number.isFinite(rawSize) && rawSize > 0 ? Math.round(rawSize) : 0;

    const rawSeeds = Number(firstAttr('seeders') || 0);
    const rawLeechers = Number(firstAttr('leechers') || firstAttr('peers') || 0);
    // Ignora valores sintéticos absurdos (ex.: 999 fixo) quando vierem suspeitos, mas mantém reais
    const seeders = Number.isFinite(rawSeeds) && rawSeeds > 0 ? Math.round(rawSeeds) : 0;
    const leechers = Number.isFinite(rawLeechers) && rawLeechers > 0 ? Math.round(rawLeechers) : 0;

    // Separa valores compostos como "en, pt" ou "multi audio, pt"
    const languages: string[] = [];
    for (const rawLang of attrs.get('language') || []) {
      for (const part of rawLang.split(/[,;/|]+/)) {
        const clean = part.trim().toLowerCase();
        if (clean) languages.push(clean);
      }
    }

    const yearNum = Number(firstAttr('year'));
    const seasonNum = Number(firstAttr('season'));
    const episodeNum = Number(firstAttr('episode'));
    const pubDateText = $el.find('pubDate').first().text().trim() || firstAttr('publishdate');
    const pubDate = pubDateText ? new Date(pubDateText) : undefined;

    items.push({
      title,
      infoHash,
      magnet,
      sizeBytes,
      seeders,
      leechers,
      languages,
      resolution: firstAttr('resolution'),
      site: firstAttr('site'),
      year: Number.isFinite(yearNum) && yearNum > 1900 ? yearNum : undefined,
      season: Number.isFinite(seasonNum) && seasonNum > 0 ? seasonNum : undefined,
      episode: Number.isFinite(episodeNum) && episodeNum > 0 ? episodeNum : undefined,
      pubDate: pubDate && !isNaN(pubDate.getTime()) ? pubDate : undefined,
    });
  });

  return items;
}

function hasExplicitPortugueseSignal(item: ParsedTorznabItem): boolean {
  if (item.languages.some(l => EXPLICIT_PT_ATTR_REGEX.test(l))) {
    return true;
  }
  const titleNorm = item.title.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  if (EXPLICIT_PT_TITLE_REGEX.test(titleNorm)) return true;
  if (MULTI_LANG_LIST_POR_REGEX.test(titleNorm)) return true;
  if (KNOWN_BR_STANDALONE_GROUP_REGEX.test(titleNorm)) return true;
  if (KNOWN_BR_DUAL_TAG_LONG_REGEX.test(titleNorm)) return true;
  if (KNOWN_BR_DUAL_TAG_SHORT_REGEX.test(titleNorm)) return true;
  if (KNOWN_BR_PIA_SUFFIX_REGEX.test(titleNorm)) return true;
  if (item.site && KNOWN_BR_STANDALONE_GROUP_REGEX.test(item.site)) return true;
  return false;
}

function inferPortugueseLanguageLabel(
  item: ParsedTorznabItem,
  remux?: RemuxDbEnrichment
): 'Dual Áudio' | 'Multi' | 'Dublado' {
  if (remux?.language === 'Multi') return 'Multi';
  if (remux?.language === 'Dual') return 'Dual Áudio';
  if (remux?.language === 'PT-BR') return 'Dublado';

  const t = item.title.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  if (/\bmulti\b/.test(t) || MULTI_LANG_LIST_POR_REGEX.test(t) || item.languages.length >= 3) {
    return 'Multi';
  }
  if (/\bdual\b/.test(t) || item.languages.some(l => l.includes('dual'))) {
    return 'Dual Áudio';
  }
  return 'Dublado';
}

function formatProviderLabel(sourceLabel: string, site?: string): string {
  if (!site) return sourceLabel;
  const cleanSite = site
    .replace(/^https?:\/\//i, '')
    .replace(/^www\./i, '')
    .replace(/\.(com|org|net|cc|bar|mx|to|tv)(\.br)?$/i, '')
    .trim();
  if (!cleanSite || cleanSite.length > 22) return sourceLabel;
  return `${sourceLabel} · ${cleanSite}`.substring(0, 48);
}

async function fetchTorznabXml(
  baseUrl: string,
  params: Record<string, string | number>
): Promise<ParsedTorznabItem[]> {
  const res = await axios.get<string>(baseUrl, {
    ...getAxiosNetworkConfig(),
    params,
    timeout: TORZNAB_TIMEOUT_MS,
    responseType: 'text',
    headers: {
      'User-Agent': 'Mozilla/5.0 (compatible; ProwJack/1.7)',
      Accept: 'application/rss+xml, application/xml, text/xml',
    },
  });
  return parseTorznabXml(typeof res.data === 'string' ? res.data : '');
}

async function searchTorznabEndpoint(options: {
  sourceKey: string;
  sourceLabel: string;
  baseUrl: string;
  fallbackUrl?: string;
  type: 'movie' | 'series';
  imdbId?: string;
  targetSeason?: number;
  targetEpisode?: number;
  isAnime?: boolean;
}): Promise<TorrentResult[]> {
  const { sourceKey, sourceLabel, baseUrl, fallbackUrl, type, imdbId, targetSeason, targetEpisode, isAnime = false } = options;
  if (!baseUrl || !imdbId || !/^tt\d+/.test(imdbId)) return [];

  const imdbDigits = imdbId.replace(/^tt/i, '').split(':')[0];
  const cacheKey = `${sourceKey}|${imdbId}|${type}|a:${isAnime ? 1 : 0}|s:${targetSeason ?? ''}|e:${targetEpisode ?? ''}`;
  if (isNegativeCached(cacheKey)) {
    logger.debug(`${sourceLabel} negative cache HIT | ${cacheKey}`);
    return [];
  }

  const start = Date.now();
  const qualityDetector = QualityDetector.getInstance();

  try {
    const torznabParams: Record<string, string | number> =
      type === 'series'
        ? {
            t: 'tvsearch',
            imdbid: imdbDigits,
            limit: 500,
            ...(targetSeason !== undefined ? { season: targetSeason } : {}),
            ...(targetEpisode !== undefined ? { ep: targetEpisode } : {}),
          }
        : {
            t: 'movie',
            imdbid: imdbDigits,
            limit: 500,
          };

    // Roda em paralelo: consulta Torznab (com fallback automático se configurado) + versões RemuxDB
    const remuxSvc = RemuxDbService.getInstance();
    const fetchWithFallback = async (): Promise<ParsedTorznabItem[]> => {
      try {
        return await fetchTorznabXml(baseUrl, torznabParams);
      } catch (primaryErr: any) {
        if (fallbackUrl && fallbackUrl !== baseUrl) {
          logger.warn(
            `${sourceLabel} primário falhou (${primaryErr?.response?.status || primaryErr?.code || primaryErr?.message}), tentando fallback...`
          );
          return await fetchTorznabXml(fallbackUrl, torznabParams);
        }
        throw primaryErr;
      }
    };

    const [rawItemsPrimary, remuxVersions] = await Promise.all([
      fetchWithFallback(),
      remuxSvc.isEnabled()
        ? remuxSvc.fetchVersions(
            imdbId,
            type === 'series' ? targetSeason : undefined,
            type === 'series' ? targetEpisode : undefined,
            2500
          )
        : Promise.resolve([]),
    ]);

    // Em animes, se a consulta com ep específico vier vazia, tenta a temporada inteira (packs de anime)
    let rawItems = rawItemsPrimary;
    if (isAnime && rawItems.length === 0 && type === 'series' && targetEpisode !== undefined) {
      const seasonOnlyParams: Record<string, string | number> = {
        t: 'tvsearch',
        imdbid: imdbDigits,
        limit: 500,
        ...(targetSeason !== undefined ? { season: targetSeason } : {}),
      };
      rawItems = await fetchTorznabXml(baseUrl, seasonOnlyParams).catch(() => []);
    }

    // Indexa versões do RemuxDB com faixa de áudio PT (e legenda PT para animes) por:
    // 1) torrent_info_hash (fontes torrent)
    // 2) filename normalizado (captura também fontes Usenet/NZB com o mesmo release exato, ex.: BiOMA/PiA)
    const remuxPtMap = new Map<string, RemuxDbEnrichment>();
    const remuxPtByFile = new Map<string, RemuxDbEnrichment>();
    const remuxPtSubMap = new Map<string, RemuxDbEnrichment>();
    const remuxPtSubByFile = new Map<string, RemuxDbEnrichment>();

    for (const v of remuxVersions) {
      const enrichment = remuxSvc.extractEnrichment(v);
      if (!enrichment.hasPortugueseAudio && !(isAnime && enrichment.hasPortugueseSubtitles)) continue;

      for (const s of v.sources || []) {
        const enrichedWithFile = {
          ...enrichment,
          realFilename: s.filename || enrichment.realFilename,
        };
        const h = s.torrent_info_hash?.toLowerCase();
        if (h && /^[a-f0-9]{40}$/.test(h)) {
          if (enrichment.hasPortugueseAudio && !remuxPtMap.has(h)) {
            remuxPtMap.set(h, enrichedWithFile);
          }
          if (isAnime && enrichment.hasPortugueseSubtitles && !remuxPtSubMap.has(h)) {
            remuxPtSubMap.set(h, enrichedWithFile);
          }
        }
        const fileKey = s.filename ? normalizeReleaseKey(s.filename) : '';
        if (fileKey.length >= 12) {
          if (enrichment.hasPortugueseAudio && !remuxPtByFile.has(fileKey)) {
            remuxPtByFile.set(fileKey, enrichedWithFile);
          }
          if (isAnime && enrichment.hasPortugueseSubtitles && !remuxPtSubByFile.has(fileKey)) {
            remuxPtSubByFile.set(fileKey, enrichedWithFile);
          }
        }
      }
    }

    const buildCandidate = (
      item: ParsedTorznabItem,
      remuxInfo: RemuxDbEnrichment | undefined,
      language: 'Dual Áudio' | 'Multi' | 'Dublado' | 'Legendado',
      remuxConfirmed: boolean
    ): TorrentResult => {
      const range = extrairRangeEpisodios(item.title);
      const season =
        item.season ??
        range?.seasonStart ??
        (type === 'series' ? targetSeason : undefined);
      const episode =
        item.episode ??
        (range && range.episodeStart > 0 ? range.episodeStart : undefined);

      const sizeBytes =
        item.sizeBytes > 0
          ? item.sizeBytes
          : remuxInfo?.size && remuxInfo.size > 0
            ? remuxInfo.size
            : 0;

      const detectedQuality =
        qualityDetector.extractQualityFromFilename(item.title) ||
        (item.resolution ? qualityDetector.extractQualityFromFilename(item.resolution) : '') ||
        remuxInfo?.resolution ||
        'HD';

      const years = extrairAno(item.title);
      const year = item.year ?? (years && years.length > 0 ? years[0] : undefined);

      return {
        title: item.title,
        canonicalName: item.title,
        magnet: item.magnet,
        infoHash: item.infoHash,
        seeders: item.seeders,
        leechers: item.leechers,
        size: formatBytesHuman(sizeBytes),
        sizeInBytes: sizeBytes,
        quality: detectedQuality,
        provider: formatProviderLabel(sourceLabel, item.site),
        language,
        type,
        season,
        episode,
        year,
        imdbConfirmed: true,
        relevanceScore: remuxConfirmed ? 1 : 0.9,
        confidence: remuxConfirmed ? 0.98 : 0.88,
        lastUpdated: item.pubDate || new Date(),
      };
    };

    // Fase 1: releases dublados / áudio PT confirmado
    const dubbedCandidates: Array<{ result: TorrentResult; remuxConfirmed: boolean }> = [];
    const seenDubHashes = new Set<string>();

    for (const item of rawItems) {
      if (seenDubHashes.has(item.infoHash)) continue;
      if (isBadRelease(item.title)) continue;

      const itemFileKey = normalizeReleaseKey(item.title);
      const remuxPt =
        remuxPtMap.get(item.infoHash) ||
        (itemFileKey.length >= 12 ? remuxPtByFile.get(itemFileKey) : undefined);
      const titleNorm = item.title.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
      // Se é grupo/tag tipicamente sub-only (ex.: Erai-raws, SubsPlease, Multiple Subtitle),
      // só entra na Fase 1 (dublado) se o RemuxDB confirmar faixa de ÁUDIO PT real ou se tiver "Dublado" explícito.
      const isSubOnlyMarker =
        ANIME_SUB_ONLY_MARKER_REGEX.test(titleNorm) &&
        !/\b(dublad[oa]|dual[\s._-]?audio)\b/i.test(titleNorm);
      const explicitPt = !isSubOnlyMarker && hasExplicitPortugueseSignal(item);
      if (!remuxPt && !explicitPt) continue;

      seenDubHashes.add(item.infoHash);
      const language = inferPortugueseLanguageLabel(item, remuxPt);
      dubbedCandidates.push({
        remuxConfirmed: Boolean(remuxPt),
        result: buildCandidate(item, remuxPt, language, Boolean(remuxPt)),
      });
    }

    // Fase 2 (somente para animes quando NÃO há resultados dublados): fallback para legendados
    // Prioriza legendas PT confirmadas no RemuxDB e grupos confiáveis de anime multi-sub/CR.
    let usingSubFallback = false;
    let selectedCandidates = dubbedCandidates;

    if (isAnime && dubbedCandidates.length === 0) {
      const subCandidates: Array<{ result: TorrentResult; remuxConfirmed: boolean }> = [];
      const seenSubHashes = new Set<string>();

      for (const item of rawItems) {
        if (seenSubHashes.has(item.infoHash)) continue;
        if (isBadReleaseForAnime(item.title)) continue;

        const itemFileKey = normalizeReleaseKey(item.title);
        const remuxSub =
          remuxPtSubMap.get(item.infoHash) ||
          (itemFileKey.length >= 12 ? remuxPtSubByFile.get(itemFileKey) : undefined);
        const titleNorm = item.title.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
        const hasAnimeSubSignal = ANIME_SUB_GROUP_OR_TAG_REGEX.test(titleNorm);

        if (!remuxSub && !hasAnimeSubSignal) continue;

        seenSubHashes.add(item.infoHash);
        subCandidates.push({
          remuxConfirmed: Boolean(remuxSub),
          result: buildCandidate(item, remuxSub, 'Legendado', Boolean(remuxSub)),
        });
      }

      if (subCandidates.length > 0) {
        usingSubFallback = true;
        selectedCandidates = subCandidates;
      }
    }

    // Prioriza confirmados por RemuxDB, depois maior resolução e maior tamanho
    selectedCandidates.sort((a, b) => {
      if (a.remuxConfirmed !== b.remuxConfirmed) return a.remuxConfirmed ? -1 : 1;
      const qDiff = qualityRank(b.result.quality) - qualityRank(a.result.quality);
      if (qDiff !== 0) return qDiff;
      return (b.result.sizeInBytes || 0) - (a.result.sizeInBytes || 0);
    });

    const finalResults = selectedCandidates.slice(0, MAX_RESULTS_PER_SOURCE).map(c => c.result);

    if (finalResults.length === 0) {
      markNegative(cacheKey);
    }

    const remuxPtCount = Math.max(remuxPtMap.size, remuxPtByFile.size);
    const remuxSubCount = Math.max(remuxPtSubMap.size, remuxPtSubByFile.size);
    logger.info(
      `${sourceLabel}: ${finalResults.length} ${usingSubFallback ? 'Anime Legendado (fallback)' : 'PT/Multi'} (de ${rawItems.length} brutos, ${remuxPtCount} áudio PT / ${remuxSubCount} leg PT no RemuxDB) em ${Date.now() - start}ms | ${imdbId}`
    );
    return finalResults;
  } catch (err: any) {
    logger.warn(`${sourceLabel} falhou: ${err?.response?.status || err?.code || err?.message || 'erro'}`);
    return [];
  }
}

export function searchStremthruTorznab(
  type: 'movie' | 'series' = 'movie',
  imdbId?: string,
  targetSeason?: number,
  targetEpisode?: number,
  _mediaType?: TipoConteudo,
  isAnime = false
): Promise<TorrentResult[]> {
  return searchTorznabEndpoint({
    sourceKey: 'stremthru',
    sourceLabel: 'StremThru',
    baseUrl: STREMTHRU_TORZNAB_URL,
    fallbackUrl: STREMTHRU_TORZNAB_FALLBACK_URL,
    type,
    imdbId,
    targetSeason,
    targetEpisode,
    isAnime,
  });
}

export function searchBitmagnetTorznab(
  type: 'movie' | 'series' = 'movie',
  imdbId?: string,
  targetSeason?: number,
  targetEpisode?: number,
  _mediaType?: TipoConteudo,
  isAnime = false
): Promise<TorrentResult[]> {
  return searchTorznabEndpoint({
    sourceKey: 'bitmagnet',
    sourceLabel: 'Bitmagnet',
    baseUrl: BITMAGNET_TORZNAB_URL,
    type,
    imdbId,
    targetSeason,
    targetEpisode,
    isAnime,
  });
}
