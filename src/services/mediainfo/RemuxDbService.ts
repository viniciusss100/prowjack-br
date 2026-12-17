import axios from 'axios';
import crypto from 'crypto';
import { execFile } from 'child_process';
import { Op } from 'sequelize';
import { Torrent } from '../../database/models.js';
import { getAxiosNetworkConfig, getProxyUrl } from '../../utils/proxyAgent.js';
import { Logger } from '../../utils/logger.js';

export interface RemuxDbSource {
  kind?: string;
  filename?: string | null;
  indexer?: string | null;
  indexer_guid?: string | null;
  torrent_info_hash?: string | null;
  torrent_file_idx?: number | null;
}

export interface RemuxDbTrack {
  kind: string;
  idx: number;
  codec?: string | null;
  language?: string | null;
  title?: string | null;
  width?: number | null;
  height?: number | null;
  channels?: number | null;
  channel_layout?: string | null;
  dv_profile?: number | null;
  hdr10_plus_present?: boolean;
  color_transfer?: string | null;
  is_default?: boolean;
  is_forced?: boolean;
  is_hearing_impaired?: boolean;
}

export interface RemuxDbVersion {
  container?: string | null;
  duration?: number | null;
  size?: number | null;
  bitrate?: number | null;
  sources: RemuxDbSource[];
  tracks: RemuxDbTrack[];
}

export interface RemuxDbEnrichment {
  size?: number;
  duration?: number;
  bitrate?: number;
  container?: string;
  resolution?: string;
  language?: 'PT-BR' | 'Dual' | 'Multi' | 'EN';
  realFilename?: string;
  hasPortugueseAudio?: boolean;
  hasPortugueseSubtitles?: boolean;
}

export interface RemuxDbContributeJob {
  streamUrl: string;
  infoHash: string;
  imdbId: string;
  type: 'movie' | 'series';
  season?: number;
  episode?: number;
  filename?: string;
}

interface CacheEntry {
  versions: RemuxDbVersion[];
  ts: number;
  ttlMs: number;
}

interface FfprobeStream {
  index: number;
  codec_type?: string;
  codec_name?: string;
  codec_tag_string?: string;
  profile?: string;
  width?: number;
  height?: number;
  level?: number;
  field_order?: string;
  refs?: number;
  r_frame_rate?: string;
  avg_frame_rate?: string;
  bit_rate?: string;
  bits_per_raw_sample?: string;
  pix_fmt?: string;
  color_primaries?: string;
  color_range?: string;
  color_space?: string;
  color_transfer?: string;
  display_aspect_ratio?: string;
  channels?: number;
  channel_layout?: string;
  sample_rate?: string;
  side_data_list?: Array<{
    side_data_type?: string;
    dv_profile?: number;
    dv_level?: number;
    dv_bl_signal_compatibility_id?: number;
  }>;
  tags?: Record<string, string | undefined>;
  disposition?: Record<string, number | undefined>;
}

interface FfprobeOutput {
  streams?: FfprobeStream[];
  frames?: Array<{
    stream_index?: number;
    side_data_list?: Array<{ side_data_type?: string }>;
  }>;
  format?: {
    format_name?: string;
    duration?: string;
    size?: string;
    bit_rate?: string;
  };
}

const DEFAULT_BASE_URL = 'https://remuxdb.1632022.xyz';
const POSITIVE_TTL_MS = 6 * 60 * 60 * 1000; // 6h
const NEGATIVE_TTL_MS = 30 * 60 * 1000; // 30m
const ERROR_TTL_MS = 60 * 1000; // 60s
const CACHE_MAX = 3000;
const PROBE_TIMEOUT_MS = 30_000;
const MAX_FFPROBE_OUTPUT_BYTES = 8 * 1024 * 1024;
const MAX_QUEUED_JOBS = 30;
const MAX_PROBED_KEYS = 5000;

