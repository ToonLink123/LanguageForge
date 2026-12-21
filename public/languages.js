// key  = BCP-47 code (Chrome Translator API)
// tess = Tesseract traineddata (non-Latin scripts also load `eng` for mixed pages)
// nllb = NLLB-200 code (fallback translation model)
// script = characters that must appear for a block to be translated (non-Latin sources)
// dense = one character can be a whole word (short-text noise filters relax)
// tall = stacked diacritics make line heights vary a lot
export const LANGS = {
  en: { name: 'English', tess: 'eng', nllb: 'eng_Latn' },
  ja: { name: 'Japanese', tess: 'jpn+eng', nllb: 'jpn_Jpan', cjk: true, dense: true, script: /[\p{scx=Han}\p{scx=Hira}\p{scx=Kana}]/u },
  zh: { name: 'Chinese (Simplified)', tess: 'chi_sim+eng', nllb: 'zho_Hans', cjk: true, dense: true, script: /\p{scx=Han}/u },
  'zh-Hant': { name: 'Chinese (Traditional)', tess: 'chi_tra+eng', nllb: 'zho_Hant', cjk: true, dense: true, script: /\p{scx=Han}/u },
  ko: { name: 'Korean', tess: 'kor+eng', nllb: 'kor_Hang', dense: true, script: /\p{scx=Hang}/u },
  es: { name: 'Spanish', tess: 'spa', nllb: 'spa_Latn' },
  fr: { name: 'French', tess: 'fra', nllb: 'fra_Latn' },
  de: { name: 'German', tess: 'deu', nllb: 'deu_Latn' },
  it: { name: 'Italian', tess: 'ita', nllb: 'ita_Latn' },
  pt: { name: 'Portuguese', tess: 'por', nllb: 'por_Latn' },
  nl: { name: 'Dutch', tess: 'nld', nllb: 'nld_Latn' },
  pl: { name: 'Polish', tess: 'pol', nllb: 'pol_Latn' },
  tr: { name: 'Turkish', tess: 'tur', nllb: 'tur_Latn' },
  vi: { name: 'Vietnamese', tess: 'vie', nllb: 'vie_Latn', tall: true },
  id: { name: 'Indonesian', tess: 'ind', nllb: 'ind_Latn' },
  ru: { name: 'Russian', tess: 'rus+eng', nllb: 'rus_Cyrl', script: /\p{scx=Cyrl}/u },
  uk: { name: 'Ukrainian', tess: 'ukr+eng', nllb: 'ukr_Cyrl', script: /\p{scx=Cyrl}/u },
  ar: { name: 'Arabic', tess: 'ara+eng', nllb: 'arb_Arab', rtl: true, script: /\p{scx=Arab}/u },
  hi: { name: 'Hindi', tess: 'hin+eng', nllb: 'hin_Deva', script: /\p{scx=Deva}/u },
  th: { name: 'Thai', tess: 'tha+eng', nllb: 'tha_Thai', script: /\p{scx=Thai}/u, tall: true },
};

/** Map an HTML lang / navigator.language tag to a LANGS key, or null. */
export function fromLangTag(tag) {
  const t = String(tag ?? '').trim().toLowerCase().replace(/_/g, '-');
  if (!t) return null;
  if (t.startsWith('zh')) return /hant|-tw|-hk|-mo/.test(t) ? 'zh-Hant' : 'zh';
  const primary = t.split('-')[0];
  return Object.keys(LANGS).find((k) => k.toLowerCase() === primary) ?? null;
}
