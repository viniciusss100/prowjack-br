import 'dotenv/config';
import './utils/proxyAgent.js';

import express from 'express';
import cors from 'cors';
import path from 'path';
import { sequelize } from './database/models.js';
import { manifest } from './rotas/manifest.js';
import { configureTemplate } from './rotas/configureTemplate.js';
import { createStremioBuilder, getStremioRouter } from './rotas/streamHandlerBuilder.js';
import { setupBasicRoutes } from './rotas/basicRoutes.js';
import { setupResolveRoutes } from './rotas/resolveRoutes.js';
import { setupStaticRoutes } from './rotas/staticRoutes.js';
import { createServer } from './rotas/serverFunctions.js';
import { Logger } from './utils/logger.js';
import { clientInfoMiddleware } from './middlewares/clientInfo.js';
import { createRateLimiter, torrentioRateLimiter } from './middlewares/rateLimit.js';
import { metricsService } from './catalogo/MetricsService.js';
import { ultraDebugMiddleware, manifestDebugMiddleware, configureDebugMiddleware } from './middlewares/ultraDebug.js';
import { etagMiddleware } from './middlewares/etag.js';
import { CamCleanupService } from './services/scraper/CamCleanupService.js';
import { CatalogWarmerService } from './services/scraper/CatalogWarmerService.js';
import { TrackerScrapeService } from './services/scraper/TrackerScrapeService.js';
import { RemuxDbService } from './services/mediainfo/RemuxDbService.js';
import { resolveExternalAnimeId } from './catalogo/AnimeIdMapper.js';
import { setRuntimeBaseUrl } from './magnet/magnetHelper.js';
import { decryptApiKey, decryptConfig, isInternalRequest, maskSecretInUrl } from './utils/configCrypto.js';

const logger = new Logger('Main');
const app = express();

app.set('trust proxy', 1);

// CORS
app.use(cors({
    origin: '*',
    methods: ['GET', 'POST', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Accept'],
    exposedHeaders: ['Content-Length', 'X-Request-ID']
}));

// Headers básicos de segurança HTTP
app.use((req: any, res: any, next: any) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
});

app.use(express.json({ limit: '64kb' }));
app.use(ultraDebugMiddleware());
app.use(clientInfoMiddleware());
app.use(metricsService.httpMetricsMiddleware());
app.use(createRateLimiter());

// Interceptor Torrentio
function interceptorTorrentio(req: any, res: any, next: any) {
    if (req.path.includes('/realdebrid=')) {
        req._torrentioHandled = true;
    }
    next();
}

app.use(interceptorTorrentio);

app.get('/metrics', (req: any, res: any, next: any) => {
    if (!isInternalRequest(req)) {
        return res.status(403).json({ error: 'Acesso restrito' });
    }
    return next();
}, metricsService.metricsRoute());

const videosPath = path.join(__dirname, 'videos');
app.use('/videos', express.static(videosPath));
app.use('/static/videos', express.static(videosPath));

async function initializeDatabase() {
    try {
        let syncOptions: any = {};
        if (process.env.NODE_ENV === 'development') {
            syncOptions = { alter: true };
        }

        await sequelize.sync(syncOptions);
        await sequelize.authenticate();

        // Migrações idempotentes em bancos existentes sem depender de sync({ alter: true })
        if (sequelize.getDialect() === 'postgres') {
            await sequelize
                .query('ALTER TABLE torrents ADD COLUMN IF NOT EXISTS peers INTEGER DEFAULT 0;')
                .catch(() => {});
            await sequelize
                .query('ALTER TABLE imdb_title_cache ADD COLUMN IF NOT EXISTS "isAnime" BOOLEAN DEFAULT false;')
                .catch(() => {});
        }
    } catch (error) {
        let mensagemErro = 'Erro desconhecido';
        if (error instanceof Error) {
            mensagemErro = error.message;
        }

        logger.error('Falha no banco de dados', {
            error: mensagemErro
        });

        if (process.env.NODE_ENV === 'production') {
            logger.warn('Continuando sem banco de dados em produção');
        } else {
            throw error;
        }
    }
}

