// Fallback translator: MarianMT (Opus-MT) or NLLB-200 running fully in the
// browser via Transformers.js. Model files are downloaded once and then cached
// by the browser (Cache Storage).
import { env, pipeline } from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3';
import { MT_CACHE, acceptCachePort, openModelCache } from './modelcache.js';

const keyOf = (k) => (typeof k === 'string' ? k : k.url);

// In a frame embedded by another site the app's own caches arrive over a port (see
// modelcache.js): Transformers.js then reads and writes them through customCache.
function useSharedCache(port) {
  acceptCachePort(port);
  env.useBrowserCache = false;
  env.useCustomCache = true;
  env.customCache = {
    async match(key) { return (await openModelCache(MT_CACHE)).match(keyOf(key)); },
    async put(key, response) { return (await openModelCache(MT_CACHE)).put(keyOf(key), response); },
  };
}

// Cache Storage only exists on https/localhost. When the app is opened over plain
// http (e.g. a phone on the LAN), keep model files in IndexedDB instead so the
// ~110 MB download happens once, not on every visit.
if (!self.caches) {
  const db = new Promise((resolve, reject) => {
    const req = indexedDB.open('lens-models', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('files');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  const tx = async (mode, fn) => {
    const d = await db;
    return new Promise((resolve, reject) => {
      const t = d.transaction('files', mode);
      const q = fn(t.objectStore('files'));
      t.oncomplete = () => resolve(q.result);
      t.onerror = () => reject(t.error);
    });
  };
  env.useBrowserCache = false;
  env.useCustomCache = true;
  env.customCache = {
    async match(key) {
      const blob = await tx('readonly', (s) => s.get(keyOf(key))).catch(() => undefined);
      return blob ? new Response(blob) : undefined;
    },
    async put(key, response) {
      const blob = await response.blob();
      await tx('readwrite', (s) => s.put(blob, keyOf(key))).catch(() => {});
    },
  };
}

const pipes = new Map();
let queue = Promise.resolve();

function load(model, id) {
  let p = pipes.get(model);
  if (!p) {
    p = pipeline('translation', model, {
      dtype: 'q8',
      progress_callback: (e) => self.postMessage({ ...e, type: 'progress', id }),
    }).catch((e) => {
      pipes.delete(model);
      throw e;
    });
    pipes.set(model, p);
  }
  return p;
}

// data.steps: [{ model, opts }] — run in sequence (e.g. ja→en→fr pivot).
async function handle(data) {
  const { id, steps } = data;
  try {
    const run = [];
    for (const s of steps) run.push(await load(s.model, id));
    if (data.type === 'load') return self.postMessage({ id, result: true });
    let text = data.text;
    for (let i = 0; i < steps.length; i++) {
      // A looping model ("R//////…") would run to the cap: a short text never needs 400 tokens
      // (pipeline.js cleanOutput already cuts anything beyond ~10 characters per source character).
      const [out] = await run[i](text, { ...steps[i].opts, max_new_tokens: Math.min(400, Math.max(32, text.length * 5)) });
      text = out?.translation_text ?? '';
    }
    self.postMessage({ id, result: text });
  } catch (e) {
    self.postMessage({ id, error: String(e?.message ?? e) });
  }
}

// ONNX sessions are not re-entrant: process one request at a time.
self.onmessage = ({ data }) => {
  if (data.type === 'cache-port') return useSharedCache(data.port);
  queue = queue.then(() => handle(data));
};
