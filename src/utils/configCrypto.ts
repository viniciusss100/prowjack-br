import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { Logger } from './logger.js';

const logger = new Logger('ConfigCrypto');

export interface EncryptedUserConfig {
  apiKey: string;
  quality?: string;
}

const TOKEN_PREFIX = 'enc.';
const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12;
const TAG_LENGTH = 16;

let cachedKey: Buffer | null = null;

function resolveSecretKey(): Buffer {
  if (cachedKey) return cachedKey;

  const envSecret = (
    process.env.CONFIG_SECRET ||
    process.env.ENCRYPTION_KEY ||
    ''
  ).trim();

  if (envSecret.length >= 16) {
    cachedKey = crypto.createHash('sha256').update(envSecret).digest();
    return cachedKey;
  }

  // Fallback seguro: persiste uma chave aleatória local para sobreviver restarts caso CONFIG_SECRET não tenha sido definido
  const secretFilePath = path.join(process.cwd(), '.config-secret');
  try {
    if (fs.existsSync(secretFilePath)) {
      const existing = fs.readFileSync(secretFilePath, 'utf8').trim();
      if (existing.length >= 32) {
        cachedKey = crypto.createHash('sha256').update(existing).digest();
        return cachedKey;
      }
    }
    const generated = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(secretFilePath, generated, { mode: 0o600 });
    cachedKey = crypto.createHash('sha256').update(generated).digest();
    logger.warn('CONFIG_SECRET não definido no .env — chave gerada automaticamente em .config-secret');
    return cachedKey;
  } catch {
    // Último recurso (somente memória)
    const ephemeral = crypto.randomBytes(32);
    cachedKey = ephemeral;
    logger.warn('CONFIG_SECRET não definido e sem permissão de escrita — usando chave efêmera em memória');
    return cachedKey;
  }
}

export function encryptConfig(cfg: EncryptedUserConfig): string {
  const key = resolveSecretKey();
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);

  const payload = JSON.stringify({
    k: cfg.apiKey.trim(),
    ...(cfg.quality ? { q: cfg.quality.trim() } : {}),
  });

  const encrypted = Buffer.concat([cipher.update(payload, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  const combined = Buffer.concat([iv, tag, encrypted]);

  return `${TOKEN_PREFIX}${combined.toString('base64url')}`;
}

export function decryptConfig(token: string): EncryptedUserConfig | null {
  if (!token || !token.startsWith(TOKEN_PREFIX)) return null;
  try {
    const raw = Buffer.from(token.slice(TOKEN_PREFIX.length), 'base64url');
    if (raw.length <= IV_LENGTH + TAG_LENGTH) return null;

    const iv = raw.subarray(0, IV_LENGTH);
    const tag = raw.subarray(IV_LENGTH, IV_LENGTH + TAG_LENGTH);
    const ciphertext = raw.subarray(IV_LENGTH + TAG_LENGTH);

    const key = resolveSecretKey();
    const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
    decipher.setAuthTag(tag);

    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    const parsed = JSON.parse(decrypted);
    if (!parsed || typeof parsed.k !== 'string' || parsed.k.trim().length < 10) {
      return null;
    }

    return {
      apiKey: parsed.k.trim(),
      quality: typeof parsed.q === 'string' && parsed.q.trim() ? parsed.q.trim() : undefined,
    };
  } catch {
    return null;
  }
}

/**
 * Criptografa apenas a apiKey para embutir em URLs /resolve/torbox/:apiKey/...
 * Evita que a chave TorBox apareça em texto claro em links de stream ou logs de player/proxy.
 */
export function encryptApiKey(apiKey: string): string {
  if (!apiKey) return apiKey;
  if (apiKey.startsWith(TOKEN_PREFIX)) return apiKey;
  return encryptConfig({ apiKey });
}

/**
 * Aceita tanto token cifrado (`enc....`) quanto chave legada em texto claro (retrocompatibilidade).
 */
export function decryptApiKey(value: string): string | null {
  if (!value || typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.startsWith(TOKEN_PREFIX)) {
    const cfg = decryptConfig(trimmed);
    return cfg ? cfg.apiKey : null;
  }
  return trimmed.length >= 10 ? trimmed : null;
}

export function hashApiKeyForCache(apiKey: string): string {
  return crypto.createHash('sha256').update(apiKey).digest('hex').slice(0, 16);
}

export function createHmacAuthToken(apiKey: string, ip: string): string {
  const key = resolveSecretKey();
  const timestamp = Date.now().toString();
  const sig = crypto
    .createHmac('sha256', key)
    .update(`${timestamp}:${hashApiKeyForCache(apiKey)}:${ip}`)
    .digest('base64url');
  return `${timestamp}.${sig}`;
}

export function maskSecretInUrl(url: string): string {
  if (!url) return url;
  return url
    .replace(/(\/torbox=)([^/?&\s]+)/gi, '$1***')
    .replace(/(\/realdebrid=)([^/?&\s]+)/gi, '$1***')
    .replace(/(\/c\/)([^/?&\s]+)/gi, '$1***')
    .replace(/(\/resolve\/torbox\/)([^/?&\s]+)/gi, '$1***')
    .replace(/([?&](?:apiKey|api_key|token|magnet)=)([^&\s]+)/gi, '$1***');
}

export function isInternalRequest(req: any): boolean {
  const adminToken = (process.env.ADMIN_TOKEN || '').trim();
  if (adminToken) {
    const headerToken =
      req.get?.('x-admin-token') ||
      (req.get?.('authorization') || '').replace(/^Bearer\s+/i, '').trim();
    if (headerToken && headerToken.length === adminToken.length) {
      try {
        if (crypto.timingSafeEqual(Buffer.from(headerToken), Buffer.from(adminToken))) {
          return true;
        }
      } catch {
        // ignore length mismatch
      }
    }
  }

  // Se veio por reverse proxy externo (X-Forwarded-For com IP público), bloqueia
  const xff = (req.get?.('x-forwarded-for') || '').split(',')[0].trim();
  const rawIp = xff || req.ip || req.socket?.remoteAddress || '';
  const ip = rawIp.replace(/^::ffff:/, '').trim();

  if (ip === '127.0.0.1' || ip === '::1' || ip === 'localhost') return true;
  if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip)) return true;
  return false;
}