// Cache + CORS básicos
function cacheECorsBasicos(req: any, res: any, next: any) {
    if (!res.getHeader('Cache-Control')) {
        res.setHeader('Cache-Control', 'max-age=300, public, must-revalidate');
        res.setHeader('Pragma', 'no-cache');
    }
    if (!res.getHeader('Access-Control-Allow-Origin')) {
        res.setHeader('Access-Control-Allow-Origin', '*');
    }
    if (!res.getHeader('Access-Control-Allow-Methods')) {
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    }
    next();
}

app.use(cacheECorsBasicos);

app.use(etagMiddleware({
    excludePaths: ['/resolve'],
    defaultMaxAge: 300,
}));

// ─── Helpers de resposta para manifest e configure ───

function sendManifest(req: any, res: any, loggerName: string, extraLog: Record<string, any> = {}) {
    const ultraLogger = new Logger(loggerName);
    const apiKey = req.params.apiKey;
    const quality = req.params.quality;

    // Mostra só o começo e o fim da chave (por segurança nos logs)
    let apiKeyPreview = 'NONE';
    if (apiKey) {
        apiKeyPreview = apiKey.substring(0, 4) + '...' + apiKey.substring(apiKey.length - 4);
    }

    ultraLogger.info('MANIFEST solicitado', {
        requestId: req._ultraDebugId,
        apiKeyPreview: apiKeyPreview,
        apiKeyLength: apiKey?.length || 0,
        manifestId: manifest.id,
        quality: quality,
        manifestVersion: manifest.version,
        host: req.get('host'),
        origin: req.get('origin'),
        userAgent: req.get('user-agent')?.substring(0, 80),
        ...extraLog,
    });

    const protocol = (req.get('x-forwarded-proto') || req.protocol || 'http').split(',')[0].trim();
    const host = req.get('host');
    const resolvedBaseUrl = (process.env.BASE_URL || '').trim().replace(/\/+$/, '')
        || (host ? `${protocol}://${host}` : `http://localhost:${process.env.PORT || 7000}`);

    const hasUserSecret = Boolean(req.params.apiKey || req.params.token);
    res.setHeader('Cache-Control', hasUserSecret ? 'private, no-store' : 'max-age=300, public, must-revalidate');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Expose-Headers', 'Content-Length, X-Request-ID, ETag');
    res.json({
        ...manifest,
        logo: `${resolvedBaseUrl}/videos/prowjack-logo.png`,
    });
}

function sendConfigure(req: any, res: any, loggerName: string, extraLog: Record<string, any> = {}) {
    const ultraLogger = new Logger(loggerName);
    const apiKey = req.params.apiKey || '';

    ultraLogger.info('CONFIGURE solicitado', {
        requestId: req._ultraDebugId,
        apiKeyPresent: !!apiKey,
        apiKeyLength: apiKey?.length || 0,
        manifestVersion: manifest.version,
        manifestId: manifest.id,
        host: req.get('host'),
        protocol: req.protocol,
        origin: req.get('origin'),
        ...extraLog,
    });

    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.end(configureTemplate({ ...manifest, logo: '/videos/prowjack-logo.png' }, apiKey));
}

// ─── Rotas de manifest e configure (compatíveis com Stremio e Nuvio) ───

// Manifest padrão (usado pelo Stremio SDK)
function rotaManifestPadrao(req: any, res: any) {
    sendManifest(req, res, 'SDK-MANIFEST');
}
app.get('/manifest.json', manifestDebugMiddleware(), rotaManifestPadrao);

// Manifest cifrado (recomendado: não expõe a API Key na URL)
function rotaManifestCifrado(req: any, res: any) {
    const cfg = decryptConfig(req.params.token);
    if (!cfg) {
        return res.status(400).json({ error: 'Token de configuração inválido ou expirado' });
    }
    req.params.apiKey = cfg.apiKey;
    req.params.quality = cfg.quality;
    sendManifest(req, res, 'ENCRYPTED-MANIFEST');
}
app.get('/c/:token/manifest.json', torrentioRateLimiter, manifestDebugMiddleware(), rotaManifestCifrado);

