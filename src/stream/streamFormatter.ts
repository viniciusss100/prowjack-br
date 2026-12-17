import { Stream, StreamRequest } from '../types/index.js';
import { analisarMagnet, gerarUrlResolve } from '../magnet/magnetHelper.js';
import { QualityDetector } from '../lib/qualityDetector.js';
import { Logger } from '../utils/logger.js';

const VIDEO_EXT_REGEX = /\.(mkv|mp4|avi|mov|wmv|flv|webm|m4v|mpg|mpeg|m2ts|ts)$/i;
const RELEASE_GROUP_SUFFIX_REGEX = /(-[A-Za-z0-9]{2,20})$/;

export class StreamFormatter {
  private readonly logger: Logger;
  private readonly qualityDetector: QualityDetector;

  private static instance: StreamFormatter;

  public static getInstance(): StreamFormatter {
    if (!StreamFormatter.instance) {
      StreamFormatter.instance = new StreamFormatter();
    }
    return StreamFormatter.instance;
  }

  constructor() {
    this.logger = new Logger('StreamFormatter');
    this.qualityDetector = QualityDetector.getInstance();
  }

  //  API PÚBLICA

  async createMultipleQualityStreams(
    torrent: any,
    request: StreamRequest,
    directLink: string | null,
    type: 'movie' | 'series',
    season?: number,
    episode?: number,
    isAvailableOnRD: boolean = false,
    fileIdx?: number,
    titles?: string[],
    imdbId?: string,
    tmdbYear?: number
  ): Promise<Stream[]> {
    const imdbIdFinal = imdbId ?? request.imdbId ?? this.extrairImdbIdDoRequest(request);
    return this.criarStreamsMultiplasQualidades(
      torrent, request, directLink, type,
      season, episode, isAvailableOnRD, fileIdx, titles, imdbIdFinal, tmdbYear
    );
  }

  sortStreamsByQuality(streams: Stream[]): Stream[] {
    return this.ordenarStreamsPorQualidade(streams);
  }

  /**
   * Formata o segmento de swarm (`👤 seeds` ou `👤 seeds/peers`) mantendo compatibilidade
   * com a regex `/[👥👤]\s*(\d+)/u` do AIOStreams (sempre captura seeds no primeiro número).
   */
  private formatarSwarmSegment(seeds?: number, peers?: number): string | null {
    const s = typeof seeds === 'number' && Number.isFinite(seeds) && seeds > 0 ? Math.round(seeds) : 0;
    const p = typeof peers === 'number' && Number.isFinite(peers) && peers > 0 ? Math.round(peers) : 0;
    if (s > 0 && p > 0) return `👤 ${s}/${p}`;
    if (s > 0) return `👤 ${s}`;
    if (p > 0) return `👤 0/${p}`;
    return null;
  }

  /**
   * Aplica metadados enriquecidos (sizeBytes, seeds e/ou peers vindos do UDP tracker scrape
   * ou TorBox checkcached / torrentinfo) num stream já formatado, atualizando behaviorHints
   * e a linha de stats em description/title.
   */
  public applyMetadataToStream(
    stream: Stream,
    meta: { sizeBytes?: number; seeds?: number; peers?: number }
  ): Stream {
    const currentSize =
      typeof stream.behaviorHints?.videoSize === 'number' && stream.behaviorHints.videoSize > 0
        ? stream.behaviorHints.videoSize
        : undefined;
    const currentSeeds =
      typeof stream.behaviorHints?.seeders === 'number' && stream.behaviorHints.seeders > 0
        ? stream.behaviorHints.seeders
        : undefined;
    const currentPeers =
      typeof stream.behaviorHints?.peers === 'number' && stream.behaviorHints.peers > 0
        ? stream.behaviorHints.peers
        : undefined;

    const finalSize = currentSize ?? (meta.sizeBytes && meta.sizeBytes > 0 ? Math.round(meta.sizeBytes) : undefined);
    const finalSeeds = currentSeeds ?? (meta.seeds && meta.seeds > 0 ? Math.round(meta.seeds) : undefined);
    const finalPeers = currentPeers ?? (meta.peers && meta.peers > 0 ? Math.round(meta.peers) : undefined);

    if (finalSize === currentSize && finalSeeds === currentSeeds && finalPeers === currentPeers) {
      return stream;
    }

    const baseText = stream.description || stream.title || '';
    const lines = baseText.split('\n');
    const firstLine = lines[0] || '';
    const lastLine = lines.length >= 2 ? lines[lines.length - 1] : '';
    const hasFlagsLine = /[\u{1F1E6}-\u{1F1FF}]{2}/u.test(lastLine);
    const provider =
      stream.behaviorHints?.indexer ||
      baseText.match(/⚙️\s*([^\n]+)/)?.[1]?.trim() ||
      '';

    const statsParts: string[] = [];
    const swarmSegment = this.formatarSwarmSegment(finalSeeds, finalPeers);
    if (swarmSegment) statsParts.push(swarmSegment);
    if (finalSize && finalSize > 0) statsParts.push(`💾 ${this.bytesParaHumano(finalSize)}`);
    if (provider) statsParts.push(`⚙️ ${provider}`);

    const newLines = [firstLine];
    if (statsParts.length > 0) newLines.push(statsParts.join(' '));
    if (hasFlagsLine) newLines.push(lastLine);
    const updatedText = newLines.join('\n');

    const updatedHints: any = { ...(stream.behaviorHints || {}) };
    if (finalSize && finalSize > 0) updatedHints.videoSize = finalSize;
    if (finalSeeds && finalSeeds > 0) {
      updatedHints.seeders = finalSeeds;
    } else if (finalPeers && finalPeers > 0 && updatedHints.seeders === undefined) {
      updatedHints.seeders = 0;
    }
    if (finalPeers && finalPeers > 0) updatedHints.peers = finalPeers;

    return {
      ...stream,
      description: updatedText,
      title: updatedText,
      behaviorHints: updatedHints,
    };
  }

