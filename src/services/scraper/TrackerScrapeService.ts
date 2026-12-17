import dgram from 'dgram';
import crypto from 'crypto';
import dns from 'dns';
import { Op } from 'sequelize';
import { Torrent } from '../../database/models.js';
import { Logger } from '../../utils/logger.js';

export interface TrackerSwarmStats {
  seeds: number;
  peers: number;
  completed?: number;
}

interface TrackerEndpoint {
  host: string;
  port: number;
  key: string;
}

interface CacheEntry {
  seeds: number;
  peers: number;
  ts: number;
  positive: boolean;
}

interface DnsCacheEntry {
  ip: string;
  ts: number;
}

const DEFAULT_UDP_TRACKERS: Array<[string, number]> = [
  ['tracker.opentrackr.org', 1337],
  ['open.stealth.si', 80],
  ['tracker.torrent.eu.org', 451],
  ['open.demonii.com', 1337],
  ['explodie.org', 6969],
  ['tracker.dler.org', 6969],
  ['tracker-udp.gbitt.info', 80],
];

// Trackers legados mortos que aparecem muito em magnets antigos brasileiros
const DEAD_LEGACY_HOSTS = new Set<string>([
  'tracker.publicbt.com',
  'tracker.istole.it',
  'tracker.openbittorrent.com',
  'tracker.ccc.de',
  'tracker.trackerfix.com',
  '9.rarbg.to',
  '9.rarbg.me',
  'exodus.desync.com',
]);

const MAX_HASHES_PER_PACKET = 70; // BEP-15 limite seguro dentro de MTU 1500 (~1416 bytes)
const POSITIVE_TTL_MS = 30 * 60 * 1000; // 30 min
const ZERO_TTL_MS = 10 * 60 * 1000; // 10 min
const DNS_TTL_MS = 30 * 60 * 1000; // 30 min
const DEAD_TRACKER_COOLDOWN_MS = 15 * 60 * 1000; // 15 min
const CACHE_MAX_ENTRIES = 10000;

export class TrackerScrapeService {
  private static instance: TrackerScrapeService;
  private readonly logger = new Logger('TrackerScrape');

  private readonly hashCache = new Map<string, CacheEntry>();
  private readonly dnsCache = new Map<string, DnsCacheEntry>();
  private readonly failedTrackers = new Map<string, number>();

  private constructor() {}

  public static getInstance(): TrackerScrapeService {
    if (!TrackerScrapeService.instance) {
      TrackerScrapeService.instance = new TrackerScrapeService();
    }
    return TrackerScrapeService.instance;
  }

