// key  = BCP-47 code (Chrome Translator API)
// plamo = PLaMo 3 Translate's code; none = the model doesn't know the language, so only
//         Chrome's built-in translator handles it
// script = characters that must appear for a block to be translated (non-Latin sources)
// dense = one character can be a whole word (short-text noise filters relax)
// tall = stacked diacritics make line heights vary a lot
// paddle = PaddleOCR recogniser: 'v6' (PP-OCRv6: Chinese, Japanese, English, Latin
//          scripts) or a PP-OCRv5 script model; none = no model reads it (Vietnamese:
//          they all lack its tone marks), so it can only be translated into
// paddleNoTiny = the phone-sized PP-OCRv6 recogniser lacks this language (its 6.9k-character
//                set has no kana and few Traditional Chinese characters)
export const LANGS = {
  en: { name: 'English', plamo: 'en', paddle: 'v6' },
  ja: { name: 'Japanese', plamo: 'ja', paddle: 'v6', paddleNoTiny: true, cjk: true, dense: true, script: /[\p{scx=Han}\p{scx=Hira}\p{scx=Kana}]/u },
  zh: { name: 'Chinese (Simplified)', plamo: 'zh-hans', paddle: 'v6', cjk: true, dense: true, script: /\p{scx=Han}/u },
  'zh-Hant': { name: 'Chinese (Traditional)', plamo: 'zh-hant', paddle: 'v6', paddleNoTiny: true, cjk: true, dense: true, script: /\p{scx=Han}/u },
  ko: { name: 'Korean', plamo: 'ko', paddle: 'korean', dense: true, script: /\p{scx=Hang}/u },
  es: { name: 'Spanish', plamo: 'es', paddle: 'v6' },
  fr: { name: 'French', plamo: 'fr', paddle: 'v6' },
  de: { name: 'German', plamo: 'de', paddle: 'v6' },
  it: { name: 'Italian', plamo: 'it', paddle: 'v6' },
  pt: { name: 'Portuguese', paddle: 'v6' },
  nl: { name: 'Dutch', plamo: 'nl', paddle: 'v6' },
  pl: { name: 'Polish', plamo: 'pl', paddle: 'v6' },
  tr: { name: 'Turkish', paddle: 'v6' },
  vi: { name: 'Vietnamese', plamo: 'vi' },
  id: { name: 'Indonesian', plamo: 'id', paddle: 'v6' },
  ru: { name: 'Russian', plamo: 'ru', paddle: 'eslav', script: /\p{scx=Cyrl}/u },
  uk: { name: 'Ukrainian', paddle: 'eslav', script: /\p{scx=Cyrl}/u },
  ar: { name: 'Arabic', plamo: 'ar', paddle: 'arabic', rtl: true, script: /\p{scx=Arab}/u },
  hi: { name: 'Hindi', plamo: 'hi', paddle: 'devanagari', script: /\p{scx=Deva}/u },
  th: { name: 'Thai', plamo: 'th', paddle: 'th', script: /\p{scx=Thai}/u, tall: true },
};

/** Whether text in this language can be read from an image (every language can be translated into). */
export const canRead = (code) => !!LANGS[code]?.paddle;

/** Map an HTML lang / navigator.language tag to a LANGS key, or null. */
export function fromLangTag(tag) {
  const t = String(tag ?? '').trim().toLowerCase().replace(/_/g, '-');
  if (!t) return null;
  if (t.startsWith('zh')) return /hant|-tw|-hk|-mo/.test(t) ? 'zh-Hant' : 'zh';
  const primary = t.split('-')[0];
  return Object.keys(LANGS).find((k) => k.toLowerCase() === primary) ?? null;
}
