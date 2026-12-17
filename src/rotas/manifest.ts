// Manifest do Addon ProwJack
// Versao sincronizada automaticamente com package.json

import { version as versaoProjeto } from '../../package.json';

export const manifest = {
    id: 'org.prowjack.addon',

    version: versaoProjeto,
    
    // Informações básicas
    name: 'ProwJack',
    description: 'ProwJack — Addon brasileiro com suporte ao TorBox',
    
    // Imagens
    logo: `${process.env.BASE_URL || 'http://localhost:7000'}/videos/prowjack-logo.png`,
    background: 'https://raw.githubusercontent.com/Stremio/stremio-art/main/placeholder/background-1920x1080.jpg',
    contactEmail: '',
    
    // Recursos e tipos suportados (filmes, séries e animes com IDs IMDb/Kitsu/AniList/MAL/AniDB)
    resources: [
        {
            name: 'stream',
            types: ['movie', 'series', 'anime', 'other'],
            idPrefixes: ['tt', 'kitsu', 'mal', 'anilist', 'anidb', 'tmdb', 'tvdb', 'imdb'],
        },
    ],
    types: ['movie', 'series', 'anime', 'other'],
    
    // Catálogos vazios - foco em busca por ID
    catalogs: [],
    
    // Prefixos de ID suportados (compatível com Stremio, Nuvio, AIOStreams e catálogos de Anime)
    idPrefixes: ['tt', 'kitsu', 'mal', 'anilist', 'anidb', 'tmdb', 'tvdb', 'imdb'],
    
    // Comportamento do addon
    // IMPORTANTE: configurationRequired: false para funcionar no Stremio Web
    behaviorHints: {
        configurable: true,
        configurationRequired: false,
        adult: false,
        p2p: false,
        preferredAudioLanguage: 'por'   // Força áudio PT-BR no Stremio Web
    },
    
    // Configuração opcional (API Key do Torbox)
    config: [
        {
            key: 'apiKey',
            type: 'text',
            title: 'Chave de API do Torbox',
            required: true,           // Requerido para funcionalidade completa
            placeholder: 'Cole sua chave de API do Torbox aqui'
        }
    ]
};

// Log para debug - versão atual
console.log('[Manifest] ProwJack - configurationRequired: false (Web Fix)');