// PaddleOCR in the browser: PP-OCRv6 (or a PP-OCRv5 script model) text detection
// + recognition on ONNX Runtime Web, in a Web Worker so the page never stalls.
// Returns the same block/paragraph/line/word shape as Tesseract.js, so the rest of
// the app doesn't care which engine read the text.
import * as ort from 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.22.0/dist/ort.wasm.min.mjs';
import { HF, OCR_CACHE, acceptCachePort, openModelCache } from './modelcache.js';

ort.env.wasm.wasmPaths = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.22.0/dist/';
ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 2) : 1;
ort.env.logLevel = 'error';

const REC_H = 48;
const BATCH = 6;
// Glyphs that separate menu items / breadcrumbs: start a new word around them.
const SEPARATORS = new Set(['|', '¦', '•', '·', '・', '>', '›', '»', '<', '‹', '«']);

let det = null; // { repo, session, thresh, boxThresh, unclip }
let rec = null; // { repo, session, dict, reverse }
let queue = Promise.resolve();

const post = (msg, transfer) => self.postMessage(msg, transfer ?? []);

self.onmessage = ({ data }) => {
  if (data.type === 'cache-port') return acceptCachePort(data.port); // shared model cache (see modelcache.js)
  queue = queue.then(() => handle(data));
};

async function handle(msg) {
  const { id } = msg;
  try {
    if (msg.type === 'load') {
      await load(msg.det, msg.rec, id);
      post({ id, result: true });
    } else if (msg.type === 'recognize') {
      post({ id, result: await recognize(msg.bitmap, msg.opts ?? {}) });
    }
  } catch (e) {
    post({ id, error: String(e?.message ?? e) });
  }
}

// ---------- model files: downloaded once, then cached ----------
function idb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('lens-ocr-models', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('files');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function idbDo(mode, fn) {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('files', mode);
    const q = fn(tx.objectStore('files'));
    tx.oncomplete = () => resolve(q.result);
    tx.onerror = () => reject(tx.error);
  });
}

async function download(url, id) {
  // Cache Storage needs a secure context (https/localhost); fall back to IndexedDB.
  const cache = await openModelCache(OCR_CACHE);
  if (cache) {
    const hit = await cache.match(url);
    if (hit) return hit.arrayBuffer();
  } else {
    const hit = await idbDo('readonly', (s) => s.get(url)).catch(() => null);
    if (hit) return hit;
  }
  const r = await fetch(url);
  if (!r.ok) throw new Error(`Couldn't download the OCR model (HTTP ${r.status})`);
  const total = Number(r.headers.get('content-length')) || 0;
  const reader = r.body.getReader();
  const chunks = [];
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.length;
    post({ id, type: 'progress', file: url, loaded, total });
  }
  const buf = new Uint8Array(loaded);
  let offset = 0;
  for (const c of chunks) { buf.set(c, offset); offset += c.length; }
  if (cache) await cache.put(url, new Response(buf)).catch(() => {});
  else await idbDo('readwrite', (s) => s.put(buf.buffer, url)).catch(() => {});
  return buf.buffer;
}

const yamlNumber = (yml, key, fallback) => {
  const m = yml.match(new RegExp(`^\\s*${key}:\\s*([\\d.]+)`, 'm'));
  return m ? Number(m[1]) : fallback;
};

/** The `character_dict:` list from inference.yml (YAML block sequence of scalars). */
function parseDict(yml) {
  const lines = yml.split(/\r?\n/);
  const start = lines.findIndex((l) => /^\s*character_dict:\s*$/.test(l));
  if (start < 0) throw new Error('OCR model has no character dictionary');
  const dict = [];
  for (let i = start + 1; i < lines.length; i++) {
    const m = lines[i].match(/^\s*- (.*)$/) ?? (lines[i].match(/^\s*-$/) ? [null, ''] : null);
    if (!m) break;
    let v = m[1];
    if (v.startsWith("'") && v.endsWith("'") && v.length >= 2) v = v.slice(1, -1).replace(/''/g, "'");
    else if (v.startsWith('"') && v.endsWith('"') && v.length >= 2) v = JSON.parse(v);
    dict.push(v);
  }
  return dict;
}