const HDR10_PLUS_SIDE_DATA = new Set([
  'HDR Dynamic Metadata SMPTE2094-40 (HDR10+)',
  'HDR10+ Dynamic Metadata (SMPTE 2094-40)',
]);

const PT_LANG_CODES = new Set(['por', 'pt', 'pt-br', 'pob', 'portuguese', 'brazilian']);
const EN_LANG_CODES = new Set(['eng', 'en', 'en-us', 'en-gb', 'english']);

function baseName(p?: string | null): string {
  if (!p) return '';
  return (p.split('/').pop() || p).trim().toLowerCase();
}

function toNumber(v: unknown): number | undefined {
  const n = Number(v);
  return v !== undefined && v !== '' && Number.isFinite(n) && n >= 0 ? n : undefined;
}

function toText(v: unknown, maxLen = 512): string | undefined {
  if (typeof v !== 'string') return undefined;
  const t = v.trim();
  return t ? t.slice(0, maxLen) : undefined;
}

function parseFrameRate(rate?: string): number | undefined {
  if (!rate) return undefined;
  const [num, den] = rate.split('/').map(Number);
  const fps = den ? num / den : num;
  return Number.isFinite(fps) && fps > 0 ? fps : undefined;
}

function pixelBitDepth(pixFmt?: string): number | undefined {
  if (!pixFmt) return undefined;
  const depth = /p(\d{2})(?:le|be)?$/.exec(pixFmt)?.[1];
  return depth ? Number(depth) : /^yuvj?4\d\dp$/.test(pixFmt) ? 8 : undefined;
}

function cleanCodecTag(tag?: string): string | undefined {
  return tag && !/^(\[0\])+$/.test(tag) ? toText(tag) : undefined;
}

function heightToResolution(height?: number | null): string | undefined {
  if (!height || !Number.isFinite(height) || height <= 0) return undefined;
  if (height >= 2000) return '2160p';
  if (height >= 1300) return '1440p';
  if (height >= 1000) return '1080p';
  if (height >= 680) return '720p';
  if (height >= 440) return '480p';
  return undefined;
}

