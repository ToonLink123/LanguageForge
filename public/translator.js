// On-device translation. Prefers Chrome's built-in Translator API (Chrome 138+);
// otherwise runs Opus-MT (~110 MB per language pair) or, for pairs Opus-MT
// doesn't cover, NLLB-200 (~900 MB) in a Web Worker via Transformers.js.
import { LANGS } from './languages.js';
import { bridgeCaches } from './modelcache.js';

const cache = new Map();
const pending = new Map();
let worker = null;
let seq = 0;

// Xenova/opus-mt-* checkpoints with ONNX weights on the Hugging Face Hub.
const OPUS = new Set([
  'ar-en', 'de-en', 'es-en', 'fr-en', 'hi-en', 'id-en', 'it-en', 'ja-en', 'ko-en', 'nl-en', 'pl-en',
  'ru-en', 'th-en', 'tr-en', 'uk-en', 'vi-en', 'zh-en', 'pt-en',
  'en-ar', 'en-de', 'en-es', 'en-fr', 'en-hi', 'en-id', 'en-it', 'en-nl', 'en-ru', 'en-uk', 'en-vi', 'en-zh',
  'de-es', 'de-fr', 'es-de', 'es-fr', 'es-it', 'es-ru', 'fr-de', 'fr-es', 'fr-ru', 'it-es', 'it-fr',
  'nl-fr', 'ru-es', 'ru-fr', 'ru-uk', 'uk-ru',
]);
const OPUS_ID = { 'tr-en': 'Xenova/opus-mt-tc-big-tr-en', 'pt-en': 'Xenova/opus-mt-ROMANCE-en' };
const opusCode = (l) => (l === 'zh-Hant' ? 'zh' : l);

function opusStep(src, tgt) {
  if (tgt === 'zh-Hant') return null; // en-zh only produces Simplified
  const pair = `${opusCode(src)}-${opusCode(tgt)}`;
  return OPUS.has(pair) ? { model: OPUS_ID[pair] ?? `Xenova/opus-mt-${pair}` } : null;
}

function localPlan(src, tgt, preferNllb) {
  const direct = !preferNllb && opusStep(src, tgt);
  if (direct) return { name: `Opus-MT ${src}→${tgt}`, size: '~110 MB', steps: [direct] };
  const a = !preferNllb && opusStep(src, 'en'), b = !preferNllb && opusStep('en', tgt);
  if (a && b) return { name: `Opus-MT ${src}→en→${tgt}`, size: '~220 MB', steps: [a, b] };
  return {
    name: 'NLLB-200',
    size: '~900 MB',
    steps: [{ model: 'Xenova/nllb-200-distilled-600M', opts: { src_lang: LANGS[src].nllb, tgt_lang: LANGS[tgt].nllb } }],
  };
}

const withTimeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);

/**
 * @param {'auto'|'opus'|'nllb'} model  auto = Chrome built-in AI when available, else Opus-MT
 * @returns {Promise<{ name: string, translate(text: string): Promise<string> }>}
 * Rejects with name === 'NotAllowedError' when Chrome needs a fresh click to download a language pack.
 */
export function getTranslator(src, tgt, model, onProgress) {
  const key = `${src}>${tgt}:${model}`;
  let p = cache.get(key);
  if (!p) {
    p = model === 'auto' ? create(src, tgt, onProgress) : createLocal(src, tgt, onProgress, model === 'nllb');
    cache.set(key, p);
    p.catch(() => cache.delete(key));
  }
  return p;
}

async function create(src, tgt, onProgress) {
  if ('Translator' in self) {
    const opts = { sourceLanguage: src, targetLanguage: tgt };
    let availability = 'unavailable';
    // Some Chromium builds expose the API but never answer: don't hang on it.
    try { availability = await withTimeout(self.Translator.availability(opts), 4000); } catch {}
    if (availability !== 'unavailable') {
      if (availability !== 'available' && navigator.userActivation && !navigator.userActivation.isActive) {
        throw Object.assign(new Error('A click is needed to download the language pack'), { name: 'NotAllowedError' });
      }
      try {
        const t = await self.Translator.create({
          ...opts,
          monitor(m) {
            m.addEventListener('downloadprogress', (e) =>
              onProgress?.({ label: 'Downloading Chrome language pack', progress: e.loaded }));
          },
        });
        return { name: 'Chrome built-in AI', translate: (text) => t.translate(text) };
      } catch (e) {
        if (e?.name === 'NotAllowedError') throw e;
        console.warn('Chrome Translator failed, using a local model instead', e);
      }
    }
  }
  return createLocal(src, tgt, onProgress);
}

let detectorPromise = null;

/**
 * Chrome's on-device LanguageDetector, or null when unavailable. Used to skip
 * blocks that are already in the target language (common on bilingual pages).
 */
export function getDetector() {
  detectorPromise ??= (async () => {
    if (!('LanguageDetector' in self)) return null;
    try {
      if ((await withTimeout(self.LanguageDetector.availability(), 3000)) !== 'available') return null;
      const d = await withTimeout(self.LanguageDetector.create(), 5000);
      return async (text) => {
        const [top] = await withTimeout(d.detect(text), 2000);
        return top && top.confidence > 0.6 ? top.detectedLanguage : null;
      };
    } catch {
      return null;
    }
  })();
  return detectorPromise;
}

async function createLocal(src, tgt, onProgress, preferNllb = false) {
  const plan = localPlan(src, tgt, preferNllb);
  const files = new Map();
  await call({ type: 'load', steps: plan.steps }, (p) => {
    if (p.status !== 'progress' || !p.total) return;
    files.set(`${p.name}/${p.file}`, [p.loaded, p.total]);
    let loaded = 0;
    let total = 0;
    for (const [l, t] of files.values()) { loaded += l; total += t; }
    onProgress?.({ label: `Downloading ${plan.name} model (one-time, ${plan.size})`, progress: loaded / total, loaded, total });
  });
  return {
    name: `${plan.name} (Transformers.js)`,
    translate: (text) => call({ type: 'translate', steps: plan.steps, text }),
  };
}

function call(msg, onProgress) {
  worker ??= spawnWorker();
  const id = ++seq;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject, onProgress });
    worker.postMessage({ ...msg, id });
  });
}

function spawnWorker() {
  const w = new Worker(new URL('./translate-worker.js', import.meta.url), { type: 'module' });
  bridgeCaches(w); // models shared across sites, when the browser allows it
  w.onmessage = ({ data }) => {
    const p = pending.get(data.id);
    if (!p) return;
    if (data.type === 'progress') return p.onProgress?.(data);
    pending.delete(data.id);
    if (data.error) p.reject(new Error(data.error));
    else p.resolve(data.result);
  };
  w.onerror = (e) => {
    for (const p of pending.values()) p.reject(new Error(e.message || 'Translation worker failed to start'));
    pending.clear();
    worker = null;
  };
  return w;
}