async function load(detRepo, recRepo, id) {
  const options = { executionProviders: ['wasm'], graphOptimizationLevel: 'all', logSeverityLevel: 3 };
  const text = async (url) => new TextDecoder().decode(await download(url, id));
  if (det?.repo !== detRepo) {
    const [model, yml] = await Promise.all([download(HF(detRepo, 'inference.onnx'), id), text(HF(detRepo, 'inference.yml'))]);
    det = {
      repo: detRepo,
      session: await ort.InferenceSession.create(model, options),
      thresh: yamlNumber(yml, 'thresh', 0.3),
      boxThresh: yamlNumber(yml, 'box_thresh', 0.6),
      unclip: yamlNumber(yml, 'unclip_ratio', 1.5),
    };
  }
  if (rec?.repo !== recRepo) {
    const [model, yml] = await Promise.all([download(HF(recRepo, 'inference.onnx'), id), text(HF(recRepo, 'inference.yml'))]);
    rec = {
      repo: recRepo,
      session: await ort.InferenceSession.create(model, options),
      dict: parseDict(yml),
      // PaddleOCR's Arabic model reads right-to-left text in visual order.
      reverse: /arabic/i.test(recRepo),
    };
  }
}

// ---------- detection (DBNet) ----------
async function detect(src, W, H, maxSide) {
  let s = Math.min(1, maxSide / Math.max(W, H));
  if (Math.max(W, H) * s < 320) s = 320 / Math.max(W, H); // small crops: enlarge a bit
  const dw = Math.max(32, Math.round((W * s) / 32) * 32);
  const dh = Math.max(32, Math.round((H * s) / 32) * 32);
  const canvas = new OffscreenCanvas(dw, dh);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(src, 0, 0, dw, dh);
  const px = ctx.getImageData(0, 0, dw, dh).data;
  const n = dw * dh;
  const input = new Float32Array(3 * n);
  for (let i = 0; i < n; i++) {
    const j = i * 4;
    // BGR order with ImageNet statistics, as PaddleOCR trains it.
    input[i] = (px[j + 2] / 255 - 0.485) / 0.229;
    input[n + i] = (px[j + 1] / 255 - 0.456) / 0.224;
    input[2 * n + i] = (px[j] / 255 - 0.406) / 0.225;
  }
  const out = await det.session.run({ [det.session.inputNames[0]]: new ort.Tensor('float32', input, [1, 3, dh, dw]) });
  return dbBoxes(out[det.session.outputNames[0]].data, dw, dh, W / dw, H / dh, W, H);
}

/** Probability map -> axis-aligned text boxes (connected components, scored, unclipped). */
function dbBoxes(prob, w, h, sx, sy, W, H) {
  const { thresh, boxThresh, unclip } = det;
  const n = w * h;
  const seen = new Uint8Array(n);
  const stack = new Int32Array(n);
  const boxes = [];
  for (let i = 0; i < n; i++) {
    if (seen[i] || prob[i] <= thresh) continue;
    let sp = 0, x0 = w, y0 = h, x1 = 0, y1 = 0, sum = 0, count = 0;
    seen[i] = 1;
    stack[sp++] = i;
    while (sp) {
      const p = stack[--sp];
      const x = p % w, y = (p / w) | 0;
      sum += prob[p];
      count++;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
      if (x > 0 && !seen[p - 1] && prob[p - 1] > thresh) { seen[p - 1] = 1; stack[sp++] = p - 1; }
      if (x < w - 1 && !seen[p + 1] && prob[p + 1] > thresh) { seen[p + 1] = 1; stack[sp++] = p + 1; }
      if (y > 0 && !seen[p - w] && prob[p - w] > thresh) { seen[p - w] = 1; stack[sp++] = p - w; }
      if (y < h - 1 && !seen[p + w] && prob[p + w] > thresh) { seen[p + w] = 1; stack[sp++] = p + w; }
    }
    const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
    if (Math.min(bw, bh) < 3 || sum / count < boxThresh) continue;
    // DBNet predicts shrunk text kernels: grow them back (area * ratio / perimeter).
    const d = (bw * bh * unclip) / (2 * (bw + bh));
    boxes.push({
      x0: Math.max(0, (x0 - d) * sx), y0: Math.max(0, (y0 - d) * sy),
      x1: Math.min(W, (x1 + 1 + d) * sx), y1: Math.min(H, (y1 + 1 + d) * sy),
    });
  }
  return boxes;
}

