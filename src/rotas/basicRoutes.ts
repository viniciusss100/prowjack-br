import axios from 'axios';
import { CacheService } from '../debrid/CacheService.js';
import { Logger } from '../utils/logger.js';
import { getAxiosNetworkConfig, isProxyEnabled } from '../utils/proxyAgent.js';
import { CatalogWarmerService } from '../services/scraper/CatalogWarmerService.js';
import { RemuxDbService } from '../services/mediainfo/RemuxDbService.js';
import {
    createHmacAuthToken,
    encryptConfig,
    isInternalRequest,
} from '../utils/configCrypto.js';

function requireInternalOrAdmin(req: any, res: any, next: any) {
    if (!isInternalRequest(req)) {
        return res.status(403).json({
            success: false,
            error: 'Endpoint restrito à rede interna ou administrador',
        });
    }
    next();
}

const logger = new Logger('Routes');
const cacheService = new CacheService();

// Version: 2.1.0 - Suporte a autenticação Web para Stremio Web
export const setupBasicRoutes = (app: any, manifest: any) => {
    logger.info('BasicRoutes v2.1.0 configurado - Suporte Web Auth');
    
    // Health check
    app.get('/health', (req: any, res: any) => {
        logger.debug('Health check solicitado', { ip: req.ip });
        res.setHeader('Cache-Control', 'max-age=60, public');
        res.json({ 
            status: 'ok', 
            service: 'ProwJack Addon', 
            mode: 'torrentio-like-dev',
            version: manifest.version,
            features: {
                cache: true,
                lazyStreams: true,
                torbox: true,
                optimizations: true,
                webAuth: true,
                proxy: isProxyEnabled(),
                catalogWarmer: CatalogWarmerService.getInstance().getStatus().enabled,
                remuxdb: RemuxDbService.getInstance().isEnabled(),
                remuxdbContribute: RemuxDbService.getInstance().isContributeEnabled(),
            }
        });
    });

    // Criptografa configuração (API Key + qualidades) para gerar URL de manifest sem expor a chave em texto claro
    app.post('/api/config/encrypt', (req: any, res: any) => {
        res.setHeader('Cache-Control', 'no-store, private');
        const rawKey = typeof req.body?.apiKey === 'string' ? req.body.apiKey.trim() : '';
        const rawQuality = typeof req.body?.quality === 'string' ? req.body.quality.trim() : undefined;

        if (!rawKey || rawKey.length < 10 || rawKey.length > 256) {
            return res.status(400).json({
                success: false,
                error: 'API Key inválida',
            });
        }

        const sanitizedQuality = rawQuality && /^[0-9a-zA-Z,]+$/.test(rawQuality)
            ? rawQuality
            : undefined;

        const token = encryptConfig({
            apiKey: rawKey,
            quality: sanitizedQuality,
        });

        return res.json({
            success: true,
            token,
            manifestPath: `/c/${token}/manifest.json`,
        });
    });

    // Rota para limpar cache (restrita a rede interna / admin)
    app.delete('/cache', requireInternalOrAdmin, (req: any, res: any) => {
        logger.info('Cache limpo manualmente', { ip: req.ip });
        cacheService.clear();
        res.json({ 
            success: true, 
            message: 'Cache limpo'
        });
    });

    // Rota para status do cache (restrita a rede interna / admin)
    app.get('/cache/status', requireInternalOrAdmin, (req: any, res: any) => {
        logger.debug('Status cache solicitado', { ip: req.ip });
        res.json({
            status: 'CacheService em uso',
            ttl: '24 horas',
            feature: 'Cache distribuído por chave',
            size: 'Dinâmico'
        });
    });

    // Status e disparo manual do pré-aquecimento de catálogos (restrita a rede interna / admin)
    app.get('/warmer/status', requireInternalOrAdmin, (req: any, res: any) => {
        res.setHeader('Cache-Control', 'no-store');
        res.json(CatalogWarmerService.getInstance().getStatus());
    });

    app.post('/warmer/run', requireInternalOrAdmin, (req: any, res: any) => {
        const result = CatalogWarmerService.getInstance().triggerManualRun();
        if (!result.started) {
            return res.status(409).json({ success: false, message: result.reason });
        }
        return res.status(202).json({ success: true, message: 'Rodada do CatalogWarmer iniciada em segundo plano' });
    });

    app.post('/warmer/backfill-sources', requireInternalOrAdmin, (req: any, res: any) => {
        const forceAll = ['true', '1', 'yes', 'all'].includes(String(req.query.force || '').toLowerCase());
        const defaultLimit = forceAll ? 1500 : 200;
        const limit = Math.min(5000, Math.max(1, parseInt(String(req.query.limit || defaultLimit), 10) || defaultLimit));
        const delayMs = Math.min(10000, Math.max(500, parseInt(String(req.query.delayMs || '1200'), 10) || 1200));
        const warmer = CatalogWarmerService.getInstance();
        if (warmer.getStatus().sourcesBackfill.isRunning) {
            return res.status(409).json({ success: false, message: 'Backfill de fontes rápidas já está em execução' });
        }
        void warmer.backfillExistingTitlesWithFastSources(limit, delayMs, forceAll);
        return res.status(202).json({
            success: true,
            force: forceAll,
            limit,
            delayMs,
            message: `Backfill de fontes rápidas (${forceAll ? 'todos os títulos' : 'somente ausentes'}) disparado para até ${limit} itens do Postgres`,
        });
    });

    // Rota de autenticação para Stremio Web
    app.post('/api/auth', async (req: any, res: any) => {
        const authLogger = new Logger('AUTH');
        authLogger.info('═══════════════════════════════════════', {});
        authLogger.info(' SOLICITAÇÃO DE AUTENTICAÇÃO WEB', {
            requestId: req._ultraDebugId,
            ip: req.ip,
            hasBody: !!req.body,
            bodyKeys: req.body ? Object.keys(req.body) : [],
            contentType: req.get('content-type'),
            origin: req.get('origin'),
            userAgent: req.get('user-agent')?.substring(0, 100),
        });
        
        try {
            const { apiKey } = req.body;
            
            // Validação básica
            if (!apiKey || typeof apiKey !== 'string') {
                authLogger.warn(' AUTENTICAÇÃO REJEITADA - API Key inválida', {
                    requestId: req._ultraDebugId,
                    ip: req.ip,
                    apiKeyPresent: !!apiKey,
                    apiKeyType: typeof apiKey,
                    reason: !apiKey ? 'API Key ausente no body' : `Tipo inválido: ${typeof apiKey}`,
                });
                
                return res.status(400).json({
                    success: false,
                    error: 'API Key é obrigatória e deve ser uma string'
                });
            }

            authLogger.info(' API Key recebida para validação', {
                requestId: req._ultraDebugId,
                apiKeyLength: apiKey.length,
                apiKeyPreview: apiKey.substring(0, 4) + '...' + apiKey.substring(apiKey.length - 4),
            });
            
            // Valida API Key com Torbox
            authLogger.debug(' Enviando validação para api.torbox.app...', {
                requestId: req._ultraDebugId,
                endpoint: 'https://api.torbox.app/v1/api/user/me',
            });
            
            const tbAxiosResp = await axios.get('https://api.torbox.app/v1/api/user/me', {
                ...getAxiosNetworkConfig(),
                headers: { 'Authorization': `Bearer ${apiKey}` },
                timeout: 15000,
                validateStatus: () => true
            });
            const tbResponse = {
                status: tbAxiosResp.status,
                ok: tbAxiosResp.status >= 200 && tbAxiosResp.status < 300,
                statusText: tbAxiosResp.statusText,
                text: async () => typeof tbAxiosResp.data === 'string'
                    ? tbAxiosResp.data
                    : JSON.stringify(tbAxiosResp.data || '')
            };
            
            authLogger.info(' Resposta do Torbox recebida', {
                requestId: req._ultraDebugId,
                status: tbResponse.status,
                ok: tbResponse.ok,
                statusText: tbResponse.statusText,
            });

            if (!tbResponse.ok) {
                let torboxErrorBody = '';
                try {
                    torboxErrorBody = await tbResponse.text();
                    torboxErrorBody = torboxErrorBody.substring(0, 200);
                } catch {}

                authLogger.warn(' AUTENTICAÇÃO REJEITADA PELO TORBOX', {
                    requestId: req._ultraDebugId,
                    ip: req.ip,
                    torboxStatus: tbResponse.status,
                    torboxStatusText: tbResponse.statusText,
                    torboxErrorBody,
                    reason: tbResponse.status === 401 ? 'API Key inválida/expirada' :
                             tbResponse.status === 403 ? 'Acesso proibido (API Key bloqueada?)' :
                             tbResponse.status === 429 ? 'Rate limit excedido no Torbox' :
                             `Status HTTP ${tbResponse.status}`,
                });
                
                return res.status(401).json({
                    success: false,
                    error: 'API Key inválida ou expirada. Verifique no Torbox.'
                });
            }
            
            // Gera token assinado com HMAC-SHA256 sem incluir trechos da API Key em texto claro
            const token = createHmacAuthToken(apiKey, req.ip || 'unknown');
            
            authLogger.info(' AUTENTICAÇÃO WEB BEM-SUCEDIDA!', {
                requestId: req._ultraDebugId,
                ip: req.ip,
                tokenPreview: token.substring(0, 20) + '...',
                apiKeyPreview: apiKey.substring(0, 4) + '...' + apiKey.substring(apiKey.length - 4),
                tokenLength: token.length,
            });
            
            // Resposta de sucesso
            res.json({
                success: true,
                token: token,
                expiresIn: '24h',
                message: 'Autenticação Web configurada com sucesso!',
                instructions: 'Token salvo automaticamente para uso no Stremio Web'
            });
            
        } catch (error) {
            const errorMsg = error instanceof Error ? error.message : 'Erro desconhecido';
            
            authLogger.error(' ERRO FATAL na autenticação Web', {
                requestId: req._ultraDebugId,
                ip: req.ip,
                error: errorMsg,
                stack: error instanceof Error ? error.stack?.substring(0, 500) : undefined,
                cause: error instanceof Error ? (error as any).cause : undefined,
            });
            
            res.status(500).json({
                success: false,
                error: 'Erro interno no servidor',
                details: process.env.NODE_ENV === 'development' ? errorMsg : 'Contate o administrador'
            });
        }
    });

    // Rota raiz redireciona para configuração
    app.get('/', (req: any, res: any) => {
        logger.debug('Redirecionando raiz para /configure', { ip: req.ip });
        res.redirect('/configure');
    });

    // Rota de informações da API (restrita a rede interna / admin)
    app.get('/api/info', requireInternalOrAdmin, (req: any, res: any) => {
        logger.debug('Info API solicitada', { ip: req.ip });
        res.json({
            name: 'ProwJack API',
            version: '2.1.0',
            purpose: 'Autenticação Web para Stremio Web',
            endpoints: {
                auth: 'POST /api/auth',
                health: 'GET /health',
                cache: 'GET /cache/status, DELETE /cache'
            },
            remuxdb: RemuxDbService.getInstance().getStats(),
            note: 'Esta API suporta autenticação via token para Stremio Web'
        });
    });
};

// Log de inicialização
logger.info('BasicRoutes v2.1.0 exportado - Sistema Web Auth pronto');