  //  HELPERS DE EXTRAÇÃO

  private extrairImdbIdDoRequest(request: StreamRequest): string | undefined {
    if (request.imdbId) return request.imdbId;
    const match = request.id?.match(/^(tt\d+)/);
    return match ? match[1] : undefined;
  }

  //  NORMALIZAÇÃO DE QUALIDADE (compatível com AIOStreams RESOLUTIONS)

  private normalizarQualidade(qualidade: string): string {
    const q = (qualidade || '').trim();
    const lower = q.toLowerCase();
    if (!q || lower === 'desconhecido' || lower === 'unknown') return 'HD';
    if (lower === '4k' || lower === 'uhd' || lower === '2160p' || lower === '2160') return '2160p';
    if (lower === '2k' || lower === '1440p' || lower === '1440') return '1440p';
    if (lower === 'fhd' || lower === 'full hd' || lower === 'fullhd' || lower === '1080p' || lower === '1080') return '1080p';
    if (lower === '720p' || lower === '720') return '720p';
    if (lower === 'sd' || lower === '480p' || lower === '480') return '480p';
    if (lower === '360p' || lower === '360') return '360p';
    return q;
  }

  //  FORMATAÇÃO DE IDIOMA

  private formatarIdioma(idioma: string): string {
    if (!idioma || typeof idioma !== 'string') return 'PT-BR';

    const normalizado = idioma
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .trim();

    const invalidos = ['desconhecido', 'unknown', 'undefined', 'null', 'n/a', 'na', ''];
    if (invalidos.includes(normalizado)) return 'PT-BR';

    const mapa: Record<string, string> = {
      'pt-br': 'PT-BR',
      'pt': 'PT-BR',
      'portugues': 'PT-BR',
      'portuguese': 'PT-BR',
      'brazilian': 'PT-BR',
      'dublado': 'PT-BR',
      'dublada': 'PT-BR',
      'nacional': 'PT-BR',

      'en': 'EN',
      'english': 'EN',
      'eng': 'EN',
      'legendado': 'Leg',
      'legendada': 'Leg',
      'leg': 'Leg',
      'subtitled': 'Leg',

      'dual': 'Dual',
      'dual audio': 'Dual',
      'dualaudio': 'Dual',
      'pt-br,en': 'Dual',
      'en,pt-br': 'Dual',

      'multi': 'Multi',
      'multilanguage': 'Multi',

      'es': 'ES',
      'esp': 'ES',
      'espanhol': 'ES',
      'espanol': 'ES',
      'spanish': 'ES',

      'fr': 'FR',
      'frances': 'FR',
      'french': 'FR',
    };

    if (mapa[normalizado]) return mapa[normalizado];

    for (const [chave, valor] of Object.entries(mapa)) {
      const escaped = chave.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&');
      const regex = new RegExp(`(^|\\s)${escaped}(\\s|$)`);
      if (regex.test(normalizado)) return valor;
    }

    return 'PT-BR';
  }

  /**
   * Converte o idioma normalizado em bandeiras reconhecidas nativamente pelo
   * AIOStreams (`convertFlagToLanguage`), sem usar o emoji 🌐 (que o AIOStreams
   * interpreta como prefixo de indexer).
   */
  private formatarBandeirasIdioma(idiomaNormalizado: string): string {
    switch (idiomaNormalizado) {
      case 'Dual':
        return '🇧🇷 / 🇬🇧';
      case 'Multi':
        return '🇧🇷 Multi';
      case 'EN':
        return '🇬🇧';
      case 'Leg':
        return '🇯🇵 / 🇧🇷 Leg';
      case 'ES':
        return '🇪🇸';
      case 'FR':
        return '🇫🇷';
      case 'PT-BR':
      default:
        return '🇧🇷';
    }
  }

  //  FORMATAÇÃO E CONVERSÃO DE TAMANHO (suporta vírgula decimal PT-BR e BIGINT)