// ---------- recognition (CTC) ----------
const strip = new OffscreenCanvas(3200, REC_H);
const stripCtx = strip.getContext('2d', { willReadFrequently: true });

/** Draws one text box into `input` (batch slot k) as a 48 px high strip, BGR, [-1, 1]. */
function fillCrop(input, k, width, src, it) {
  const { b, vertical, rw } = it;
  stripCtx.setTransform(1, 0, 0, 1, 0, 0);
  stripCtx.clearRect(0, 0, strip.width, REC_H);
  if (vertical) {
    // Rotate a tall column 90° counter-clockwise, as PaddleOCR does, so it reads left to right.
    stripCtx.setTransform(0, -1, 1, 0, 0, REC_H);
    stripCtx.drawImage(src, b.x0, b.y0, b.x1 - b.x0, b.y1 - b.y0, 0, 0, REC_H, rw);
    stripCtx.setTransform(1, 0, 0, 1, 0, 0);
  } else {
    stripCtx.drawImage(src, b.x0, b.y0, b.x1 - b.x0, b.y1 - b.y0, 0, 0, rw, REC_H);
  }
  const px = stripCtx.getImageData(0, 0, rw, REC_H).data;
  const plane = REC_H * width;
  const base = k * 3 * plane;
  for (let y = 0; y < REC_H; y++) {
    for (let x = 0; x < rw; x++) {
      const j = (y * rw + x) * 4;
      const o = base + y * width + x;
      input[o] = px[j + 2] / 127.5 - 1;
      input[o + plane] = px[j + 1] / 127.5 - 1;
      input[o + 2 * plane] = px[j] / 127.5 - 1;
    }
  }
}

function reverseRtl(text) {
  const parts = [];
  let run = '';
  for (const c of text) {
    if (/[a-zA-Z0-9 :*./%+-]/.test(c)) run += c;
    else {
      if (run) parts.push(run);
      parts.push(c);
      run = '';
    }
  }
  if (run) parts.push(run);
  return parts.reverse().join('');
}

