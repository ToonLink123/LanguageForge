// Where the OCR and translation model files are kept, shared by the app and the
// bookmarklet's engine frame.
//
// Browsers key an embedded frame's storage by the page that embeds it, so a hidden
// engine frame would download every model again on each site. Chrome has one
// supported way round that: document.requestStorageAccess({ caches: true }) hands a
// framed page the app's own (unpartitioned) Cache Storage. The app already keeps its
// models in the two named caches below, so the engine reads and writes the same ones.
// Where the call is missing or refused, nothing changes: models stay per site.
export const OCR_CACHE = 'lens-ocr-v1'; // PaddleOCR (paddle-worker.js)
export const MT_CACHE = 'lens-mt-v1'; // PLaMo (translate-worker.js)
export const HF = (repo, file, revision = 'main') => `https://huggingface.co/${repo}/resolve/${revision}/${file}`;

// PLaMo 3 Translate 0.8B, pinned. Preferred Networks publishes no browser build, so the weights
// are a community ONNX conversion (4-bit, 16-bit floats); the vocabulary is the original's.
const PLAMO_ONNX = ['chiro0318/plamo-3-translate-0.8b-onnx-webgpu', '8bfacd0680cc464ebba538454352d6d554095f4c'];
export const PLAMO_FILES = {
  graph: HF(PLAMO_ONNX[0], 'onnx/model_q4f16.onnx', PLAMO_ONNX[1]),
  weights: HF(PLAMO_ONNX[0], 'onnx/model_q4f16.onnx_data', PLAMO_ONNX[1]),
  vocab: HF('pfnet/plamo-3-translate-0.8b', 'tokenizer.jsonl', '81cf269eda669a128657aae7337fe6518eda772a'),
};

// ---------- main thread ----------
let shared = null; // the app's CacheStorage, when the browser handed it over

/**
 * Only Chromium can hand a frame the app's caches. Firefox and Safari have the same
 * call but ignore { caches: true } and refuse it outside a tap, so they are left out
 * (userAgentData is a Chromium-only API).
 */
export const canShareCaches = () => window !== top && !!navigator.userAgentData && typeof document.requestStorageAccess === 'function';

/** 'granted' | 'prompt' | 'denied', or null when the browser cannot say. */
export async function storageAccessState() {
  try { return (await navigator.permissions.query({ name: 'storage-access' })).state; } catch { return null; }
}

/** Shares the caches when the browser was already told yes (no tap needed then). */
export async function shareIfGranted() {
  return canShareCaches() && (await storageAccessState()) === 'granted' ? shareAppCaches() : false;
}

/**
 * Asks for the app's own caches; true when models are now shared between sites.
 * Without an earlier yes the browser wants this call to come from a real tap.
 */
export async function shareAppCaches() {
  if (shared) return true;
  if (!canShareCaches()) return false; // the app itself, or a browser without the API
  try {
    const handle = await document.requestStorageAccess({ caches: true });
    shared = handle?.caches ?? null;
  } catch {
    shared = null; // refused (e.g. third-party cookies blocked and no earlier visit): per-site models
  }
  return !!shared;
}

export const cachesShared = () => !!shared;

/** True when every file is already in the cache (nothing to download). */
export async function cachedAll(name, urls) {
  try {
    const cache = await (shared ?? caches).open(name);
    return (await Promise.all(urls.map((u) => cache.match(u)))).every(Boolean);
  } catch {
    return false;
  }
}

/**
 * Lets a worker use the shared caches: a handle cannot be passed to a worker, so the
 * worker asks over a port and this thread does the reading and writing.
 */
export function bridgeCaches(worker) {
  if (!shared) return;
  const { port1, port2 } = new MessageChannel();
  port1.onmessage = async ({ data: { id, op, name, url, body, headers } }) => {
    try {
      const cache = await shared.open(name);
      if (op === 'put') {
        await cache.put(url, new Response(body, { headers }));
        return port1.postMessage({ id });
      }
      const hit = await cache.match(url);
      if (!hit) return port1.postMessage({ id, found: false });
      const buf = await hit.arrayBuffer();
      port1.postMessage({ id, found: true, body: buf, headers: [...hit.headers] }, [buf]);
    } catch (e) {
      port1.postMessage({ id, error: String(e?.message ?? e) });
    }
  };
  worker.postMessage({ type: 'cache-port', port: port2 }, [port2]);
}

// ---------- worker side ----------
let bridge = null;
let seq = 0;
const waiting = new Map();

/** Call from a worker's onmessage when it gets { type: 'cache-port' }. */
export function acceptCachePort(port) {
  bridge = port;
  port.onmessage = ({ data }) => {
    const w = waiting.get(data.id);
    waiting.delete(data.id);
    if (data.error) w?.reject(new Error(data.error));
    else w?.resolve(data);
  };
}

const ask = (msg, transfer = []) => new Promise((resolve, reject) => {
  const id = ++seq;
  waiting.set(id, { resolve, reject });
  bridge.postMessage({ ...msg, id }, transfer);
});

/** A cache with match(url) and put(url, response): the shared one through the bridge, else the browser's own, else null. */
async function openModelCache(name) {
  if (bridge) {
    return {
      async match(url) {
        const r = await ask({ op: 'match', name, url: String(url) });
        return r.found ? new Response(r.body, { headers: r.headers }) : undefined;
      },
      async put(url, response) {
        const body = await response.arrayBuffer();
        await ask({ op: 'put', name, url: String(url), body, headers: [...response.headers] }, [body]);
      },
    };
  }
  return self.caches ? caches.open(name).catch(() => null) : null;
}

/** A model file as an ArrayBuffer: downloaded once, then cached. onProgress({ file, loaded, total }) while it downloads. */
export async function loadModelFile(name, url, onProgress) {
  const get = async () => {
    const r = await fetch(url);
    if (!r.ok) throw new Error(`Couldn't download the model (HTTP ${r.status})`);
    const total = Number(r.headers.get('content-length')) || 0;
    let loaded = 0;
    const counter = new TransformStream({
      transform(chunk, out) {
        loaded += chunk.length;
        onProgress?.({ file: url, loaded, total });
        out.enqueue(chunk);
      },
    });
    return new Response(r.body.pipeThrough(counter));
  };
  const cache = await openModelCache(name);
  if (cache) {
    try {
      // Straight into the cache, then read back: a half-finished download is never kept,
      // and half a gigabyte is held in memory once instead of twice.
      if (!(await cache.match(url))) await cache.put(url, await get());
      const hit = await cache.match(url);
      if (hit) return await hit.arrayBuffer();
    } catch (e) {
      console.warn('Model cache unavailable, downloading without it', e);
    }
  }
  return (await get()).arrayBuffer();
}
