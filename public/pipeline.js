// The read -> translate steps shared by the app page and the bookmarklet's engine
// frame. Nothing in here touches page UI: callers pass what they need and get
// plain data back, so the same code runs in either place.
import { LANGS, fromLangTag } from './languages.js';
import { getDetector, getTranslator } from './translator.js';
import { bubbleGroups, extractGroups, getOcr } from './ocr.js';
import { isBlank, planGroup, sampleColors } from './paint.js';
import { bubbleContains, bubbleCrop, bubbleSafeCuts, detectBubbles } from './bubbles.js';

// Phones and low-memory devices get a lighter setup: smaller look-ahead, no
// 900 MB model, and the OCR engine is unloaded as soon as a page is finished.
export const IS_PHONE = matchMedia('(pointer: coarse)').matches && Math.min(screen.width, screen.height) < 820;
export const LOW_END = IS_PHONE || (navigator.deviceMemory ?? 8) <= 4;

/** True when this browser hands back altered pixels (fingerprinting protection): OCR would read noise. */
export function canvasAltered() {
  try {
    const c = Object.assign(document.createElement('canvas'), { width: 4, height: 4 });
    const x = c.getContext('2d', { willReadFrequently: true });
    x.fillStyle = 'rgb(37,201,119)';
    x.fillRect(0, 0, 4, 4);
    const d = x.getImageData(0, 0, 4, 4).data;
    return d[0] !== 37 || d[1] !== 201 || d[2] !== 119 || d[3] !== 255;
  } catch {
    return true;
  }
}

// ---------- speech bubbles, found in a worker ----------
let bubbleWorker = null;
let bubbleWorkerBroken = false;
let bubbleSeq = 0;
const bubbleJobs = new Map();

function getBubbleWorker() {
  if (bubbleWorker) return bubbleWorker;
  bubbleWorker = new Worker(new URL('./bubble-worker.js', import.meta.url), { type: 'module' });
  bubbleWorker.onmessage = ({ data }) => {
    const job = bubbleJobs.get(data.id);
    bubbleJobs.delete(data.id);
    if (data.error) job?.reject(new Error(data.error));
    else job?.resolve(data.result);
  };
  bubbleWorker.onerror = (e) => {
    bubbleWorkerBroken = true; // e.g. no module workers: detect on the main thread from now on
    for (const job of bubbleJobs.values()) job.reject(new Error(e.message || 'Bubble worker failed'));
    bubbleJobs.clear();
    bubbleWorker = null;
  };
  return bubbleWorker;
}

/** Speech bubbles of a page image ({ s, w, h, map, list }), or null. */
export async function findBubbles(img) {
  if (!bubbleWorkerBroken) {
    try {
      const bitmap = await createImageBitmap(img);
      const id = ++bubbleSeq;
      return await new Promise((resolve, reject) => {
        bubbleJobs.set(id, { resolve, reject });
        getBubbleWorker().postMessage({ id, bitmap }, [bitmap]);
      });
    } catch (e) {
      console.warn('Bubble detection in a worker failed, using the main thread', e);
    }
  }
  try { return detectBubbles(img); } catch { return null; }
}

/** The tiles to read a page in: bands of the page that never cut through a bubble. */
export function planTiles(bubbles, h, k, sparse, first = 0) {
  const n = Math.ceil(h / Math.round((sparse ? 1400 : 1000) * k));
  let cuts = bubbleSafeCuts(bubbles, h, Math.ceil(h / n));
  // `first`: a shorter first tile (px), so the first lines are read and shown sooner.
  if (first && cuts[1] > first * 1.6) {
    const [, cut] = bubbleSafeCuts(bubbles, h, Math.round(first));
    if (cut > 0 && cut < cuts[1] * 0.75) cuts = [0, cut, ...cuts.slice(1, -1).filter((c) => c - cut > (h / n) * 0.4), cuts.at(-1)];
  }
  const pad = Math.round(80 * k);
  const tiles = [];
  for (let i = 0; i < cuts.length - 1; i++) {
    if (cuts[i + 1] > cuts[i]) tiles.push({ y: cuts[i], h: cuts[i + 1] - cuts[i], pad });
  }
  return tiles;
}

// ---------- OCR of one tile ----------
const canvas = document.createElement('canvas');
const ctx = canvas.getContext('2d', { willReadFrequently: true });

/**
 * Reads the text of one tile and plans how to cover it (see paint.js planGroup).
 * job = { ocr, src, tgt, sparse, stale() }; pg = { img, w, h, k, bubbles }; t = { y, h, pad }.
 * `onScan` runs once the tile is known to hold something worth reading.
 */
