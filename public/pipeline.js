// The read -> translate steps shared by the app page and the bookmarklet's engine
// frame. Nothing in here touches page UI: callers pass what they need and get
// plain data back, so the same code runs in either place.
import { LANGS, fromLangTag } from './languages.js';
import { getDetector, getTranslator } from './translator.js';
import { bubbleGroups, extractGroups, getOcr } from './ocr.js';
import { isBlank, planGroup, sampleColors } from './paint.js';
import { bubbleContains, bubbleCrop, bubbleSafeCuts, detectBubbles } from './bubbles.js';

// Phones and low-memory devices get a lighter setup: smaller look-ahead, smaller OCR
// models, and the models are unloaded as soon as a page is finished.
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
export function planTiles(bubbles, h, k, sparse, first = 0, focus = null) {
  const n = Math.ceil(h / Math.round((sparse ? 1400 : 1000) * k));
  const step = h / n;
  let cuts = bubbleSafeCuts(bubbles, h, Math.ceil(step));
  // `focus`: [top, bottom] of the part of the page the visitor is looking at (px).
  const f0 = focus ? Math.min(h, Math.max(0, focus[0])) : 0;
  const f1 = focus ? Math.min(h, Math.max(f0, focus[1])) : 0;
  // `first`: a shorter first tile (px) where the reader is, so the first lines are read and shown sooner.
  if (first) {
    const fine = bubbleSafeCuts(bubbles, h, Math.round(first));
    const i = Math.max(0, fine.findLastIndex((c) => c <= f0));
    const a = fine[i];
    const b = fine[i + 1] ?? h;
    const c = cuts.findLastIndex((x) => x <= f0);
    if ((cuts[c + 1] ?? h) - cuts[c] > (b - a) * 1.6) {
      const keep = cuts.filter((x) => x === 0 || x === h || (Math.abs(x - a) > step * 0.4 && Math.abs(x - b) > step * 0.4));
      cuts = [...new Set([...keep, a, b])].sort((p, q) => p - q);
    }
  }
  const pad = Math.round(80 * k);
  const tiles = [];
  for (let i = 0; i < cuts.length - 1; i++) {
    if (cuts[i + 1] > cuts[i]) tiles.push({ y: cuts[i], h: cuts[i + 1] - cuts[i], pad });
  }
  if (focus) {
    // The tile the reader is on first, then the ones nearest to the screen.
    const gap = (t) => Math.max(0, t.y - f1, f0 - (t.y + t.h));
    const at = (t) => (t.y <= f0 && f0 < t.y + t.h ? 0 : 1);
    tiles.sort((p, q) => at(p) - at(q) || gap(p) - gap(q) || p.y - q.y);
  }
  return tiles;
}

// ---------- OCR of one tile ----------
const canvas = document.createElement('canvas');
const ctx = canvas.getContext('2d', { willReadFrequently: true });

/**
 * Reads the text of one tile and plans how to cover it (see paint.js planGroup).
 * job = { ocr, src, tgt, sparse, stale() }; pg = { img, w, h, k, bubbles }; t = { y, h, pad }.
 */
export async function readTile(job, pg, t) {
  const { ocr, src, tgt, sparse, stale } = job;
  const top = Math.max(0, t.y - t.pad);
  const bottom = Math.min(pg.h, t.y + t.h + t.pad);
  canvas.width = pg.w;
  canvas.height = bottom - top;
  ctx.drawImage(pg.img, 0, top, pg.w, bottom - top, 0, 0, pg.w, bottom - top);
  const pixels = ctx.getImageData(0, 0, pg.w, bottom - top);
  if (isBlank(pixels)) return [];
  const lines = await ocr.recognize(canvas);
  if (stale()) return [];
  const plan = (list) => list
    .sort((a, b) => a.lines[0].y0 - b.lines[0].y0 || a.lines[0].x0 - b.lines[0].x0)
    .map((g) => planGroup(g, sampleColors(pixels, top, g.lines, Math.round(3 * pg.k)), pg.k, !!LANGS[tgt].rtl));
  // A line belongs to the tile whose core [y, y + h) holds its centre; the padding
  // only makes sure lines crossing a tile edge are read whole.
  const groups = extractGroups(lines, top, t.y, t.y + t.h, LANGS[src], { sparse, bubbles: pg.bubbles });
  if (!sparse) return plan(groups);
  if (job.onPlans) {
    // Hand over what the page pass found at once, and the rest as each bubble is read.
    job.onPlans(plan(groups));
    await readMissedBubbles(job, pg, t, groups, (fresh) => job.onPlans(plan(fresh)));
    return [];
  }
  await readMissedBubbles(job, pg, t, groups, (fresh) => groups.push(...fresh));
  return stale() ? [] : plan(groups);
}