// Manifest via Torbox (formato Torrentio legado, usado por Stremio e Nuvio)
function rotaManifestTorbox(req: any, res: any) {
    sendManifest(req, res, 'TORBOX-MANIFEST');
}
app.get('/torbox=:apiKey/qualidade=:quality/manifest.json', torrentioRateLimiter, manifestDebugMiddleware(), rotaManifestTorbox);
app.get('/torbox=:apiKey/manifest.json', torrentioRateLimiter, manifestDebugMiddleware(), rotaManifestTorbox);


// Compatibilidade: Manifest via RealDebrid
function rotaManifestRealDebrid(req: any, res: any) {
    sendManifest(req, res, 'RD-MANIFEST');
}
app.get('/realdebrid=:apiKey/manifest.json', torrentioRateLimiter, manifestDebugMiddleware(), rotaManifestRealDebrid);

// Configure padrão (Stremio SDK)
function rotaConfigurePadrao(req: any, res: any) {
    sendConfigure(req, res, 'SDK-CONFIGURE');
}
app.get('/configure', configureDebugMiddleware(), rotaConfigurePadrao);

// Configure cifrado (não preenche chave crua em URL pública)
function rotaConfigureCifrado(req: any, res: any) {
    sendConfigure(req, res, 'ENCRYPTED-CONFIGURE');
}
app.get('/c/:token/configure', configureDebugMiddleware(), rotaConfigureCifrado);

// Configure via Torbox (Nuvio gera automaticamente /configure a partir da URL base)
function rotaConfigureTorbox(req: any, res: any) {
    sendConfigure(req, res, 'NUVIO-CONFIGURE');
}
app.get('/torbox=:apiKey/qualidade=:quality/configure', configureDebugMiddleware(), rotaConfigureTorbox);
app.get('/torbox=:apiKey/configure', configureDebugMiddleware(), rotaConfigureTorbox);


// Compatibilidade: Configure via RealDebrid
function rotaConfigureRealDebrid(req: any, res: any) {
    sendConfigure(req, res, 'NUVIO-CONFIGURE-RD');
}
app.get('/realdebrid=:apiKey/configure', configureDebugMiddleware(), rotaConfigureRealDebrid);

// ─── Rota de stream (Torrentio) ───

// Transforma um stream em uma linha de texto resumida para o log
function resumirStream(s: any) {
    const text = s.description || s.title || '';
    const provider = text.match(/⚙️\s*([^\n]+)/)?.[1] || '?';
    const quality = s.behaviorHints?.streamQuality || '?';
    const name = text.split('\n')[0].substring(0, 50);
    return `${provider} ${quality} | ${name}`;
}