/** Greedy CTC decode of one batch slot, with each character's position along the line. */
function decode(data, k, T, C, it, width, probs) {
  const { dict } = rec;
  const chars = [];
  let prev = 0;
  for (let t = 0; t < T; t++) {
    const o = (k * T + t) * C;
    let best = 0, bv = -Infinity;
    for (let c = 0; c < C; c++) {
      if (data[o + c] > bv) { bv = data[o + c]; best = c; }
    }
    let p = bv;
    if (!probs) { // logits: softmax of the winner
      let sum = 0;
      for (let c = 0; c < C; c++) sum += Math.exp(data[o + c] - bv);
      p = 1 / sum;
    }
    if (best !== 0 && best !== prev) {
      const ch = best - 1 < dict.length ? dict[best - 1] : ' ';
      chars.push({ ch, p, pos: ((t + 0.5) * width) / T });
    }
    prev = best;
  }
  const kept = chars.filter((c) => c.ch.trim());
  if (!kept.length) return null;

  const { b, vertical, rw } = it;
  const bw = b.x1 - b.x0, bh = b.y1 - b.y0;
  const conf = (kept.reduce((s, c) => s + c.p, 0) / kept.length) * 100;
  let text = chars.map((c) => c.ch).join('').replace(/\s+/g, ' ').trim();
  if (rec.reverse) text = reverseRtl(text);
  const bbox = { ...b };
  if (vertical || rec.reverse) {
    return { bbox, text, confidence: conf, vertical, words: [{ text, bbox, confidence: conf }] };
  }

  // Words from spaces, separators and wide gaps, positioned along the line.
  const toX = (pos) => b.x0 + (Math.min(pos, rw) * bw) / rw;
  const steps = kept.slice(1).map((c, i) => toX(c.pos) - toX(kept[i].pos)).sort((p, q) => p - q);
  const half = (steps.length ? steps[steps.length >> 1] : bh * 0.6) / 2;
  const words = [];
  let cur = null;
  const flush = () => {
    if (!cur) return;
    words.push({
      text: cur.text,
      confidence: (cur.p / cur.text.length) * 100,
      bbox: { x0: Math.max(b.x0, cur.x0 - half), y0: b.y0, x1: Math.min(b.x1, cur.x1 + half), y1: b.y1 },
    });
    cur = null;
  };
  for (const c of chars) {
    if (!c.ch.trim()) { flush(); continue; }
    const x = toX(c.pos);
    if (SEPARATORS.has(c.ch)) {
      flush();
      words.push({ text: c.ch, confidence: c.p * 100, bbox: { x0: x - half, y0: b.y0, x1: x + half, y1: b.y1 } });
      continue;
    }
    if (cur && x - cur.x1 > bh * 1.1) flush();
    if (!cur) cur = { text: '', p: 0, x0: x, x1: x };
    cur.text += c.ch;
    cur.p += c.p;
    cur.x1 = x;
  }
  flush();
  return { bbox, text, confidence: conf, vertical: false, words };
}

async function readLines(src, boxes, allowVertical) {
  const items = boxes.map((b) => {
    const bw = b.x1 - b.x0, bh = b.y1 - b.y0;
    const vertical = allowVertical && bh / bw >= 1.5;
    const ratio = vertical ? bh / bw : bw / bh;
    return { b, vertical, rw: Math.max(8, Math.min(3200, Math.ceil(REC_H * ratio))) };
  }).sort((p, q) => p.rw - q.rw);
  const lines = [];
  const inName = rec.session.inputNames[0];
  const outName = rec.session.outputNames[0];
  for (let i = 0; i < items.length; i += BATCH) {
    const batch = items.slice(i, i + BATCH);
    const width = Math.max(320, ...batch.map((it) => it.rw));
    const input = new Float32Array(batch.length * 3 * REC_H * width); // zeros = right padding
    batch.forEach((it, k) => fillCrop(input, k, width, src, it));
    const out = await rec.session.run({ [inName]: new ort.Tensor('float32', input, [batch.length, 3, REC_H, width]) });
    const t = out[outName];
    const [, T, C] = t.dims;
    let rowSum = 0;
    for (let c = 0; c < C; c++) rowSum += t.data[c];
    const probs = Math.abs(rowSum - 1) < 0.05 && t.data[0] >= 0;
    batch.forEach((it, k) => {
      const line = decode(t.data, k, T, C, it, width, probs);
      if (line) lines.push(line);
    });
  }
  return lines;
}

async function recognize(bitmap, { maxSide = 1600, vertical: allowVertical = false }) {
  if (!det || !rec) throw new Error('OCR models not loaded');
  const W = bitmap.width, H = bitmap.height;
  const src = new OffscreenCanvas(W, H);
  src.getContext('2d').drawImage(bitmap, 0, 0);
  bitmap.close();
  const boxes = await detect(src, W, H, maxSide);
  const lines = boxes.length ? await readLines(src, boxes, allowVertical) : [];
  lines.sort((p, q) => p.bbox.y0 - q.bbox.y0 || p.bbox.x0 - q.bbox.x0);
  return { blocks: [{ paragraphs: [{ lines }] }] };
}