// Speech bubbles the page-wide pass found nothing in get an OCR pass of their own: cropped,
// cleaned of the artwork around them and enlarged, comic lettering reads far better.
async function readMissedBubbles({ ocr, src, stale }, pg, t, groups, onFresh) {
  const found = [...groups];
  for (const bb of pg.bubbles?.list ?? []) {
    const cy = (bb.y0 + bb.y1) / 2;
    if (!bb.text || cy < t.y || cy >= t.y + t.h) continue;
    if (stale()) break;
    // Lines the page-wide pass failed to place in the bubble count as well.
    if (found.some((g) => g.bubble?.root === bb
      || (!g.bubble && g.lines.every((l) => bubbleContains(bb, (l.x0 + l.x1) / 2, (l.y0 + l.y1) / 2))))) continue;
    const crop = bubbleCrop(pg.img, bb);
    const lines = await ocr.recognize(crop.canvas);
    if (stale()) break;
    const fresh = bubbleGroups(lines, crop, bb, LANGS[src]);
    if (fresh.length) onFresh(fresh);
  }
}

// ---------- translation of one block ----------
// Small MT models sometimes loop ("R//////…"): collapse runs (not digits: 10000) and cap the length.
export function cleanOutput(out, src, lang) {
  let t = out.replace(/(\P{N})\1{3,}/gu, '$1$1$1').replace(/(\b\S+\b)( \1\b){2,}/giu, '$1').trim();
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
    // Nothing to translate in "!!", "…", a page number or a lone sign: no model call.
    const already = !/\p{L}/u.test(text) || (detect && text.length >= 20 && fromLangTag(await detect(text).catch(() => null)) === tgt);
    out = already ? '' : cleanOutput(String((await translator.translate(text)) ?? ''), text, LANGS[src]);
    memo.set(text, out);
  }
  return out;
}

// ---------- engines ----------
/**
 * Translator + OCR engine + language detector, or null when `stale()` turns true.
 * `askTap(label)` is called when Chrome wants a tap before it downloads a language
 * pack for its built-in translator; it resolves 'skip' to do without.
 */
export async function loadEngines({ src, tgt, model, pending = null, parallel = false, stale, askTap, onPhase, onProgress }) {
  let translator = null;
  // `parallel`: the OCR engine downloads and starts while the translator loads (or waits for a tap).
  let ocrLoading = null;
  if (parallel) {
    ocrLoading = getOcr(LANGS[src], { lite: LOW_END, onProgress });
    ocrLoading.catch(() => {});
  }
  let taps = 0;
  while (!translator) {
    try {
      translator = await (pending ?? getTranslator(src, tgt, model, onProgress));
    } catch (e) {
      pending = null;
      // Two taps that still do not allow it: e.g. the frame may not use the API.
      if (e?.name !== 'NotAllowedError' || taps++ >= 2) throw e;
      const answer = await askTap(`Download ${LANGS[src].name} → ${LANGS[tgt].name}`);
      if (answer === 'skip') throw new Error("Can't translate here without Chrome's language pack.");
    }
    if (stale()) return null;
  }
  // The first call of a local model pays for compiling it: do that now, while the OCR engine loads.
  if (/PLaMo/.test(translator.name)) translator.translate('a').catch(() => {});
  onPhase?.('Loading OCR…');
  const ocr = await (ocrLoading ?? getOcr(LANGS[src], { lite: LOW_END, onProgress }));
  const detect = await getDetector();
  return stale() ? null : { translator, ocr, detect };
}