async function rotaStreamTorbox(req: any, res: any) {
    const ultraLogger = new Logger('STREAM-TORBOX');
    const { type, id } = req.params;
    const apiKey = decryptApiKey(req.params.apiKey) || '';
    const quality = req.params.quality;
    res.setHeader('Cache-Control', 'private, no-store');
    const decodedId = decodeURIComponent(id);
    const requestId = req._ultraDebugId || 'no-id';

    let resolvedDecodedId = decodedId;
    let resolvedAnimeExternal = false;
    if (!/^tt\d+/i.test(decodedId)) {
        const mapped = await resolveExternalAnimeId(decodedId).catch(() => null);
        if (mapped) {
            resolvedDecodedId = mapped.canonicalId;
            resolvedAnimeExternal = true;
        }
    }

    let tmdbInfo: any = null;
    const imdbMatch = resolvedDecodedId.match(/^(tt\d+)/);

    let imdbId: any = null;
    if (imdbMatch) {
        imdbId = imdbMatch[1];
    }

    if (imdbId) {
        try {
            const { StreamHandler } = await import('./stream/StreamHandler.js');
            const streamHandler = StreamHandler.getInstance();
            const seasonMatch = resolvedDecodedId.match(/^tt\d+:(\d+):(\d+)/);

            let season: number | undefined = undefined;
            if (seasonMatch) {
                season = parseInt(seasonMatch[1]);
            }

            const tmdb = await streamHandler.catalog.getTmdbSearchData(imdbId, season);
            tmdbInfo = {
                imdbId,
                searchTitle: tmdb.searchTitle,
                originalTitle: tmdb.imdbTitles?.originalTitle,
                portugueseTitle: tmdb.imdbTitles?.portugueseTitle,
                year: tmdb.imdbTitles?.year,
                mediaType: tmdb.imdbTitles?.mediaType,
                allTitles: tmdb.imdbTitles?.allTitles,
                seasonYear: tmdb.seasonYear,
            };
        } catch (error) {
            tmdbInfo = { error: 'Falha ao obter dados TMDB' };
        }
    }

    // Mostra só o começo e o fim da chave (por segurança nos logs)
    let apiKeyPreview = 'NONE';
    if (apiKey) {
        apiKeyPreview = apiKey.substring(0, 4) + '...' + apiKey.substring(apiKey.length - 4);
    }

    ultraLogger.info('═══════════════════════════════════════', {});
    ultraLogger.info(' STREAM SOLICITADO (Torbox route)', {
        requestId,
        type,
        quality: quality,
        id: decodedId,
        apiKeyPresent: !!apiKey,
        apiKeyLength: apiKey?.length || 0,
        apiKeyPreview: apiKeyPreview,
        host: req.get('host'),
        origin: req.get('origin'),
        userAgent: req.get('user-agent')?.substring(0, 100),
        clientInfo: (req as any)._clientInfo,
        tmdb: tmdbInfo,
    });

    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    res.setHeader('Access-Control-Expose-Headers', 'Content-Type, Content-Length');

    try {
        if (!apiKey || apiKey.length < 10) {
            let motivo = 'API Key muito curta (< 10 chars)';
            if (!apiKey) {
                motivo = 'API Key ausente';
            }

            ultraLogger.warn(' API Key inválida ou ausente para stream', {
                requestId,
                apiKeyLength: apiKey?.length || 0,
                reason: motivo,
            });
            return res.json({ streams: [] });
        }

        const { StreamHandler } = await import('./stream/StreamHandler.js');
        const streamHandler = StreamHandler.getInstance();

        const protocol = (req.get('x-forwarded-proto') || req.protocol || 'http').split(',')[0].trim();
        const host = req.get('host');
        if (host) {
            const dynamicBaseUrl = `${protocol}://${host}`;
            streamHandler.setStaticResponseBaseUrl(dynamicBaseUrl);
            setRuntimeBaseUrl(dynamicBaseUrl);
        }

        const isAnimeReq = String(type).toLowerCase() === 'anime' || resolvedAnimeExternal;
        const normalizedType: 'movie' | 'series' = isAnimeReq
            ? (resolvedDecodedId.includes(':') ? 'series' : 'movie')
            : (type === 'series' ? 'series' : 'movie');

        const streamRequest = {
            type: normalizedType,
            id: resolvedDecodedId,
            imdbId: imdbId || undefined,
            isAnime: isAnimeReq,
            apiKey: apiKey,
            config: {
                // quality aqui é importante pois vai ser usado no filtro de qualidade. Feature vinda do configure.
                quality: quality && quality.split(","),
                language: 'pt-BR',
                streamType: 'direct',
                maxResults: '25'
            }
        };

        const result = await streamHandler.handleStreamRequest(streamRequest);

        // Monta o resumo dos 8 primeiros streams para o log
        const primeirosStreams = result.streams?.slice(0, 8) || [];
        const resumo: string[] = [];
        for (let i = 0; i < primeirosStreams.length; i++) {
            resumo.push(resumirStream(primeirosStreams[i]));
        }

        ultraLogger.info(' STREAM RESULT retornado', {
            requestId,
            totalStreams: result.streams?.length || 0,
            resumo: resumo,
        });

        // Registra a métrica de qualidade de cada stream retornado
        for (let i = 0; i < result.streams.length; i++) {
            const stream: any = result.streams[i];
            let quality = 'unknown';

            const streamText = stream.description || stream.title || '';
            if (stream.behaviorHints?.streamQuality) {
                quality = stream.behaviorHints.streamQuality;
            } else if (streamText) {
                if (streamText.includes('1080p') || streamText.includes('1080')) {
                    quality = '1080p';
                } else if (streamText.includes('720p') || streamText.includes('720')) {
                    quality = '720p';
                } else if (streamText.includes('2160p') || streamText.includes('4K')) {
                    quality = '2160p';
                } else if (streamText.includes('HD')) {
                    quality = 'HD';
                }
            }

            metricsService.recordStreamReturned(type, quality);
        }

        return res.json(result);
    } catch (error) {
        let errorMsg = 'Erro desconhecido';
        let stackTrace: string | undefined = undefined;
        if (error instanceof Error) {
            errorMsg = error.message;
            stackTrace = error.stack?.substring(0, 500);
        }

        ultraLogger.error(' ERRO FATAL na rota Torrentio Stream', {
            requestId,
            error: errorMsg,
            stack: stackTrace,
            type,
            id: decodedId,
        });
        return res.json({ streams: [] });
    }
}

