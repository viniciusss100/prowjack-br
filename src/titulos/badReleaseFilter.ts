/**
 * Filtro global de remoção de releases ruins (CAM/TS/Screener/Sample/Legendado/VF francês/spam de apostas/nitrato).
 * Aplicado tanto antes de salvar novos torrents quanto ao servir resultados já armazenados no banco.
 *
 * Variáveis de ambiente opcionais:
 *   BAD_RELEASE_FILTER_ENABLED=true|false (default: true)
 *   BAD_RELEASE_KEYWORDS=palavra1,palavra2 (extras adicionadas ao filtro padrão)
 */

interface BadReleaseRule {
  label: string;
  regex: RegExp;
}

const DEFAULT_BAD_RELEASE_RULES: BadReleaseRule[] = [
  // Grupos/tags ruins conhecidos no cenário BR e propagandas de apostas embutidas
  { label: 'nitrato', regex: /(?<![a-z0-9])nitrato(?![a-z0-9])/i },
  { label: 'bet-ads', regex: /(?<![a-z0-9])(?:1xbet|betano|pixbet|sportingbet|estrelabet|melbet|mostbet|linebet)(?![a-z0-9])/i },

  // CAM / Telesync / Telecine / Screener / Workprint / PreDVD / Hardsub / Sample
  { label: 'hdcam', regex: /(?<![a-z0-9])(?:hd[\s._-]?cam|hc[\s._-]?cam|cam[\s._-]?rip|newcam|hqcam)(?![a-z0-9])/i },
  // "cam" isolado após separador (evita falso positivo em "camera", "caminho", "scam", ou filme chamado "Cam")
  { label: 'cam', regex: /(?:[\s._(\[-])cam(?=$|[\s._)\]-])/i },
  { label: 'telesync', regex: /(?<![a-z0-9])(?:tele[\s._-]?sync|hd[\s._-]?ts|ts[\s._-]?rip)(?![a-z0-9])/i },
  // "ts" isolado em contexto de qualidade (evita falso positivo em "DTS" ou extensão ".ts")
  {
    label: 'ts',
    regex: /(?:(?:19|20)\d{2}|2160p|1080p|720p|576p|480p|hd|sd)[\s._-]+ts(?=$|[\s._)\]-])|(?:[\s._(\[-])ts(?=[\s._)\]-]+(?:x264|x265|h\.?264|h\.?265|aac|ac3|mp3|dublad|dual|pt|v\d|line))/i,
  },
  { label: 'telecine', regex: /(?<![a-z0-9])(?:tele[\s._-]?cine|hd[\s._-]?tc|tc[\s._-]?rip)(?![a-z0-9])/i },
  { label: 'screener', regex: /(?<![a-z0-9])(?:dvd[\s._-]?scr|bd[\s._-]?scr|web[\s._-]?scr|screener|workprint|pre[\s._-]?dvd|r5[\s._-]?line|r5)(?![a-z0-9])/i },
  { label: 'hardsub', regex: /(?<![a-z0-9])(?:korsub|hcsub|hardsub|hc[\s._-]?hdrip)(?![a-z0-9])/i },
  { label: 'sample', regex: /(?<![a-z0-9])(?:sample|trailer)(?![a-z0-9])/i },

  // Legendado apenas (sem áudio em português)
  { label: 'legendado', regex: /(?<![a-z0-9])(?:legendad[oa]s?|subbed|only[\s._-]?sub)(?![a-z0-9])/i },

  // Falsos positivos de dublagem em idioma estrangeiro (ex.: "Dublado.ENG", "English.Dubbed", "ENG.DUB")
  // Mantém "Dublado", "Dublado.PT-BR", "Dual.Audio", etc. intactos.
  {
    label: 'foreign-dub',
    regex: /(?<![a-z0-9])(?:dublad[oa][\s._-]+(?:eng|en|english|fre|fra|french|ger|deu|german|ita|italian|spa|esp|spanish|latino|rus|russian|hin|hindi|jpn|japanese|kor|korean|chi|chinese)|(?:eng|english|fre|french|ger|german|ita|italian|spa|spanish|rus|russian|hin|hindi)[\s._-]+(?:dub|dubbed|dublad[oa])|(?:dub|dubbed)[\s._-]+(?:eng|english))(?![a-z0-9])/i,
  },

  // Tags de dublagem francesa/estrangeira incompatíveis com PT-BR (VF1/VF2/VFF/VFI/VFQ/TRUEFRENCH/VOSTFR/KPFR)
  {
    label: 'french-vf',
    regex: /(?<![a-z0-9])(?:vf1|vf2|vff|vfi|vfq|vfb|vfstfr|vostfr|truefrench|subfrench|kpfr)(?![a-z0-9])/i,
  },
];

let cachedExtraRaw: string | undefined;
let cachedExtraRules: BadReleaseRule[] = [];

function getExtraRules(): BadReleaseRule[] {
  const raw = (process.env.BAD_RELEASE_KEYWORDS || '').trim();
  if (raw === cachedExtraRaw) return cachedExtraRules;
  cachedExtraRaw = raw;
  if (!raw) {
    cachedExtraRules = [];
    return cachedExtraRules;
  }
  cachedExtraRules = raw
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)
    .map(kw => {
      const escaped = kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return {
        label: `custom:${kw.toLowerCase()}`,
        regex: new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`, 'i'),
      };
    });
  return cachedExtraRules;
}

export function isBadReleaseFilterEnabled(): boolean {
  const raw = (process.env.BAD_RELEASE_FILTER_ENABLED || 'true').trim().toLowerCase();
  return raw !== 'false' && raw !== '0' && raw !== 'no';
}

export interface BadReleaseOptions {
  /** Permite releases legendados/subbed (usado como fallback em animes quando não há dublado). */
  allowSubbed?: boolean;
}

/**
 * Retorna o motivo (label da regra) se qualquer um dos textos fornecidos (filename, title, htmlTitle, dn)
 * indicar um release ruim; caso contrário retorna `null`.
 */
export function detectarReleaseRuimComOpcoes(
  textos: Array<string | null | undefined>,
  options?: BadReleaseOptions
): string | null {
  if (!isBadReleaseFilterEnabled()) return null;

  const allowSubbed = options?.allowSubbed === true;
  const rules = [...DEFAULT_BAD_RELEASE_RULES, ...getExtraRules()];
  for (const texto of textos) {
    if (!texto || typeof texto !== 'string') continue;
    const norm = texto.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    for (const rule of rules) {
      if (allowSubbed && rule.label === 'legendado') continue;
      if (rule.regex.test(norm)) {
        return rule.label;
      }
    }
  }
  return null;
}

export function detectarReleaseRuim(...textos: Array<string | null | undefined>): string | null {
  return detectarReleaseRuimComOpcoes(textos);
}

export function isBadRelease(...textos: Array<string | null | undefined>): boolean {
  return detectarReleaseRuimComOpcoes(textos) !== null;
}

export function isBadReleaseForAnime(...textos: Array<string | null | undefined>): boolean {
  return detectarReleaseRuimComOpcoes(textos, { allowSubbed: true }) !== null;
}