  private tamanhoParaBytes(
    size: string | number | undefined | null,
    sizeInBytesFallback?: number
  ): number | undefined {
    if (size !== undefined && size !== null && size !== '') {
      if (typeof size === 'number') {
        if (Number.isFinite(size) && size > 0) return Math.round(size);
      } else if (typeof size === 'string') {
        const limpo = size.trim();
        if (!/^(n\/a|na|desconhecido|unknown|tamanho)/i.test(limpo)) {
          const match = limpo.match(/(\d+(?:[.,]\d+)?)\s*(TB|TiB|GB|GiB|G|MB|MiB|M|KB|KiB|K|B)\b/i);
          if (match) {
            const valor = parseFloat(match[1].replace(',', '.'));
            const unidade = match[2].toUpperCase();
            if (Number.isFinite(valor) && valor > 0) {
              if (unidade === 'TB' || unidade === 'TIB') return Math.round(valor * 1024 ** 4);
              if (unidade === 'GB' || unidade === 'GIB' || unidade === 'G') return Math.round(valor * 1024 ** 3);
              if (unidade === 'MB' || unidade === 'MIB' || unidade === 'M') return Math.round(valor * 1024 ** 2);
              if (unidade === 'KB' || unidade === 'KIB' || unidade === 'K') return Math.round(valor * 1024);
              return Math.round(valor);
            }
          }
          const num = Number(limpo);
          if (Number.isFinite(num) && num > 0) return Math.round(num);
        }
      }
    }

    // Só usa sizeInBytes se for positivo e o campo size não estiver explicitamente vazio/N/A
    if (
      typeof sizeInBytesFallback === 'number' &&
      Number.isFinite(sizeInBytesFallback) &&
      sizeInBytesFallback > 0 &&
      typeof size === 'string' &&
      !/^(n\/a|na|tamanho)/i.test(size.trim())
    ) {
      return Math.round(sizeInBytesFallback);
    }

    return undefined;
  }

  private formatarTamanho(
    size: string | number | undefined | null,
    sizeBytes?: number
  ): string | null {
    if (typeof sizeBytes === 'number' && Number.isFinite(sizeBytes) && sizeBytes > 0) {
      return this.bytesParaHumano(sizeBytes);
    }

    if (size === undefined || size === null || size === '') return null;

    if (typeof size === 'string') {
      const limpo = size.trim();
      const match = limpo.match(/(\d+(?:[.,]\d+)?)\s*(TB|GB|MB|KB)\b/i);
      if (match) {
        const valor = parseFloat(match[1].replace(',', '.'));
        if (Number.isFinite(valor) && valor > 0) {
          return `${valor.toFixed(2)} ${match[2].toUpperCase()}`;
        }
      }
      const num = Number(limpo);
      if (!Number.isFinite(num) || num <= 0) return null;
      return this.bytesParaHumano(num);
    }

    if (typeof size === 'number' && size > 0) {
      return this.bytesParaHumano(size);
    }

    return null;
  }