function deriveClientId(): string {
  const envId = (process.env.REMUXDB_CLIENT_ID || '').trim();
  if (envId) return envId;

  // Deriva um UUID determinístico sem expor o segredo (estável entre restarts)
  const seed = process.env.CONFIG_SECRET || process.env.ENCRYPTION_KEY || process.env.DATABASE_URL || 'brasilrd-remuxdb-client';
  const hash = crypto.createHash('sha256').update(`remuxdb-client:${seed}`).digest();
  hash[6] = (hash[6] & 0x0f) | 0x40;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export class RemuxDbService {
  private static instance: RemuxDbService;
  private readonly logger = new Logger('RemuxDB');
  private readonly clientId: string;
  private readonly baseUrl: string;
  private readonly ffprobePath: string;

  private readonly cache = new Map<string, CacheEntry>();
  private readonly inFlight = new Map<string, Promise<RemuxDbVersion[]>>();
  private readonly probedKeys = new Set<string>();
  private readonly probeQueue: RemuxDbContributeJob[] = [];
  private probeRunning = false;
  private ffprobeAvailable: boolean | null = null;

  private stats = {
    lookups: 0,
    cacheHits: 0,
    matches: 0,
    probesQueued: 0,
    probesRun: 0,
    contributionsSent: 0,
    contributionsSkippedExisting: 0,
    contributionsFailed: 0,
  };

  private constructor() {
    this.clientId = deriveClientId();
    this.baseUrl = (process.env.REMUXDB_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.ffprobePath = (process.env.FFPROBE_PATH || 'ffprobe').trim() || 'ffprobe';
  }

  public static getInstance(): RemuxDbService {
    if (!RemuxDbService.instance) {
      RemuxDbService.instance = new RemuxDbService();
    }
    return RemuxDbService.instance;
  }

  public isEnabled(): boolean {
    const raw = (process.env.REMUXDB_ENABLED || 'true').trim().toLowerCase();
    return raw !== 'false' && raw !== '0' && raw !== 'no';
  }

  public isContributeEnabled(): boolean {
    if (!this.isEnabled()) return false;
    const raw = (process.env.REMUXDB_CONTRIBUTE || 'true').trim().toLowerCase();
    return raw !== 'false' && raw !== '0' && raw !== 'no';
  }

  public getStats() {
    return {
      enabled: this.isEnabled(),
      contributeEnabled: this.isContributeEnabled(),
      baseUrl: this.baseUrl,
      ffprobeAvailable: this.ffprobeAvailable,
      cacheSize: this.cache.size,
      queueLength: this.probeQueue.length,
      ...this.stats,
    };
  }

  private buildMediaId(imdbId: string, season?: number, episode?: number): string {
    const base = imdbId.split(':')[0].trim();
    if (season !== undefined && episode !== undefined && season > 0 && episode > 0) {
      return `${base}:${season}:${episode}`;
    }
    return base;
  }

  private evictCacheIfNeeded(): void {
    if (this.cache.size <= CACHE_MAX) return;
    const remove = this.cache.size - CACHE_MAX;
    const iter = this.cache.keys();
    for (let i = 0; i < remove; i++) {
      const n = iter.next();
      if (n.done) break;
      this.cache.delete(n.value);
    }
  }

  /**
   * Busca versões já conhecidas no RemuxDB para um filme ou episódio (via proxy Gluetun).
   */
  public async fetchVersions(
    imdbId: string,
    season?: number,
    episode?: number,
    timeoutMs = 2000
  ): Promise<RemuxDbVersion[]> {
    if (!this.isEnabled() || !imdbId || !/^tt\d+/.test(imdbId)) return [];

    const mediaId = this.buildMediaId(imdbId, season, episode);
    const now = Date.now();
    const cached = this.cache.get(mediaId);
    if (cached && now - cached.ts <= cached.ttlMs) {
      this.stats.cacheHits++;
      return cached.versions;
    }

    const existingFlight = this.inFlight.get(mediaId);
    if (existingFlight) return existingFlight;

    this.stats.lookups++;
    const reqPromise = (async () => {
      try {
        const url = `${this.baseUrl}/api/media/${encodeURIComponent(mediaId)}/versions`;
        const response = await axios.get<RemuxDbVersion[]>(url, {
          ...getAxiosNetworkConfig(),
          timeout: timeoutMs,
          headers: {
            'x-client-id': this.clientId,
            Accept: 'application/json',
            'User-Agent': 'ProwJack/1.7',
          },
        });

        const versions = Array.isArray(response.data) ? response.data : [];
        this.cache.set(mediaId, {
          versions,
          ts: Date.now(),
          ttlMs: versions.length > 0 ? POSITIVE_TTL_MS : NEGATIVE_TTL_MS,
        });
        this.evictCacheIfNeeded();
        return versions;
      } catch (err: any) {
        this.cache.set(mediaId, {
          versions: [],
          ts: Date.now(),
          ttlMs: ERROR_TTL_MS,
        });
        this.logger.debug('RemuxDB lookup falhou', {
          mediaId,
          error: err?.response?.status || err?.code || err?.message || 'erro',
        });
        return [];
      } finally {
        this.inFlight.delete(mediaId);
      }
    })();

    this.inFlight.set(mediaId, reqPromise);
    return reqPromise;
  }

  /**
   * Faz match entre um infoHash local e a lista de versões retornada pelo RemuxDB.
   */
  public matchVersion(
    versions: RemuxDbVersion[],
    infoHash: string,
    opts?: { filename?: string; fileIdx?: number; size?: number }
  ): RemuxDbVersion | undefined {
    if (!versions.length || !infoHash) return undefined;
    const hashLower = infoHash.toLowerCase();

    const inTorrent = (s: RemuxDbSource) =>
      typeof s.torrent_info_hash === 'string' && s.torrent_info_hash.toLowerCase() === hashLower;

    const candidates = versions.filter(v => Array.isArray(v.sources) && v.sources.some(inTorrent));
    if (candidates.length === 0) return undefined;

    const targetName = baseName(opts?.filename);
    if (targetName) {
      const byName = candidates.find(v =>
        v.sources.some(s => inTorrent(s) && baseName(s.filename) === targetName)
      );
      if (byName) return byName;
    }

    if (opts?.fileIdx !== undefined && opts.fileIdx >= 0) {
      const byIdx = candidates.find(v =>
        v.sources.some(s => inTorrent(s) && s.torrent_file_idx === opts.fileIdx)
      );
      if (byIdx) return byIdx;
    }

    if (opts?.size && opts.size > 0) {
      const bySize = candidates.find(
        v => typeof v.size === 'number' && v.size > 0 && Math.abs(v.size - opts.size!) <= opts.size! * 0.02
      );
      if (bySize) return bySize;
    }

    // Para filmes (arquivo único), se há apenas 1 versão conhecida para aquele hash, casa direto
    if (candidates.length === 1) {
      return candidates[0];
    }

    return undefined;
  }

  /**
   * Extrai enriquecimento útil (size exato, resolução real, idiomas reais de áudio) de uma versão RemuxDB.
   */
  public extractEnrichment(version: RemuxDbVersion, infoHash?: string): RemuxDbEnrichment {
    const tracks = Array.isArray(version.tracks) ? version.tracks : [];
    const videoTrack = tracks.find(t => t.kind === 'video');
    const audioTracks = tracks.filter(t => t.kind === 'audio');
    const subtitleTracks = tracks.filter(t => t.kind === 'subtitle');

    const audioLangs = new Set<string>();
    let hasPt = false;
    let hasEn = false;
    let hasPtSubs = false;

    for (const s of subtitleTracks) {
      const lang = (s.language || '').trim().toLowerCase();
      const title = (s.title || '').trim().toLowerCase();
      if (PT_LANG_CODES.has(lang) || /\b(portugu[eê]s|pt[\s._-]?br|brazil|pob)\b/i.test(title)) {
        hasPtSubs = true;
        break;
      }
    }

    for (const a of audioTracks) {
      const lang = (a.language || '').trim().toLowerCase();
      const title = (a.title || '').trim().toLowerCase();
      if (PT_LANG_CODES.has(lang) || /\b(portugu[eê]s|pt[\s._-]?br|dublad[oa]|brazil)\b/i.test(title)) {
        hasPt = true;
        audioLangs.add('pt');
      } else if (EN_LANG_CODES.has(lang) || /\b(english|ingl[eê]s|original)\b/i.test(title)) {
        hasEn = true;
        audioLangs.add('en');
      } else if (lang && lang !== 'und' && lang !== 'unknown') {
        audioLangs.add(lang);
      }
    }

    let language: RemuxDbEnrichment['language'];
    if (hasPt && audioLangs.size >= 3) {
      language = 'Multi';
    } else if (hasPt && hasEn) {
      language = 'Dual';
    } else if (hasPt) {
      language = 'PT-BR';
    } else if (hasEn && audioLangs.size === 1) {
      language = 'EN';
    }

    const hashLower = infoHash?.toLowerCase();
    const matchingSource = hashLower
      ? version.sources?.find(s => s.torrent_info_hash?.toLowerCase() === hashLower && s.filename)
      : version.sources?.find(s => s.filename);

    const size = typeof version.size === 'number' && Number.isFinite(version.size) && version.size > 0
      ? Math.round(version.size)
      : undefined;

    this.stats.matches++;
    return {
      size,
      duration: typeof version.duration === 'number' && version.duration > 0 ? version.duration : undefined,
      bitrate: typeof version.bitrate === 'number' && version.bitrate > 0 ? version.bitrate : undefined,
      container: version.container || undefined,
      resolution: heightToResolution(videoTrack?.height),
      language,
      realFilename: matchingSource?.filename || undefined,
      hasPortugueseAudio: hasPt,
      hasPortugueseSubtitles: hasPtSubs,
    };
  }

  /**
   * Consulta RemuxDB em lote por um conjunto de infoHashes de um mesmo imdbId (+ S/E opcional).
   */
  public async enrichHashesForImdb(
    imdbId: string,
    items: Array<{ infoHash: string; filename?: string; fileIdx?: number; size?: number }>,
    season?: number,
    episode?: number,
    timeoutMs = 2000
  ): Promise<Map<string, RemuxDbEnrichment>> {
    const out = new Map<string, RemuxDbEnrichment>();
    if (!this.isEnabled() || !imdbId || items.length === 0) return out;

    const versions = await this.fetchVersions(imdbId, season, episode, timeoutMs);
    if (versions.length === 0) return out;

    for (const item of items) {
      const hash = (item.infoHash || '').toLowerCase();
      if (!hash || out.has(hash)) continue;
      const matched = this.matchVersion(versions, hash, {
        filename: item.filename,
        fileIdx: item.fileIdx,
        size: item.size,
      });
      if (matched) {
        out.set(hash, this.extractEnrichment(matched, hash));
      }
    }

    return out;
  }

  /**
   * Backfill leve em segundo plano para preencher `size` exato via RemuxDB (via Gluetun)
   * em torrents já salvos no Postgres que ainda estão sem tamanho.
   */
  public async backfillDatabaseMissingSizes(limit = 200): Promise<{ checked: number; updated: number }> {
    if (!this.isEnabled()) return { checked: 0, updated: 0 };
    const start = Date.now();
    try {
      const rows = await Torrent.findAll({
        attributes: ['infoHash', 'imdbId', 'imdbSeason', 'imdbEpisodeStart', 'title', 'size'],
        where: {
          imdbId: { [Op.ne]: null },
          [Op.or]: [{ size: { [Op.is]: null } }, { size: { [Op.lte]: 0 } }],
        } as any,
        order: [['lastSeen', 'DESC']],
        limit,
        raw: true,
      });

      if (rows.length === 0) return { checked: 0, updated: 0 };

      // Agrupa por (imdbId, season, episode) para fazer apenas 1 GET por título
      const groups = new Map<string, { imdbId: string; season?: number; episode?: number; rows: any[] }>();
      for (const r of rows as any[]) {
        if (!r.imdbId || !/^tt\d+/.test(r.imdbId)) continue;
        const season = typeof r.imdbSeason === 'number' && r.imdbSeason > 0 ? r.imdbSeason : undefined;
        const episode = typeof r.imdbEpisodeStart === 'number' && r.imdbEpisodeStart > 0 ? r.imdbEpisodeStart : undefined;
        const key = this.buildMediaId(r.imdbId, season, episode);
        const g = groups.get(key) || { imdbId: r.imdbId, season, episode, rows: [] as any[] };
        g.rows.push(r);
        groups.set(key, g);
      }

      let updated = 0;
      for (const g of groups.values()) {
        const enriched = await this.enrichHashesForImdb(
          g.imdbId,
          g.rows.map(r => ({ infoHash: r.infoHash, filename: r.title })),
          g.season,
          g.episode,
          3000
        );

        for (const r of g.rows) {
          const info = enriched.get(String(r.infoHash).toLowerCase());
          if (info?.size && info.size > 0) {
            await Torrent.update(
              { size: info.size },
              {
                where: {
                  infoHash: r.infoHash,
                  [Op.or]: [{ size: { [Op.is]: null } }, { size: { [Op.lte]: 0 } }],
                } as any,
              }
            ).catch(() => {});
            updated++;
          }
        }

        // Espaçamento gentil para não sobrecarregar a API comunitária do RemuxDB
        await new Promise(res => setTimeout(res, 250));
      }

      this.logger.info('🎬 Backfill RemuxDB de tamanhos concluído', {
        grupos: groups.size,
        checked: rows.length,
        updated,
        durationMs: Date.now() - start,
      });

      return { checked: rows.length, updated };
    } catch (err: any) {
      this.logger.warn('Falha no backfill RemuxDB', { error: err?.message || 'erro' });
      return { checked: 0, updated: 0 };
    }
  }

  // ── PROBE (ffprobe) + CONTRIBUIÇÃO AO REMUXDB ───────────────────

  /**
   * Enfileira um probe ffprobe + envio ao RemuxDB em segundo plano (não bloqueia o play).
   * Verifica antes se o RemuxDB já conhece esse hash+arquivo para não desperdiçar banda/CPU.
   */
  public queueContribution(job: RemuxDbContributeJob): void {
    if (!this.isContributeEnabled()) return;
    if (!job.streamUrl || !/^https?:\/\//i.test(job.streamUrl)) return;
    if (!job.infoHash || !/^[a-f0-9]{40}$/i.test(job.infoHash)) return;
    if (!job.imdbId || !/^tt\d+/.test(job.imdbId)) return;

    const dedupKey = `${job.infoHash.toLowerCase()}:${job.season ?? 0}:${job.episode ?? 0}`;
    if (this.probedKeys.has(dedupKey)) return;
    if (this.probeQueue.length >= MAX_QUEUED_JOBS) return;

    if (this.probedKeys.size >= MAX_PROBED_KEYS) {
      const first = this.probedKeys.values().next().value;
      if (first) this.probedKeys.delete(first);
    }
    this.probedKeys.add(dedupKey);
    this.probeQueue.push({ ...job, infoHash: job.infoHash.toLowerCase() });
    this.stats.probesQueued++;

    void this.drainProbeQueue();
  }

  private async drainProbeQueue(): Promise<void> {
    if (this.probeRunning) return;
    this.probeRunning = true;
    try {
      while (this.probeQueue.length > 0) {
        const job = this.probeQueue.shift()!;
        await this.processContributionJob(job).catch(err => {
          this.logger.debug('Erro na fila de contribuição RemuxDB', {
            infoHash: job.infoHash.substring(0, 12),
            error: err?.message || 'erro',
          });
        });
      }
    } finally {
      this.probeRunning = false;
    }
  }

  private async checkFfprobeAvailable(): Promise<boolean> {
    if (this.ffprobeAvailable !== null) return this.ffprobeAvailable;
    this.ffprobeAvailable = await new Promise<boolean>((resolve) => {
      execFile(this.ffprobePath, ['-version'], { timeout: 5000 }, (err) => {
        resolve(!err);
      });
    });
    if (!this.ffprobeAvailable) {
      this.logger.warn('ffprobe não encontrado no container — contribuições ao RemuxDB desativadas');
    }
    return this.ffprobeAvailable;
  }

  private runFfprobe(streamUrl: string): Promise<FfprobeOutput> {
    return new Promise((resolve, reject) => {
      const proxyUrl = getProxyUrl();
      const env: NodeJS.ProcessEnv = { ...process.env };
      if (proxyUrl) {
        env.http_proxy = proxyUrl;
        env.https_proxy = proxyUrl;
        env.HTTP_PROXY = proxyUrl;
        env.HTTPS_PROXY = proxyUrl;
      }

      const args = [
        '-v', 'error',
        '-print_format', 'json',
        '-show_format',
        '-show_streams',
        '-show_chapters',
        '-show_frames',
        '-show_entries', 'frame=stream_index,side_data_list',
        '-read_intervals', '%+#5',
        streamUrl,
      ];

      execFile(
        this.ffprobePath,
        args,
        {
          timeout: PROBE_TIMEOUT_MS,
          maxBuffer: MAX_FFPROBE_OUTPUT_BYTES,
          env,
        },
        (error, stdout) => {
          if (error) return reject(error);
          try {
            resolve(JSON.parse(stdout) as FfprobeOutput);
          } catch (e) {
            reject(e);
          }
        }
      );
    });
  }

  private extractFilenameFromUrl(streamUrl: string, fallback?: string): string {
    try {
      const u = new URL(streamUrl);
      const seg = decodeURIComponent(u.pathname.split('/').pop() || '').trim();
      if (seg && /\.(mkv|mp4|avi|mov|m4v|webm|ts|m2ts)$/i.test(seg)) {
        return seg;
      }
    } catch {
      // ignora
    }
    return (fallback || '').split('/').pop() || 'video.mkv';
  }

  private buildRemuxDbTracks(output: FfprobeOutput) {
    const hdr10PlusIndices = new Set<number>();
    for (const f of output.frames ?? []) {
      if (
        f.stream_index !== undefined &&
        f.side_data_list?.some(s => HDR10_PLUS_SIDE_DATA.has(s.side_data_type ?? ''))
      ) {
        hdr10PlusIndices.add(f.stream_index);
      }
    }

    const tracks: Record<string, unknown>[] = [];
    for (const s of output.streams ?? []) {
      const flag = (k: string) => s.disposition?.[k] === 1;
      const common = {
        idx: s.index,
        codec: toText(s.codec_name) ?? '',
        bit_rate: toNumber(s.bit_rate ?? s.tags?.BPS),
        profile: toText(s.profile),
        title: toText(s.tags?.title),
        language: toText(s.tags?.language),
        is_default: flag('default'),
        is_forced: flag('forced'),
        is_hearing_impaired: flag('hearing_impaired'),
        is_external: false,
      };

      if (s.codec_type === 'video') {
        if (s.disposition?.attached_pic === 1) continue;
        const dovi = s.side_data_list?.find(d => d.side_data_type === 'DOVI configuration record');
        tracks.push({
          ...common,
          kind: 'video',
          codec_tag: cleanCodecTag(s.codec_tag_string),
          width: toNumber(s.width) ?? 0,
          height: toNumber(s.height) ?? 0,
          fps: parseFrameRate(s.r_frame_rate),
          avg_fps: parseFrameRate(s.avg_frame_rate),
          bit_depth: toNumber(s.bits_per_raw_sample) ?? pixelBitDepth(s.pix_fmt),
          pixel_format: toText(s.pix_fmt),
          color_primaries: toText(s.color_primaries),
          color_range: toText(s.color_range),
          color_space: toText(s.color_space),
          color_transfer: toText(s.color_transfer),
          aspect_ratio: toText(s.display_aspect_ratio),
          level: toNumber(s.level),
          ref_frames: toNumber(s.refs),
          is_interlaced:
            s.field_order && s.field_order !== 'unknown'
              ? s.field_order !== 'progressive'
              : undefined,
          hdr10_plus_present: hdr10PlusIndices.has(s.index),
          dv_profile: toNumber(dovi?.dv_profile),
          dv_level: toNumber(dovi?.dv_level),
          dv_bl_signal_compat_id: toNumber(dovi?.dv_bl_signal_compatibility_id),
        });
      } else if (s.codec_type === 'audio') {
        tracks.push({
          ...common,
          kind: 'audio',
          channels: toNumber(s.channels) ?? 0,
          sample_rate: toNumber(s.sample_rate) ?? 0,
          channel_layout: toText(s.channel_layout),
        });
      } else if (s.codec_type === 'subtitle') {
        tracks.push({
          ...common,
          kind: 'subtitle',
        });
      }
    }

    return tracks;
  }

  private async processContributionJob(job: RemuxDbContributeJob): Promise<void> {
    if (!(await this.checkFfprobeAvailable())) return;

    const isEpisode = job.type === 'series' && job.season !== undefined && job.episode !== undefined;
    const filename = this.extractFilenameFromUrl(job.streamUrl, job.filename);
    const filenameBase = baseName(filename);

    // 1. Checa primeiro no RemuxDB se esse hash (+ arquivo) já existe para evitar ffprobe desnecessário
    const existingVersions = await this.fetchVersions(
      job.imdbId,
      isEpisode ? job.season : undefined,
      isEpisode ? job.episode : undefined,
      3000
    );
    const alreadyKnown = existingVersions.some(v =>
      v.sources?.some(
        s =>
          s.torrent_info_hash?.toLowerCase() === job.infoHash &&
          (!filenameBase || !s.filename || baseName(s.filename) === filenameBase)
      )
    );
    if (alreadyKnown) {
      this.stats.contributionsSkippedExisting++;
      this.logger.debug('RemuxDB já possui este release — pulando ffprobe', {
        imdbId: job.imdbId,
        infoHash: job.infoHash.substring(0, 12),
      });
      return;
    }

    // 2. Executa ffprobe lendo apenas o cabeçalho do stream HTTP do TorBox (via proxy Gluetun)
    this.stats.probesRun++;
    const output = await this.runFfprobe(job.streamUrl);
    const size = toNumber(output.format?.size);
    const duration = toNumber(output.format?.duration);
    const bitrate = toNumber(output.format?.bit_rate);
    const container = toText(output.format?.format_name) ?? '';
    const tracks = this.buildRemuxDbTracks(output);

    if (!size || size <= 0 || tracks.length === 0) {
      this.stats.contributionsFailed++;
      return;
    }

    // Aproveita e atualiza o tamanho exato no nosso próprio PostgreSQL se ainda estava faltando
    await Torrent.update(
      { size: Math.round(size) },
      {
        where: {
          infoHash: job.infoHash,
          [Op.or]: [{ size: { [Op.is]: null } }, { size: { [Op.lte]: 0 } }],
        } as any,
      }
    ).catch(() => {});

    // 3. Envia a contribuição ao RemuxDB pelo proxy Gluetun
    const payload: Record<string, unknown> = {
      client_id: this.clientId,
      kind: isEpisode ? 'episode' : 'movie',
      filename,
      torrent_info_hash: job.infoHash,
      container,
      size: Math.round(size),
      duration: duration ?? 0,
      bitrate: bitrate ? Math.round(bitrate) : undefined,
      season: isEpisode ? job.season : undefined,
      episode: isEpisode ? job.episode : undefined,
      external_ids: { imdb_id: job.imdbId.split(':')[0] },
      tracks,
    };

    try {
      const resp = await axios.post(`${this.baseUrl}/api/mediainfo`, payload, {
        ...getAxiosNetworkConfig(),
        timeout: 10_000,
        headers: {
          'Content-Type': 'application/json',
          'x-client-id': this.clientId,
          'User-Agent': 'ProwJack/1.7',
        },
        validateStatus: () => true,
      });

      if (resp.status >= 200 && resp.status < 300) {
        this.stats.contributionsSent++;
        this.cache.delete(this.buildMediaId(job.imdbId, isEpisode ? job.season : undefined, isEpisode ? job.episode : undefined));
        this.logger.info('📤 Contribuição enviada ao RemuxDB', {
          imdbId: job.imdbId,
          infoHash: job.infoHash.substring(0, 12),
          filename: filename.substring(0, 60),
          tracks: tracks.length,
          sizeMB: Math.round(size / (1024 * 1024)),
        });
      } else {
        this.stats.contributionsFailed++;
        this.logger.warn('RemuxDB recusou contribuição', {
          status: resp.status,
          infoHash: job.infoHash.substring(0, 12),
          body: typeof resp.data === 'string' ? resp.data.slice(0, 200) : JSON.stringify(resp.data || {}).slice(0, 200),
        });
      }
    } catch (err: any) {
      this.stats.contributionsFailed++;
      this.logger.warn('Falha ao enviar contribuição ao RemuxDB', {
        infoHash: job.infoHash.substring(0, 12),
        error: err?.message || 'erro',
      });
    }
  }
}

export default RemuxDbService;