export async function readTile(job, pg, t, onScan) {
  const { ocr, src, tgt, sparse, stale } = job;
  const top = Math.max(0, t.y - t.pad);
  const bottom = Math.min(pg.h, t.y + t.h + t.pad);
  canvas.width = pg.w;
  canvas.height = bottom - top;
  ctx.drawImage(pg.img, 0, top, pg.w, bottom - top, 0, 0, pg.w, bottom - top);
  const pixels = ctx.getImageData(0, 0, pg.w, bottom - top);
  if (isBlank(pixels)) return [];
  onScan?.();
  // Low-resolution images (manga pages, photos) have text too small for Tesseract:
  // read them at 2x.
  const up = sparse && pg.k < 1.5 && ocr.upscaleSmall ? 2 : 1;
  if (up > 1) {
    canvas.width = pg.w * up;
    canvas.height = (bottom - top) * up;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(pg.img, 0, top, pg.w, bottom - top, 0, 0, canvas.width, canvas.height);
  }
  const { data } = await ocr.recognize(canvas);
  if (stale()) return [];
  const plan = (list) => list
    .sort((a, b) => a.lines[0].y0 - b.lines[0].y0 || a.lines[0].x0 - b.lines[0].x0)
    .map((g) => planGroup(g, sampleColors(pixels, top, g.lines, Math.round(3 * pg.k)), pg.k, !!LANGS[tgt].rtl));
  // A line belongs to the tile whose core [y, y + h) holds its centre; the padding
  // only makes sure lines crossing a tile edge are read whole.
  let groups = extractGroups(data, top, t.y, t.y + t.h, LANGS[src], { scale: up, sparse, bubbles: pg.bubbles });
  if (sparse && ocr.rereadBubbles === 'missing' && job.onPlans) {
    // The bubble passes only add groups here (they skip bubbles the page pass read), so
    // what the page pass found can be handed over at once and the rest as each bubble is read.
    job.onPlans(plan(groups));
    await rereadBubbles(job, pg, t, groups, (fresh) => job.onPlans(plan(fresh)));
    return [];
  }
  if (sparse) groups = await rereadBubbles(job, pg, t, groups);
  if (stale()) return [];
  return plan(groups);
}

// Each speech bubble gets an OCR pass of its own: cropped, cleaned of the artwork
// around it and enlarged, comic lettering reads far better than in the full page.
async function rereadBubbles({ ocr, src, stale }, pg, t, groups, onFresh = null) {
  const score = (list) => list.reduce((sum, g) => sum + g.score, 0);
  for (const bb of pg.bubbles?.list ?? []) {
    const cy = (bb.y0 + bb.y1) / 2;
    if (!bb.text || cy < t.y || cy >= t.y + t.h) continue;
    if (stale()) break;
    // What the page-wide pass found here (lines it failed to place in the bubble included).
    const old = groups.filter((g) => g.bubble?.root === bb
      || (!g.bubble && g.lines.every((l) => bubbleContains(bb, (l.x0 + l.x1) / 2, (l.y0 + l.y1) / 2))));
    if (ocr.rereadBubbles === 'missing' && old.length) continue;
    const crop = bubbleCrop(pg.img, bb, old.length ? Math.max(...old.map((g) => g.lineH)) : 0);
    const { data } = await ocr.recognize(crop.canvas);
    if (stale()) break;
    const fresh = bubbleGroups(data, crop, bb, LANGS[src]);
    if (score(fresh) > score(old)) {
      groups = groups.filter((g) => !old.includes(g)).concat(fresh);
      if (!old.length) onFresh?.(fresh);
    }
  }
  return groups;
}

// ---------- translation of one block ----------
// Small MT models sometimes loop ("R//////…"): collapse runs and cap the length.
export function cleanOutput(out, src, lang) {
  let t = out.replace(/(.)\1{3,}/gu, '$1$1$1').replace(/(\b\S+\b)( \1\b){2,}/giu, '$1').trim();
  // English runs 3-5x longer than Chinese/Japanese in characters.
  const max = Math.max(60, src.length * (lang?.dense ? 10 : 4));
  if (t.length > max) t = `${t.slice(0, max).replace(/\s+\S*$/, '')}…`;
  return t;
}

/**
 * The translation of a block ('' when it is already in the target language).
 * job = { translator, detect, memo, src, tgt }; `memo` is a Map shared across blocks.
 */
export async function translateText({ translator, detect, memo, src, tgt }, text) {
  let out = memo.get(text);
  if (out === undefined) {
    const already = detect && text.length >= 20 && fromLangTag(await detect(text).catch(() => null)) === tgt;
    out = already ? '' : cleanOutput(String((await translator.translate(text)) ?? ''), text, LANGS[src]);
    memo.set(text, out);
  }
  return out;
}

// ---------- engines ----------
/**
 * Translator + OCR engine + language detector, or null when `stale()` turns true.
 * `askTap(label)` is called when Chrome wants a tap before it downloads a language
 * pack; it resolves 'skip' to use the Opus-MT model instead.
 */
export async function loadEngines({ src, tgt, model, sparse, pending = null, parallel = false, stale, askTap, onPhase, onProgress }) {
  let translator = null;
  // `parallel`: the OCR engine downloads and starts while the translator loads (or waits for a tap).
  let ocrLoading = null;
  if (parallel) {
    ocrLoading = getOcr(LANGS[src], { sparse, lite: LOW_END, onProgress });
    ocrLoading.catch(() => {});
  }
  let taps = 0;
  while (!translator) {
    try {
      translator = await (pending ?? getTranslator(src, tgt, taps > 1 ? 'opus' : model, onProgress));
    } catch (e) {
      pending = null;
      if (e?.name !== 'NotAllowedError') throw e;
      // Two taps that still do not allow it (e.g. the frame may not use the API): use the local model.
      if (taps++ < 2) {
        const answer = await askTap(`Download ${LANGS[src].name} → ${LANGS[tgt].name}`);
        if (answer === 'skip') taps = 3;
      }
    }
    if (stale()) return null;
  }
  onPhase?.('Loading OCR…');
  const ocr = await (ocrLoading ?? getOcr(LANGS[src], { sparse, lite: LOW_END, onProgress }));
  const detect = await getDetector();
  return stale() ? null : { translator, ocr, detect };
}