// Stream via rota cifrada (/c/:token/stream/:type/:id.json)
async function rotaStreamCifrado(req: any, res: any) {
    const cfg = decryptConfig(req.params.token);
    if (!cfg) {
        return res.status(400).json({ streams: [], error: 'Token de configuração inválido' });
    }
    req.params.apiKey = cfg.apiKey;
    req.params.quality = cfg.quality;
    return rotaStreamTorbox(req, res);
}

app.get('/c/:token/stream/:type/:id.json', torrentioRateLimiter, rotaStreamCifrado);
app.get('/torbox=:apiKey/qualidade=:quality/stream/:type/:id.json', torrentioRateLimiter, rotaStreamTorbox);
app.get('/torbox=:apiKey/stream/:type/:id.json', torrentioRateLimiter, rotaStreamTorbox);

// ─── Stremio SDK Router (para rotas não cobertas acima) ───

function pularSeJaTratadoPeloTorrentio(req: any, res: any, next: any) {
    if (req._torrentioHandled) {
        return next('route');
    }
    next();
}

app.use(pularSeJaTratadoPeloTorrentio);

function logarRotasDoSdk(req: any, res: any, next: any) {
    const sdkLogger = new Logger('SDK-Router');
    const sdkPaths = ['/manifest.json', '/stream/', '/configure'];

    // Verifica se o caminho da requisição bate com algum caminho do SDK
    let isSdkPath = false;
    for (let i = 0; i < sdkPaths.length; i++) {
        const p = sdkPaths[i];
        if (req.path === p || req.path.startsWith(p)) {
            isSdkPath = true;
            break;
        }
    }

    if (isSdkPath) {
        sdkLogger.info(' Rota caiu no Stremio SDK Router', {
            requestId: req._ultraDebugId,
            method: req.method,
            path: req.path,
            originalUrl: maskSecretInUrl(req.originalUrl?.substring(0, 200) || ''),
            query: req.query,
            params: req.params,
        });
    }
    next();
}

app.use(logarRotasDoSdk);

async function startServer() {
    try {
        const startupLogger = new Logger('Startup');
        startupLogger.info(`ProwJack Addon starting on port ${process.env.PORT || 7000}`);

        await initializeDatabase();

        setupBasicRoutes(app, manifest);
        setupResolveRoutes(app);
        setupStaticRoutes(app);

        const builder = createStremioBuilder(manifest);
        const stremioRouter = getStremioRouter(builder);

        app.use(stremioRouter);

        let port = 7000;
        if (process.env.PORT) {
            port = parseInt(process.env.PORT);
        }
        createServer(app, port);

        CamCleanupService.getInstance().start();
        CatalogWarmerService.getInstance().start();

        // Backfill leve em background para preencher seeds/peers (UDP), tamanhos exatos (RemuxDB via Gluetun)
        // e povoar títulos já existentes no Postgres com novas fontes rápidas (StremThru/Bitmagnet/BeTor)
        setTimeout(() => {
            void TrackerScrapeService.getInstance().backfillDatabaseMissingStats(500);
        }, 5000);
        setTimeout(() => {
            void RemuxDbService.getInstance().backfillDatabaseMissingSizes(200);
        }, 12000);
        setTimeout(() => {
            void CatalogWarmerService.getInstance().backfillExistingTitlesWithFastSources(150, 1500);
        }, 20000);
    } catch (error) {
        let mensagemErro = 'Erro desconhecido';
        if (error instanceof Error) {
            mensagemErro = error.message;
        }

        logger.error('Falha na inicializacao do servidor', {
            error: mensagemErro
        });
        process.exit(1);
    }
}

startServer();