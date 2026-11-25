/**
 * whatsapp-langs.js — the languages a company can write its WhatsApp messages in (release T, D204).
 *
 * META_LANGS is Meta's list of template languages (developers.facebook.com › WhatsApp › Templates ›
 * Supported languages, checked 2026-11-14: 111 codes). Our 12 dashboard languages come with ready text
 * (lib/whatsapp-texts.js); their Meta codes are in DASH_TO_META (our tl is Meta's fil, pt is pt_BR,
 * zh is zh_CN). A country variant (ar_AE, es_MX, en_GB …) uses its base language's ready text.
 */
export const META_LANGS = [
  ['af', 'Afrikaans'], ['sq', 'Albanian'], ['ar', 'Arabic'], ['ar_EG', 'Arabic (Egypt)'], ['ar_AE', 'Arabic (UAE)'],
  ['ar_LB', 'Arabic (Lebanon)'], ['ar_MA', 'Arabic (Morocco)'], ['ar_QA', 'Arabic (Qatar)'], ['az', 'Azerbaijani'],
  ['be_BY', 'Belarusian'], ['bn', 'Bengali'], ['bn_IN', 'Bengali (India)'], ['bg', 'Bulgarian'], ['ca', 'Catalan'],
  ['zh_CN', 'Chinese (China)'], ['zh_HK', 'Chinese (Hong Kong)'], ['zh_TW', 'Chinese (Taiwan)'], ['hr', 'Croatian'],
  ['cs', 'Czech'], ['da', 'Danish'], ['prs_AF', 'Dari'], ['nl', 'Dutch'], ['nl_BE', 'Dutch (Belgium)'], ['en', 'English'],
  ['en_GB', 'English (UK)'], ['en_US', 'English (US)'], ['en_AE', 'English (UAE)'], ['en_AU', 'English (Australia)'],
  ['en_CA', 'English (Canada)'], ['en_GH', 'English (Ghana)'], ['en_IE', 'English (Ireland)'], ['en_IN', 'English (India)'],
  ['en_JM', 'English (Jamaica)'], ['en_MY', 'English (Malaysia)'], ['en_NZ', 'English (New Zealand)'], ['en_QA', 'English (Qatar)'],
  ['en_SG', 'English (Singapore)'], ['en_UG', 'English (Uganda)'], ['en_ZA', 'English (South Africa)'], ['et', 'Estonian'],
  ['fil', 'Filipino'], ['fi', 'Finnish'], ['fr', 'French'], ['fr_BE', 'French (Belgium)'], ['fr_CA', 'French (Canada)'],
  ['fr_CH', 'French (Switzerland)'], ['fr_CI', 'French (Côte d’Ivoire)'], ['fr_MA', 'French (Morocco)'], ['ka', 'Georgian'],
  ['de', 'German'], ['de_AT', 'German (Austria)'], ['de_CH', 'German (Switzerland)'], ['el', 'Greek'], ['gu', 'Gujarati'],
  ['ha', 'Hausa'], ['he', 'Hebrew'], ['hi', 'Hindi'], ['hu', 'Hungarian'], ['id', 'Indonesian'], ['ga', 'Irish'],
  ['it', 'Italian'], ['ja', 'Japanese'], ['kn', 'Kannada'], ['kk', 'Kazakh'], ['rw_RW', 'Kinyarwanda'], ['ko', 'Korean'],
  ['ky_KG', 'Kyrgyz'], ['lo', 'Lao'], ['lv', 'Latvian'], ['lt', 'Lithuanian'], ['mk', 'Macedonian'], ['ms', 'Malay'],
  ['ml', 'Malayalam'], ['mr', 'Marathi'], ['nb', 'Norwegian'], ['ps_AF', 'Pashto'], ['fa', 'Persian'], ['pl', 'Polish'],
  ['pt_BR', 'Portuguese (Brazil)'], ['pt_PT', 'Portuguese (Portugal)'], ['pa', 'Punjabi'], ['ro', 'Romanian'], ['ru', 'Russian'],
  ['sr', 'Serbian'], ['si_LK', 'Sinhala'], ['sk', 'Slovak'], ['sl', 'Slovenian'], ['es', 'Spanish'], ['es_AR', 'Spanish (Argentina)'],
  ['es_CL', 'Spanish (Chile)'], ['es_CO', 'Spanish (Colombia)'], ['es_CR', 'Spanish (Costa Rica)'], ['es_DO', 'Spanish (Dominican Republic)'],
  ['es_EC', 'Spanish (Ecuador)'], ['es_HN', 'Spanish (Honduras)'], ['es_MX', 'Spanish (Mexico)'], ['es_PA', 'Spanish (Panama)'],
  ['es_PE', 'Spanish (Peru)'], ['es_ES', 'Spanish (Spain)'], ['es_UY', 'Spanish (Uruguay)'], ['sw', 'Swahili'], ['sv', 'Swedish'],
  ['ta', 'Tamil'], ['te', 'Telugu'], ['th', 'Thai'], ['tr', 'Turkish'], ['uk', 'Ukrainian'], ['ur', 'Urdu'], ['uz', 'Uzbek'],
  ['vi', 'Vietnamese'], ['zu', 'Zulu'],
];
export const LANG_CODES = META_LANGS.map(([c]) => c);
const NAMES = Object.fromEntries(META_LANGS);
export const langName = (code) => NAMES[code] || code;
export const isLang = (code) => Object.prototype.hasOwnProperty.call(NAMES, code);

/** Dashboard language → Meta template language */
export const DASH_TO_META = { en: 'en', ar: 'ar', es: 'es', fr: 'fr', hi: 'hi', ja: 'ja', pt: 'pt_BR', sw: 'sw', tl: 'fil', tr: 'tr', ur: 'ur', zh: 'zh_CN' };
/** The languages with our ready text, in the order the dashboard lists them */
export const READY_LANGS = Object.values(DASH_TO_META);

/** The ready text's language for a code: itself, its base (ar_AE → ar, es_MX → es), pt_PT → pt_BR; else null */
export function readyBase(code) {
  if (READY_LANGS.includes(code)) return code;
  if (code === 'pt_PT') return 'pt_BR';
  const base = String(code || '').split('_')[0];
  return READY_LANGS.includes(base) ? base : null;
}

const RTL = new Set(['ar', 'ur', 'fa', 'he', 'ps', 'prs']);
export const isRtl = (code) => RTL.has(String(code || '').split('_')[0]);

/** Any language value we may receive (a dashboard code, a Meta code, a BCP 47 tag like pt-BR) → a Meta code, or null */
export function toMetaLang(raw) {
  const v = String(raw || '').trim();
  if (!v) return null;
  if (isLang(v)) return v;
  const lower = v.toLowerCase();
  if (DASH_TO_META[lower]) return DASH_TO_META[lower];
  const [a, b] = v.replace('-', '_').split('_');
  const joined = b ? `${a.toLowerCase()}_${b.toUpperCase()}` : a.toLowerCase();
  if (isLang(joined)) return joined;
  if (isLang(a.toLowerCase())) return a.toLowerCase();
  if (a.toLowerCase() === 'tl') return 'fil';
  if (a.toLowerCase() === 'pt') return 'pt_BR';
  if (a.toLowerCase() === 'zh') return 'zh_CN';
  return null;
}

/** BCP 47 tag for Intl (dates in the message): pt_BR → pt-BR, fil → fil */
export const intlTag = (code) => String(code || 'en').replace('_', '-');
