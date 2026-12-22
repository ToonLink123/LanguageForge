// On-device translation. PLaMo 3 Translate on the graphics card (WebGPU, one ~500 MB
// download for every language pair) comes first; Chrome's built-in Translator API is the
// backup, for devices that can't run PLaMo and languages it doesn't know.
import { gpuSupport } from './gpu.js';
import { LANGS } from './languages.js';
import { MT_CACHE, PLAMO_FILES, bridgeCaches, cachedAll } from './modelcache.js';

const PLAMO = 'PLaMo 3 Translate 0.8B';
const cache = new Map();
const pending = new Map();
let worker = null;
let seq = 0;
let plamoError = null; // why PLaMo failed to start: not tried again until the page reloads

const withTimeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);

/**
 * @param {'auto'|'chrome'} model  auto = PLaMo, else Chrome's built-in translator; chrome = built-in only
 * @returns {Promise<{ name: string, translate(text: string): Promise<string> }>}
 * Rejects with name === 'NotAllowedError' when Chrome needs a fresh click to download a language pack.
 */
export function getTranslator(src, tgt, model, onProgress) {
  const key = `${src}>${tgt}:${model}`;
  let p = cache.get(key);
  if (!p) {
    p = create(src, tgt, model, onProgress);
    cache.set(key, p);
    p.catch(() => cache.delete(key));
  }
  return p;
}

async function create(src, tgt, model, onProgress) {
  // Both WebGPU and Chrome's translator exist on secure pages only.
  if (!isSecureContext) throw new Error('Translation only works on a secure address: open this app over https:// or on localhost.');
  let why = null;
  if (model !== 'chrome') {
    why = await plamoBlocked(src, tgt);
    if (!why) {
      try {
        return await createPlamo(src, tgt, onProgress);
      } catch (e) {
        console.warn("PLaMo failed to start, trying Chrome's built-in translator", e);
        plamoError = e;
        why = await plamoBlocked(src, tgt);
      }
    }
  }
  const chrome = await createChrome(src, tgt, onProgress);
  if (chrome) return chrome;
  const pair = `${LANGS[src].name} → ${LANGS[tgt].name}`;
  throw new Error(why
    ? `${why} Chrome's built-in translator, the backup, isn't available here for ${pair}.`
    : `Chrome's built-in translator isn't available here for ${pair}. Pick PLaMo in the model menu.`);
}

/** Why PLaMo can't translate this pair on this device, or null when it can. */
async function plamoBlocked(src, tgt) {
  for (const l of [src, tgt]) if (!LANGS[l].plamo) return `${PLAMO} doesn't know ${LANGS[l].name}.`;
  if (!(await gpuSupport()).f16) return `${PLAMO} needs WebGPU with 16-bit float support, which this browser or graphics card doesn't offer.`;
  return plamoError && `${PLAMO} failed to start (${plamoError.message}).`;
}

/** Whether PLaMo needs no download for this pair: already cached, or it can't run here anyway. */
export async function translatorCached(src, tgt) {
  return !!(await plamoBlocked(src, tgt)) || cachedAll(MT_CACHE, Object.values(PLAMO_FILES));
}

async function createPlamo(src, tgt, onProgress) {
  const files = new Map();
  await call({ type: 'load' }, ({ file, loaded, total }) => {
    if (!total) return;
    files.set(file, [loaded, total]);
    let done = 0;
    let all = 0;
    for (const [l, t] of files.values()) { done += l; all += t; }
    onProgress?.({ label: `Downloading ${PLAMO} (one-time)`, progress: done / all, loaded: done, total: all });
  });
  return {
    name: `${PLAMO} (WebGPU)`,
    translate: (text) => call({ type: 'translate', src: LANGS[src].plamo, tgt: LANGS[tgt].plamo, text }),
  };
}

async function createChrome(src, tgt, onProgress) {
  if (!('Translator' in self)) return null;
  const opts = { sourceLanguage: src, targetLanguage: tgt };
  let availability = 'unavailable';
  // Some Chromium builds expose the API but never answer: don't hang on it.
  try { availability = await withTimeout(self.Translator.availability(opts), 4000); } catch {}
  if (availability === 'unavailable') return null;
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
    console.warn('Chrome Translator failed', e);
    return null;
  }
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
    if (data.type === 'lost') return drop(new Error(data.error));
    const p = pending.get(data.id);
    if (!p) return;
    if (data.type === 'progress') return p.onProgress?.(data);
    pending.delete(data.id);
    if (data.error) p.reject(new Error(data.error));
    else p.resolve(data.result);
  };
  w.onerror = (e) => drop(new Error(e.message || 'Translation worker failed to start'));
  return w;
}

function drop(error) {
  worker?.terminate();
  worker = null;
  for (const p of pending.values()) p.reject(error);
  pending.clear();
}

/** Frees the model's memory. Translators stay usable: the next text loads it again from the cache. */
export function releaseTranslator() {
  drop(new Error('The translator was released'));
}