  private bytesParaHumano(bytes: number): string {
    if (bytes >= 1024 ** 4) return `${(bytes / 1024 ** 4).toFixed(2)} TB`;
    if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
    if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(2)} MB`;
    if (bytes >= 1024) return `${(bytes / 1024).toFixed(2)} KB`;
    return `${bytes} B`;
  }

  //  LIMPEZA DE SPAM DE TRACKERS BR E NORMALIZAÇÃO DO RELEASE PARA AIOSTREAMS

  private limparSpamDeTrackers(titulo: string): string {
    let limpo = (titulo || 'Video').trim();

    // Remove prefixos longos de spam no início do nome (ex.: "COMOEUBAIXO.COM..BLURAY.MKV.-DUBLADO-..", "SITEDETORRENTS.COM.MKV.")
    const genericPrefixMatch = limpo.match(
      /^(?:https?:\/\/)?(?:www\.)?[a-z0-9-]{4,}\.(?:com(?:\.br)?|net(?:\.br)?|org(?:\.br)?|tv|to|cc|info|xyz|site|online|club|top|live|br)(?:[\s._-]+(?:episodio[\s._-]*\d+(?:[\s._-]*e[\s._-]*\d+)?|bluray|web-?dl|mkv|mp4|avi|1080p|720p|2160p|4k|5\.1|2\.0|dublado|dual[\s._-]*audio|nacional|legendado))*[\s._-]+(.+)$/i
    );
    if (genericPrefixMatch) {
      const restante = genericPrefixMatch[1].trim();
      // Só remove se restar um título real (evita mutilar filmes cujo título é um domínio, ex.: "Fear.com 2002")
      if (
        restante.length >= 3 &&
        !/^(?:\(?(?:19|20)\d{2}\)?|2160p|1440p|1080p|720p|480p|4k|uhd|web-?dl|bluray|bdrip|dvdrip|hdcam|cam|ts)\b/i.test(restante)
      ) {
        limpo = restante;
      }
    }

    // Remove domínios soltos de trackers BR no meio/fim (preservando grupos limpos tipo -BLUDV)
    limpo = limpo.replace(
      /(?:^|[\s._(-]+)(?:https?:\/\/)?(?:www\.)?(?:comoeubaixo|baixarapido|bludv|bludvfilmes|torrentdosfilmes|sitedetorrents|comandotorrents|comando\d*|lapumia|starckfilmes|redetorrent|redestorrents|semtorrent|hdrtorrents|filmesviatorrent|ondebaixa|ytsbr|vizer|megaflix)[a-z0-9-]*\.[a-z]{2,6}(?:\.br)?(?=[\s._)-]|$)/gi,
      ' '
    );

    // Normaliza separadores ruidosos (ex.: ".." → ".", "-.-" → " ", múltiplos espaços)
    limpo = limpo
      .replace(/\.{2,}/g, '.')
      .replace(/[\s._]*-[\s._]*-[\s._]*/g, ' ')
      .replace(/^[\s._-]+|[\s._-]+$/g, '')
      .replace(/\s+/g, ' ')
      .trim();

    return limpo || (titulo || 'Video').trim();
  }

  private inserirAntesDeTagsTecnicas(nome: string, token: string): string {
    const separador = /\./.test(nome) && !/\s/.test(nome) ? '.' : ' ';
    const tokenFmt = separador === '.' ? token.replace(/\s+/g, '.') : token;

    const techAnchor = nome.match(
      /(?:^|[\s._(\[])((?:S\d{1,2}(?:E\d{1,3})?|\d{1,2}[ªº°]?\s*temporada|2160p|1440p|1080p|720p|576p|480p|4k|uhd|fhd|hd|web[ ._-]?dl|webrip|bluray|bdrip|brrip|hdrip|remux|dvdrip|hdtv|cam|ts|dual[\s._-]*audio|dublad[oa]|nacional|x264|x265|h\.?264|h\.?265|hevc|av1|ddp?|ac3|aac|atmos|hdr|dv|imax))/i
    );

    if (techAnchor && techAnchor.index !== undefined && techAnchor.index > 0) {
      const idx = techAnchor.index;
      const before = nome.slice(0, idx).replace(/[\s._-]+$/, '');
      const after = nome.slice(idx).replace(/^[\s._]+/, '');
      if (before.length > 0) {
        return `${before}${separador}${tokenFmt}${separador}${after}`;
      }
    }

    return this.inserirTokenAntesDoGrupo(nome, token);
  }

  private inserirTokenAntesDoGrupo(nome: string, token: string): string {
    let base = nome.trim();
    let ext = '';
    const extMatch = base.match(VIDEO_EXT_REGEX);
    if (extMatch) {
      ext = extMatch[0];
      base = base.slice(0, -ext.length);
    }

    let grupo = '';
    const grupoMatch = base.match(RELEASE_GROUP_SUFFIX_REGEX);
    if (grupoMatch) {
      grupo = grupoMatch[1];
      base = base.slice(0, -grupo.length).trimEnd();
    }

    const separador = /\./.test(base) && !/\s/.test(base) ? '.' : ' ';
    const tokenNormalizado = separador === '.' ? token.replace(/\s+/g, '.') : token;
    return `${base}${separador}${tokenNormalizado}${grupo}${ext}`;
  }

  private prepararNomeRelease(
    tituloFonte: string,
    qualidade: string,
    idiomaNormalizado: string,
    meta?: {
      tipo?: 'movie' | 'series';
      anoOficial?: number;
      temporada?: number;
      episodio?: number;
    }
  ): string {
    let nome = this.limparSpamDeTrackers(tituloFonte);

    // Remove acento de "Dual Áudio" para que a regex ASCII do AIOStreams (dual[ .-_]?audio) dê match
    nome = nome.replace(/\bdual[\s._-]*[áa]udio\b/gi, 'Dual Audio');

    // Para séries escritas em PT ("1ª Temporada", "2ª Temporada Completa") sem Sxx,
    // adiciona Sxx (ou SxxExx) para que o parser/filtro de temporada do AIOStreams reconheça corretamente
    if (meta?.tipo === 'series' && meta.temporada && meta.temporada > 0) {
      const jaTemSxx = /\bS\d{1,2}(?:E\d{1,3})?\b/i.test(nome);
      if (!jaTemSxx) {
        const sPad = String(meta.temporada).padStart(2, '0');
        const seTag = `S${sPad}`;
        nome = this.inserirAntesDeTagsTecnicas(nome, seTag);
      }
    }

    // Garante compatibilidade com o filtro de ano (yearMatching) do AIOStreams:
    // - Se o filename não traz ano (comum em torrents BR), insere o ano oficial do TMDB/IMDb.
    // - Em séries (temporada >= 2), se o filename traz o ano da temporada (ex.: 2026) distante do ano de estreia (ex.: 2022),
    //   normaliza para o ano de estreia oficial quando useInitialAirDate está ativo no AIOStreams.
    if (meta?.anoOficial && meta.anoOficial >= 1900 && meta.anoOficial <= 2099) {
      const yearsInName = Array.from(nome.matchAll(/(?:^|[\s._(\[-])((?:19|20)\d{2})(?=[\s._)\]-]|$)/g));
      if (yearsInName.length === 0) {
        nome = this.inserirAntesDeTagsTecnicas(nome, String(meta.anoOficial));
      } else if (meta.tipo === 'series' && meta.temporada && meta.temporada > 1) {
        const firstYear = parseInt(yearsInName[0][1], 10);
        if (Math.abs(firstYear - meta.anoOficial) > 1 && firstYear > meta.anoOficial) {
          nome = nome.replace(
            new RegExp(`(^|[\\s._(\\[-])(${firstYear})(?=[\\s._)\\]-]|$)`),
            `$1${meta.anoOficial}`
          );
        }
      }
    }

    // Se o idioma detectado é Dual, garante token "Dual Audio" reconhecido pelo AIOStreams
    if (idiomaNormalizado === 'Dual') {
      if (!/\bdual[\s._-]*(audio|lang(uage)?|flac|ac3|aac2?)\b/i.test(nome)) {
        if (/\bdual\b/i.test(nome)) {
          nome = nome.replace(/\bdual\b/i, 'Dual Audio');
        } else {
          nome = this.inserirTokenAntesDoGrupo(nome, 'Dual Audio');
        }
      }
    } else if (idiomaNormalizado === 'Multi' && !/\bmulti\b/i.test(nome)) {
      nome = this.inserirTokenAntesDoGrupo(nome, 'Multi');
    }

    // Garante resolução explícita no filename quando o release não traz uma
    const resolucaoExplicita = /^(2160p|1440p|1080p|720p|576p|480p|360p)$/i.test(qualidade);
    if (resolucaoExplicita) {
      const jaTemResolucao =
        qualidade === '2160p'
          ? /\b(2160p?|4k|uhd)\b/i.test(nome)
          : new RegExp(`\\b${qualidade}\\b`, 'i').test(nome);
      if (!jaTemResolucao) {
        nome = this.inserirTokenAntesDoGrupo(nome, qualidade);
      }
    }

    return nome;
  }

  //  MONTAGEM DA DESCRIÇÃO (padrão compatível com AIOStreams StreamParser)

  private formatTitleCorreto(
    releaseDisplay: string,
    seeds: number,
    peers: number,
    sizeFormatado: string | null,
    idiomaNormalizado: string,
    provider: string
  ): string {
    const linhas: string[] = [releaseDisplay.trim()];

    const linhaInfos: string[] = [];
    const swarmSegment = this.formatarSwarmSegment(seeds, peers);
    if (swarmSegment) linhaInfos.push(swarmSegment);
    if (sizeFormatado) linhaInfos.push(`💾 ${sizeFormatado}`);
    if (provider) linhaInfos.push(`⚙️ ${provider}`);

    if (linhaInfos.length > 0) {
      linhas.push(linhaInfos.join(' '));
    }

    linhas.push(this.formatarBandeirasIdioma(idiomaNormalizado));

    return linhas.join('\n');
  }

  private sanitizarNomeArquivo(nomeArquivo: string, garantirExtensao = false): string {
    const limpo = nomeArquivo
      .replace(/[<>:"/\\|?*]/g, '_')
      .trim()
      .substring(0, garantirExtensao ? 250 : 255);

    if (garantirExtensao && !VIDEO_EXT_REGEX.test(limpo)) {
      return `${limpo}.mkv`;
    }
    return limpo;
  }

  private montarBehaviorHints(
    tipo: 'movie' | 'series' | undefined,
    qualidade: string,
    releaseFilename: string,
    meta: {
      videoSize?: number;
      seeders?: number;
      peers?: number;
      indexer?: string;
    },
    extras?: any
  ): any {
    const hints: any = {
      notWebReady: false,
      bingeGroup: `prowjack-${tipo || 'movie'}-${qualidade}`,
      filename: this.sanitizarNomeArquivo(releaseFilename, true),
      streamQuality: qualidade,
      preferredAudioLanguage: 'por',
      service: 'torbox',
      cached: false,
      ...extras,
    };

    if (meta.videoSize && meta.videoSize > 0) {
      hints.videoSize = meta.videoSize;
    }
    if (meta.seeders !== undefined && meta.seeders > 0) {
      hints.seeders = Math.round(meta.seeders);
    } else if (meta.peers !== undefined && meta.peers > 0) {
      hints.seeders = 0;
    }
    if (meta.peers !== undefined && meta.peers > 0) {
      hints.peers = Math.round(meta.peers);
    }
    if (meta.indexer && meta.indexer.trim().length > 0) {
      hints.indexer = meta.indexer.trim();
    }

    return hints;
  }

  //  CRIAÇÃO DE STREAMS

  private async criarStreamsMultiplasQualidades(
    torrent: any,
    request: StreamRequest,
    linkDireto: string | null,
    tipo: 'movie' | 'series',
    temporada?: number,
    episodio?: number,
    disponivelNoRD: boolean = false,
    fileIdx?: number,
    titles?: string[],
    imdbId?: string,
    tmdbYear?: number
  ): Promise<Stream[]> {
    // R9: parseia o magnet uma única vez — serve pra extrair dn= e infoHash sem repetir chamada.
    const dadosMagnet = torrent.magnet
      ? await analisarMagnet(torrent.magnet).catch(() => null)
      : null;

    // Prioridade do título fonte: canonicalName do scraper (Catalog) > dn= do magnet (DB) > title do banco.
    // Não concatenamos htmlTitle aqui porque títulos de posts BR costumam listar múltiplas resoluções
    // (ex: "720p | 1080p | 2160p 4K"), o que confunde o parser de filename do AIOStreams.
    const tituloFonte = (torrent.canonicalName || dadosMagnet?.nome || torrent.title || 'Video').trim();

    const qualidades = this.determinarQualidades(torrent, tituloFonte);
    const fileIdxParaStream = fileIdx ?? 0;

    // Metadados comuns extraídos uma única vez.
    const seeds = Number(torrent.seeders) > 0 ? Math.round(Number(torrent.seeders)) : 0;
    const rawPeers = torrent.peers ?? torrent.leechers;
    const peers = Number(rawPeers) > 0 ? Math.round(Number(rawPeers)) : 0;
    const tamanho: string | number | undefined = torrent.size;
    const tamanhoBytes = this.tamanhoParaBytes(tamanho, torrent.sizeInBytes);
    const idiomaBruto = torrent.language || 'PT-BR';
    const anoOficial = tmdbYear || (typeof torrent.year === 'number' ? torrent.year : undefined);

    const streams: Stream[] = [];
    for (const qualidade of qualidades) {
      const stream = (disponivelNoRD && linkDireto)
        ? await this.criarStreamDireto({
          tituloFonte,
          linkDireto,
          qualidade,
          tipo,
          temporada,
          episodio,
          fileIdx: fileIdxParaStream,
          seeds,
          peers,
          tamanho,
          tamanhoBytes,
          idiomaBruto,
          provider: torrent.provider || 'Torbox',
          anoOficial,
        })
        : await this.criarStreamLazy({
          tituloFonte,
          magnet: torrent.magnet,
          apiKey: request.apiKey!,
          provider: torrent.provider || 'Torrent',
          qualidade,
          tipo,
          temporada,
          episodio,
          fileIdx: fileIdxParaStream,
          titles,
          imdbId,
          seeds,
          peers,
          tamanho,
          tamanhoBytes,
          idiomaBruto,
          requestId: request.id,
          dadosMagnet,
          anoOficial,
        });
      streams.push(stream);
    }

    return streams;
  }

  private determinarQualidades(torrent: any, tituloFonte: string): string[] {
    if (torrent.quality && torrent.quality !== 'HD' && torrent.quality !== 'Desconhecido') {
      return [this.normalizarQualidade(torrent.quality)];
    }
    const todas = this.qualityDetector.extractAllQualities(tituloFonte);
    return todas.length > 0 ? todas.map(q => this.normalizarQualidade(q)) : ['HD'];
  }

  // ── Criação do stream (caminho lazy) ────────────────────────────

  private async criarStreamLazy(params: {
    tituloFonte: string;
    magnet: string;
    apiKey: string;
    provider: string;
    qualidade: string;
    tipo?: 'movie' | 'series';
    temporada?: number;
    episodio?: number;
    fileIdx: number;
    titles?: string[];
    imdbId?: string;
    seeds: number;
    peers: number;
    tamanho?: string | number;
    tamanhoBytes?: number;
    idiomaBruto: string;
    requestId: string;
    dadosMagnet?: { nome: string | null; infoHash: string } | null;
    anoOficial?: number;
  }): Promise<Stream> {
    const {
      tituloFonte, magnet, apiKey, provider, qualidade,
      tipo, temporada, episodio, fileIdx, titles, imdbId,
      seeds, peers, tamanho, tamanhoBytes, idiomaBruto, requestId, dadosMagnet, anoOficial,
    } = params;

    const dados = dadosMagnet ?? await analisarMagnet(magnet).catch(() => null);
    const magnetHash = dados?.infoHash;

    const qualidadeReal = this.normalizarQualidade(
      this.determinarQualidadeReal(qualidade, dados?.nome)
    );
    const idiomaNormalizado = this.formatarIdioma(idiomaBruto);
    const releaseName = this.prepararNomeRelease(tituloFonte, qualidadeReal, idiomaNormalizado, {
      tipo,
      anoOficial,
      temporada,
      episodio,
    });
    const sizeFormatado = this.formatarTamanho(tamanho, tamanhoBytes);

    const tituloFinal = this.formatTitleCorreto(
      releaseName, seeds, peers, sizeFormatado, idiomaNormalizado, provider
    );

    let resolveUrl = '';
    try {
      const filename = this.sanitizarNomeArquivo(releaseName, true);
      resolveUrl = await gerarUrlResolve(
        magnet, apiKey, filename, fileIdx,
        tipo, temporada, episodio, qualidadeReal,
        magnetHash, titles, imdbId
      );
    } catch (error) {
      this.logger.error('ERRO_GERAR_URL_LAZY', {
        requestId,
        error: error instanceof Error ? error.message : 'Erro desconhecido',
      });
    }

    const stream: Stream = {
      name: `ProwJack\n${qualidadeReal}`,
      description: tituloFinal,
      title: tituloFinal,
      fileIdx,
    };

    if (resolveUrl) stream.url = resolveUrl;
    else stream.infoHash = magnetHash || undefined;

    stream.behaviorHints = this.montarBehaviorHints(
      tipo,
      qualidadeReal,
      releaseName,
      {
        videoSize: tamanhoBytes,
        seeders: seeds,
        peers,
        indexer: provider,
      },
      { bingeGroup: `prowjack-${requestId}-${qualidadeReal}` }
    );

    return stream;
  }

  // ── Criação do stream (caminho direto) ──────────────────────────

  private async criarStreamDireto(params: {
    tituloFonte: string;
    linkDireto: string;
    qualidade: string;
    tipo?: 'movie' | 'series';
    temporada?: number;
    episodio?: number;
    fileIdx: number;
    seeds: number;
    peers: number;
    tamanho?: string | number;
    tamanhoBytes?: number;
    idiomaBruto: string;
    provider: string;
    anoOficial?: number;
  }): Promise<Stream> {
    const {
      tituloFonte, linkDireto, qualidade,
      tipo, temporada, episodio, fileIdx, seeds, peers, tamanho, tamanhoBytes, idiomaBruto, provider, anoOficial,
    } = params;

    const qualidadeReal = this.normalizarQualidade(qualidade);
    const idiomaNormalizado = this.formatarIdioma(idiomaBruto);
    const releaseName = this.prepararNomeRelease(tituloFonte, qualidadeReal, idiomaNormalizado, {
      tipo,
      anoOficial,
      temporada,
      episodio,
    });
    const sizeFormatado = this.formatarTamanho(tamanho, tamanhoBytes);

    const tituloFinal = this.formatTitleCorreto(
      releaseName, seeds, peers, sizeFormatado, idiomaNormalizado, provider
    );

    const stream: Stream = {
      name: `ProwJack\n${qualidadeReal}`,
      description: tituloFinal,
      title: tituloFinal,
      infoHash: (await analisarMagnet(linkDireto))?.infoHash || undefined,
      fileIdx,
      url: linkDireto,
    };

    stream.behaviorHints = this.montarBehaviorHints(
      tipo,
      qualidadeReal,
      releaseName,
      {
        videoSize: tamanhoBytes,
        seeders: seeds,
        peers,
        indexer: provider,
      },
      { cached: true }
    );

    return stream;
  }

  // A qualidade do scraper é soberana. Só cai pro dn/nome do magnet quando o scraper não trouxe qualidade real.
  private determinarQualidadeReal(qualidadeScraper: string, nomeMagnet?: string | null): string {
    const scraperTemQualidadeReal =
      !!qualidadeScraper &&
      qualidadeScraper !== 'HD' &&
      qualidadeScraper !== 'Desconhecido' &&
      this.qualityDetector.isValidQuality(qualidadeScraper);

    if (scraperTemQualidadeReal) {
      return qualidadeScraper;
    }

    if (nomeMagnet) {
      const qualidadeDoMagnet = this.qualityDetector.extractQualityFromFilename(nomeMagnet);
      if (qualidadeDoMagnet && qualidadeDoMagnet !== 'HD' && qualidadeDoMagnet !== 'Desconhecido') {
        this.logger.debug(
          `Qualidade do magnet (${qualidadeDoMagnet}) usada porque o scraper não trouxe qualidade real (${qualidadeScraper || 'vazio'})`
        );
        return qualidadeDoMagnet;
      }
    }

    return qualidadeScraper || 'HD';
  }

  //  ORDENAÇÃO
  //  Ordem solicitada:
  //  1) Cache no debrid (cached = true primeiro)
  //  2) Arquivo individual antes de packs/coleções (episódio individual > multi-episódio > pack de temporada; filme individual > trilogia/coleção)
  //  3) Maior tamanho (videoSize DESC)
  //  4) Desempate: maior resolução > mais seeds > alfabético

  private ordenarStreamsPorQualidade(streams: Stream[]): Stream[] {
    return streams.sort((a, b) => {
      const cachedA = a.behaviorHints?.cached === true ? 1 : 0;
      const cachedB = b.behaviorHints?.cached === true ? 1 : 0;
      if (cachedA !== cachedB) return cachedB - cachedA;

      const packLevelA = this.classificarNivelPack(a);
      const packLevelB = this.classificarNivelPack(b);
      if (packLevelA !== packLevelB) return packLevelA - packLevelB;

      const sizeA = this.extrairTamanhoEmGB(a);
      const sizeB = this.extrairTamanhoEmGB(b);
      if (sizeA !== sizeB) return sizeB - sizeA;

      const tierA = this.getTier(a);
      const tierB = this.getTier(b);
      if (tierA !== tierB) return tierA - tierB;

      const seedsA = this.extrairSeeds(a);
      const seedsB = this.extrairSeeds(b);
      if (seedsA !== seedsB) return seedsB - seedsA;

      return (a.description || a.title || '').localeCompare(b.description || b.title || '');
    });
  }

  /**
   * Classifica se o stream é individual ou pack/coleção para priorizar arquivos individuais
   * antes de packs completos (cujo tamanho agregado artificialmente superaria um episódio avulso):
   *   0 = episódio individual (séries) ou filme avulso (filmes)
   *   1 = range curto multi-episódio (ex.: S04E01-02)
   *   2 = pack de temporada completa / coleção / trilogia / quadrilogy
   */
  private classificarNivelPack(s: Stream): number {
    const filename = s.behaviorHints?.filename || '';
    const firstLine = (s.description || s.title || '').split('\n')[0] || '';
    const texto = `${filename} ${firstLine}`;
    const binge = String(s.behaviorHints?.bingeGroup || '');
    const isSeries =
      binge.includes('-series-') ||
      /\/s\d+e\d+\//i.test(s.url || '') ||
      /\bS\d{1,2}(?:E\d{1,3})?\b/i.test(texto) ||
      /\b\d{1,2}[ªº°]?\s*temporada\b/i.test(texto);

    if (isSeries) {
      // Multi-episódio explícito (ex.: S04E01-02, S01E01-E08, S01E01E02 — exige '-' ou 'E', nunca '.' antes de 1080p/2160p)
      const rangeEp = texto.match(/S\d{1,2}E(\d{1,3})(?:-E?(\d{1,3})|E(\d{1,3}))(?![0-9p])/i);
      if (rangeEp) {
        const start = parseInt(rangeEp[1], 10);
        const end = parseInt(rangeEp[2] || rangeEp[3], 10);
        if (end > start) {
          return (end - start) >= 4 ? 2 : 1;
        }
      }

      // Episódio individual explícito (S01E05 ou 1x05) sem indicação de temporada completa
      const hasSingleEp = /\b(?:S\d{1,2}E\d{1,3}|\d{1,2}x\d{1,3}|ep(?:is[oó]dio)?[\s._-]*\d{1,3})\b/i.test(texto);
      const isComplete = /\b(?:temporada[\s._-]*completa|complete[\s._-]*season|season[\s._-]*pack|completa|complete|pack|s\d{1,2}[\s._-]*s\d{1,2})\b/i.test(texto);

      if (hasSingleEp && !isComplete) {
        return 0;
      }
      return 2;
    }

    // Filmes: detecta trilogias / quadrilogias / coleções / packs multi-filme
    const isMovieCollection = /\b(?:trilog[iy]a?|quadrilog[iy]a?|pentalog[iy]a?|hexalog[iy]a?|antholog[iy]a?|cole[cç][aã]o|collection|box[\s._-]*set|saga[\s._-]*completa|complete[\s._-]*collection|\d+[\s._-]*filmes?)\b/i.test(texto);
    return isMovieCollection ? 2 : 0;
  }

  private getTier(s: Stream): number {
    const q = (s.behaviorHints?.streamQuality || '').toLowerCase();
    if (q) {
      const normalized = this.qualityDetector.extractBestQuality(q);
      if (normalized && normalized !== 'unknown') {
        return this.qualityDetector.getQualityOrder(normalized);
      }
    }
    const match = (s.name || '').match(/\b(\d{3,4}p|4k|uhd|hd|sd)\b/i);
    if (match) {
      const normalized = this.qualityDetector.extractBestQuality(match[1]);
      if (normalized && normalized !== 'unknown') {
        return this.qualityDetector.getQualityOrder(normalized);
      }
    }
    return this.qualityDetector.getQualityOrder('HD');
  }

  private extrairSeeds(s: Stream): number {
    if (typeof s.behaviorHints?.seeders === 'number' && s.behaviorHints.seeders >= 0) {
      return s.behaviorHints.seeders;
    }
    const t = s.description || s.title || '';
    const m1 = t.match(/[👥👤🔗]\s*(\d+)/u);
    if (m1) return parseInt(m1[1], 10);
    const m2 = t.match(/(\d+)\s*seeds?/i);
    if (m2) return parseInt(m2[1], 10);
    return 0;
  }

  private extrairTamanhoEmGB(s: Stream): number {
    if (typeof s.behaviorHints?.videoSize === 'number' && s.behaviorHints.videoSize > 0) {
      return s.behaviorHints.videoSize / 1024 ** 3;
    }
    const text = s.description || s.title || '';
    const match = text.match(/💾\s*([\d.]+)\s*(TB|GB|MB)/i);
    if (match) {
      const value = parseFloat(match[1]);
      const unit = match[2].toUpperCase();
      if (unit === 'TB') return value * 1024;
      if (unit === 'MB') return value / 1024;
      return value;
    }
    return 0;
  }
}