  /**
   * Extrai endpoints `udp://host:port` presentes nos parâmetros `tr=` de um link magnet.
   */
  public extractUdpTrackersFromMagnet(magnet?: string | null): TrackerEndpoint[] {
    if (!magnet || typeof magnet !== 'string') return [];
    const out: TrackerEndpoint[] = [];
    const seen = new Set<string>();

    const matches = magnet.matchAll(/[?&]tr=([^&]+)/gi);
    for (const m of matches) {
      let decoded = '';
      try {
        decoded = decodeURIComponent(m[1]);
      } catch {
        continue;
      }
      const parsed = decoded.match(/^udp:\/\/([a-z0-9.-]+):(\d+)/i);
      if (!parsed) continue;
      const host = parsed[1].toLowerCase();
      const port = parseInt(parsed[2], 10);
      if (!host || !Number.isFinite(port) || port <= 0 || port > 65535) continue;
      if (DEAD_LEGACY_HOSTS.has(host)) continue;
      const key = `${host}:${port}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ host, port, key });
    }
    return out;
  }

  private isTrackerOnCooldown(key: string, now: number): boolean {
    const failedAt = this.failedTrackers.get(key);
    if (!failedAt) return false;
    if (now - failedAt > DEAD_TRACKER_COOLDOWN_MS) {
      this.failedTrackers.delete(key);
      return false;
    }
    return true;
  }

  private async resolveHostIpv4(host: string): Promise<string | null> {
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return host;
    const now = Date.now();
    const cached = this.dnsCache.get(host);
    if (cached && now - cached.ts <= DNS_TTL_MS) {
      return cached.ip;
    }
    try {
      const res = await dns.promises.lookup(host, { family: 4 });
      if (res?.address) {
        this.dnsCache.set(host, { ip: res.address, ts: now });
        return res.address;
      }
    } catch {
      // silencioso
    }
    return null;
  }

  private evictCacheIfNeeded(): void {
    if (this.hashCache.size <= CACHE_MAX_ENTRIES) return;
    const removeCount = this.hashCache.size - CACHE_MAX_ENTRIES;
    const iter = this.hashCache.keys();
    for (let i = 0; i < removeCount; i++) {
      const n = iter.next();
      if (n.done) break;
      this.hashCache.delete(n.value);
    }
  }

  /**
   * Executa um scrape BEP-15 UDP em lote (até 70 infoHashes por pacote) contra 1 tracker.
   */
  private async scrapeSingleTracker(
    endpoint: TrackerEndpoint,
    hashes: string[],
    timeoutMs: number
  ): Promise<Map<string, TrackerSwarmStats> | null> {
    const ip = await this.resolveHostIpv4(endpoint.host);
    if (!ip) {
      this.failedTrackers.set(endpoint.key, Date.now());
      return null;
    }

    return new Promise<Map<string, TrackerSwarmStats> | null>((resolve) => {
      const sock = dgram.createSocket('udp4');
      let finished = false;
      const done = (val: Map<string, TrackerSwarmStats> | null) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        try { sock.close(); } catch {}
        resolve(val);
      };

      const timer = setTimeout(() => done(null), timeoutMs);
      sock.on('error', () => done(null));

      const txConnect = crypto.randomBytes(4).readUInt32BE(0);
      const connectPacket = Buffer.alloc(16);
      // Protocol ID 0x41727101980
      connectPacket.writeUInt32BE(0x00000417, 0);
      connectPacket.writeUInt32BE(0x27101980, 4);
      connectPacket.writeUInt32BE(0, 8); // action = connect
      connectPacket.writeUInt32BE(txConnect, 12);

      let step: 'connect' | 'scrape' = 'connect';
      let txScrape = 0;

      sock.on('message', (msg) => {
        try {
          if (step === 'connect' && msg.length >= 16) {
            const action = msg.readUInt32BE(0);
            const rxTx = msg.readUInt32BE(4);
            if (action !== 0 || rxTx !== txConnect) return;

            const connHi = msg.readUInt32BE(8);
            const connLo = msg.readUInt32BE(12);
            step = 'scrape';
            txScrape = crypto.randomBytes(4).readUInt32BE(0);

            const scrapePacket = Buffer.alloc(16 + hashes.length * 20);
            scrapePacket.writeUInt32BE(connHi, 0);
            scrapePacket.writeUInt32BE(connLo, 4);
            scrapePacket.writeUInt32BE(2, 8); // action = scrape
            scrapePacket.writeUInt32BE(txScrape, 12);

            for (let i = 0; i < hashes.length; i++) {
              Buffer.from(hashes[i], 'hex').copy(scrapePacket, 16 + i * 20);
            }

            sock.send(scrapePacket, endpoint.port, ip, (err) => {
              if (err) done(null);
            });
          } else if (step === 'scrape' && msg.length >= 8) {
            const action = msg.readUInt32BE(0);
            const rxTx = msg.readUInt32BE(4);
            if (action !== 2 || rxTx !== txScrape) return;

            const map = new Map<string, TrackerSwarmStats>();
            for (let i = 0; i < hashes.length; i++) {
              const offset = 8 + i * 12;
              if (offset + 12 > msg.length) break;
              const seeds = msg.readUInt32BE(offset);
              const completed = msg.readUInt32BE(offset + 4);
              const peers = msg.readUInt32BE(offset + 8);
              // Proteção contra respostas corrompidas (> 10M é impossível)
              if (seeds > 10_000_000 || peers > 10_000_000) continue;
              map.set(hashes[i], { seeds, peers, completed });
            }
            done(map);
          }
        } catch {
          done(null);
        }
      });

      sock.send(connectPacket, endpoint.port, ip, (err) => {
        if (err) done(null);
      });
    });
  }

  /**
   * Consulta seeds e peers em lote para uma lista de infoHashes (40 hex) via trackers UDP públicos
   * + eventuais trackers UDP dos magnets fornecidos.
   * Retorna um Map<infoHashLower, { seeds, peers }>.
   */
  public async scrapeHashes(
    hashesInput: string[],
    options?: {
      magnets?: string[];
      timeoutMs?: number;
      forceRefresh?: boolean;
    }
  ): Promise<Map<string, TrackerSwarmStats>> {
    const result = new Map<string, TrackerSwarmStats>();
    if (!hashesInput || hashesInput.length === 0) return result;

    const timeoutMs = options?.timeoutMs ?? 1200;
    const forceRefresh = options?.forceRefresh ?? false;
    const now = Date.now();

    const uniqueHashes = Array.from(
      new Set(
        hashesInput
          .map(h => (h || '').trim().toLowerCase())
          .filter(h => /^[a-f0-9]{40}$/.test(h))
      )
    );
    if (uniqueHashes.length === 0) return result;

    const toFetch: string[] = [];
    for (const h of uniqueHashes) {
      if (!forceRefresh) {
        const cached = this.hashCache.get(h);
        if (cached) {
          const ttl = cached.positive ? POSITIVE_TTL_MS : ZERO_TTL_MS;
          if (now - cached.ts <= ttl) {
            result.set(h, { seeds: cached.seeds, peers: cached.peers });
            continue;
          }
          this.hashCache.delete(h);
        }
      }
      toFetch.push(h);
    }

    if (toFetch.length === 0) return result;

    // Monta lista de trackers: 7 públicos rápidos + até 3 trackers UDP extras vindos dos magnets
    const endpoints: TrackerEndpoint[] = [];
    const seenEndpoints = new Set<string>();

    for (const [host, port] of DEFAULT_UDP_TRACKERS) {
      const key = `${host}:${port}`;
      if (this.isTrackerOnCooldown(key, now)) continue;
      seenEndpoints.add(key);
      endpoints.push({ host, port, key });
    }

    if (options?.magnets?.length) {
      let extrasAdded = 0;
      for (const magnet of options.magnets) {
        if (extrasAdded >= 3) break;
        for (const ep of this.extractUdpTrackersFromMagnet(magnet)) {
          if (extrasAdded >= 3) break;
          if (seenEndpoints.has(ep.key) || this.isTrackerOnCooldown(ep.key, now)) continue;
          seenEndpoints.add(ep.key);
          endpoints.push(ep);
          extrasAdded++;
        }
      }
    }

    // Se todos os default entraram em cooldown por queda momentânea, tenta os 3 principais novamente
    if (endpoints.length === 0) {
      for (const [host, port] of DEFAULT_UDP_TRACKERS.slice(0, 3)) {
        endpoints.push({ host, port, key: `${host}:${port}` });
      }
    }

    const startTime = Date.now();
    let respondedTrackers = 0;

    for (let i = 0; i < toFetch.length; i += MAX_HASHES_PER_PACKET) {
      const chunk = toFetch.slice(i, i + MAX_HASHES_PER_PACKET);
      const chunkMerged = new Map<string, TrackerSwarmStats>();

      // Roda todos os trackers em paralelo; coleta cada resposta conforme chega para não perder
      // trackers rápidos caso algum tracker atinja o timeout.
      await new Promise<void>((resolve) => {
        let pending = endpoints.length;
        let resolved = false;
        const finish = () => {
          if (resolved) return;
          resolved = true;
          clearTimeout(overallTimer);
          resolve();
        };

        const overallTimer = setTimeout(finish, timeoutMs);

        for (const ep of endpoints) {
          this.scrapeSingleTracker(ep, chunk, timeoutMs)
            .then((map) => {
              if (map) {
                respondedTrackers++;
                for (const [h, stats] of map.entries()) {
                  const prev = chunkMerged.get(h);
                  if (!prev) {
                    chunkMerged.set(h, { ...stats });
                  } else {
                    chunkMerged.set(h, {
                      seeds: Math.max(prev.seeds, stats.seeds),
                      peers: Math.max(prev.peers, stats.peers),
                      completed: Math.max(prev.completed || 0, stats.completed || 0),
                    });
                  }
                }
              }
            })
            .catch(() => {})
            .finally(() => {
              pending--;
              if (pending <= 0) finish();
            });
        }
      });

      const ts = Date.now();
      for (const h of chunk) {
        const stats = chunkMerged.get(h) || { seeds: 0, peers: 0 };
        result.set(h, stats);
        if (respondedTrackers > 0) {
          this.hashCache.set(h, {
            seeds: stats.seeds,
            peers: stats.peers,
            ts,
            positive: stats.seeds > 0 || stats.peers > 0,
          });
        }
      }
    }

    this.evictCacheIfNeeded();

    const withSeeds = toFetch.filter(h => (result.get(h)?.seeds || 0) > 0).length;
    const withPeers = toFetch.filter(h => (result.get(h)?.peers || 0) > 0).length;
    this.logger.debug('UDP scrape concluído', {
      hashes: toFetch.length,
      withSeeds,
      withPeers,
      respondedTrackers,
      durationMs: Date.now() - startTime,
    });

    return result;
  }

  /**
   * Preenche em segundo plano seeds e peers reais para torrents já salvos no PostgreSQL
   * que ainda estão sem seeders ou sem peers. Zero chamadas ao TorBox.
   */
  public async backfillDatabaseMissingStats(limit = 400): Promise<{ checked: number; updated: number }> {
    const startTime = Date.now();
    try {
      const rows = await Torrent.findAll({
        attributes: ['infoHash', 'magnet', 'seeders', 'peers'],
        where: {
          [Op.or]: [
            { seeders: { [Op.is]: null } },
            { seeders: { [Op.lte]: 0 } },
            { peers: { [Op.is]: null } },
          ],
        } as any,
        order: [['lastSeen', 'DESC']],
        limit,
        raw: true,
      });

      if (rows.length === 0) {
        return { checked: 0, updated: 0 };
      }

      const hashes = rows
        .map((r: any) => String(r.infoHash || '').toLowerCase())
        .filter(h => /^[a-f0-9]{40}$/.test(h));

      if (hashes.length === 0) return { checked: 0, updated: 0 };

      const scraped = await this.scrapeHashes(hashes, { timeoutMs: 2500 });
      let updated = 0;

      for (const row of rows as any[]) {
        const hash = String(row.infoHash || '').toLowerCase();
        const stats = scraped.get(hash);
        if (!stats) continue;

        const existingSeeds = Number(row.seeders) || 0;
        const existingPeers = row.peers === null || row.peers === undefined ? -1 : Number(row.peers);

        const nextSeeds = stats.seeds > 0 ? stats.seeds : existingSeeds;
        const nextPeers = stats.peers > 0 ? stats.peers : (existingPeers >= 0 ? existingPeers : 0);

        if (nextSeeds !== existingSeeds || nextPeers !== existingPeers) {
          await Torrent.update(
            { seeders: nextSeeds, peers: nextPeers },
            { where: { infoHash: row.infoHash } }
          ).catch(() => {});
          updated++;
        }
      }

      this.logger.info('🌱 Backfill UDP de seeds/peers concluído', {
        checked: hashes.length,
        updated,
        durationMs: Date.now() - startTime,
      });

      return { checked: hashes.length, updated };
    } catch (error: any) {
      this.logger.warn('Falha no backfill UDP de seeds/peers', {
        error: error?.message || 'erro desconhecido',
      });
      return { checked: 0, updated: 0 };
    }
  }
}

export default TrackerScrapeService;
