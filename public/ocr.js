// OCR engines, and the geometry that turns their raw lines into translatable blocks.
//  - PaddleOCR (PP-OCRv6, plus PP-OCRv5 models for Korean, Cyrillic, Arabic, Hindi
//    and Thai) on ONNX Runtime Web: faster and far more accurate, especially on
//    stylised lettering; used for every language it covers.
//  - Tesseract.js: fallback for the rest (Vietnamese — no PaddleOCR model has its
//    tone marks) and if PaddleOCR can't start.
// Both return Tesseract's block/paragraph/line/word shape.
import { bubbleAt, bubbleParts, partIndexAt, splitBubble } from './bubbles.js';
import { HF, OCR_CACHE, bridgeCaches, cachedAll } from "./modelcache.js";

const PADDLE = 'PaddlePaddle/';
let tess = null; // { worker, lang, psm }
let paddle = null; // { worker, pending, seq }
let logger = null;

export const setOcrLogger = (fn) => { logger = fn; };

/** PaddleOCR models for a language, or null. `lite` picks the phone-sized ones. */
function paddleModels(lang, lite) {
  if (!lang.paddle) return null;
  const detSize = lite ? 'tiny' : 'small';
  const det = `${PADDLE}PP-OCRv6_${detSize}_det_onnx`;
  if (lang.paddle !== 'v6') {
    return { det, rec: `${PADDLE}${lang.paddle}_PP-OCRv5_mobile_rec_onnx`, name: `PaddleOCR PP-OCRv6 ${detSize} + ${lang.paddle} PP-OCRv5` };
  }
  const recSize = lite && !lang.paddleNoTiny ? 'tiny' : 'small'; // tiny has no Japanese
  return { det, rec: `${PADDLE}PP-OCRv6_${recSize}_rec_onnx`, name: `PaddleOCR PP-OCRv6 ${recSize}` };
}

function paddleCall(msg, transfer = [], onProgress) {
  if (!paddle) return Promise.reject(new Error('OCR engine was released'));
  const id = ++paddle.seq;
  return new Promise((resolve, reject) => {
    paddle.pending.set(id, { resolve, reject, onProgress });
    paddle.worker.postMessage({ ...msg, id }, transfer);
  });
}

async function paddleEngine(models, lang, lite, onProgress) {
  if (!paddle) {
    const worker = new Worker(new URL('./paddle-worker.js', import.meta.url), { type: 'module' });
    bridgeCaches(worker); // models shared across sites, when the browser allows it
    const state = { worker, pending: new Map(), seq: 0 };
    worker.onmessage = ({ data }) => {
      const p = state.pending.get(data.id);
      if (!p) return;
      if (data.type === 'progress') return p.onProgress?.(data);
      state.pending.delete(data.id);
      if (data.error) p.reject(new Error(data.error));
      else p.resolve(data.result);
    };
    worker.onerror = (e) => {
      for (const p of state.pending.values()) p.reject(new Error(e.message || 'OCR worker failed to start'));
      state.pending.clear();
      if (paddle === state) paddle = null;
    };
    paddle = state;
  }
  const files = new Map();
  await paddleCall({ type: 'load', det: models.det, rec: models.rec }, [], (p) => {
    if (!p.total) return;
    files.set(p.file, [p.loaded, p.total]);
    let loaded = 0, total = 0;
    for (const [l, t] of files.values()) { loaded += l; total += t; }
    onProgress?.({ label: `Downloading OCR models (${models.name})`, progress: loaded / total, loaded, total });
  });
  const opts = { maxSide: lite ? 1280 : 1600, vertical: !!lang.cjk };
  return {
    name: models.name,
    upscaleSmall: false,      // its recogniser normalises every line to 48 px anyway
    rereadBubbles: 'missing', // its page-wide pass already reads bubbles well
    async recognize(canvas) {
      const bitmap = await createImageBitmap(canvas);
      return { data: await paddleCall({ type: 'recognize', bitmap, opts }, [bitmap]) };
    },
  };
}

let tessScript = null;
// Loaded only when a language actually needs it (saves a download on phones).
function loadTesseract() {
  if (globalThis.Tesseract) return Promise.resolve();
  tessScript ??= new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js';
    s.onload = resolve;
    s.onerror = () => {
      tessScript = null;
      reject(new Error('Tesseract.js failed to load — check your connection or ad blocker.'));
    };
    document.head.append(s);
  });
  return tessScript;
}

async function tesseractEngine(lang, sparse) {
  await loadTesseract();
  if (!tess || tess.lang !== lang) {
    await releaseTesseract();
    tess = { worker: await Tesseract.createWorker(lang, 1, { logger: (m) => logger?.(m) }), lang, psm: '' };
  }
  // PSM 11 ("sparse text") finds scattered speech bubbles that page layout mode (3) skips.
  const psm = sparse ? Tesseract.PSM.SPARSE_TEXT : Tesseract.PSM.AUTO;
  if (tess.psm !== psm) {
    await tess.worker.setParameters({ tessedit_pageseg_mode: psm });
    tess.psm = psm;
  }
  const { worker } = tess;
  return {
    name: `Tesseract ${lang}`,
    upscaleSmall: true,      // small text reads much better at 2x
    rereadBubbles: 'always', // comic lettering reads far better cropped and enlarged
    recognize: (canvas) => worker.recognize(canvas, {}, { blocks: true, text: false }),
  };
}

/**
 * The OCR engine for a language (entry of LANGS).
 * @param {{ sparse?: boolean, lite?: boolean, onProgress?: (p: {label: string, progress: number}) => void }} opts
 */
export async function getOcr(lang, { sparse = false, lite = false, onProgress } = {}) {
  const models = paddleModels(lang, lite);
  if (models) {
    try {
      return await paddleEngine(models, lang, lite, onProgress);
    } catch (e) {
      console.warn('PaddleOCR unavailable, falling back to Tesseract', e);
      await releasePaddle();
    }
  }
  return tesseractEngine(lang.tess, sparse);
}

async function releaseTesseract() {
  const t = tess;
  tess = null;
  await t?.worker.terminate().catch(() => {});
}

async function releasePaddle() {
  const p = paddle;
  paddle = null;
  if (!p) return;
  for (const q of p.pending.values()) q.reject(new Error('OCR engine was released'));
  p.worker.terminate();
}

/** Frees the OCR engines' memory — used on phones once a page is done. */
export async function releaseOcr() {
  await Promise.all([releaseTesseract(), releasePaddle()]);
}

const CJK_CLASS = '[\\p{scx=Han}\\p{scx=Hira}\\p{scx=Kana}\\u3000-\\u303f\\uff00-\\uffef]';
const CJK_CHAR = new RegExp(CJK_CLASS, 'u');
const CJK_GAP = new RegExp(`(${CJK_CLASS})\\s+(?=${CJK_CLASS})`, 'gu');
const LETTERS = /\p{L}/gu;
const SEPARATOR = /^[|¦[\]<>»«›‹•·・*=_~〈〉＜＞]+$/u;
const FOREIGN_CJK = /[\p{scx=Han}\p{scx=Hira}\p{scx=Kana}]/gu;

/**
 * Turn Tesseract output into text blocks whose line centres lie in [coreTop, coreBottom).
 * Returns [{ text, lines: [{x0,y0,x1,y1}], lineH, caps, align }].
 */
export function extractGroups(data, offsetY, coreTop, coreBottom, lang, { scale = 1, sparse = false, bubbles = null } = {}) {
  const sb = (b) => (scale === 1 ? b : { x0: b.x0 / scale, y0: b.y0 / scale, x1: b.x1 / scale, y1: b.y1 / scale });
  // Tesseract's paragraph detection is unreliable on web layouts and comics (it
  // often makes every line its own paragraph), so regroup all line pieces by geometry.
  const segs = [];
  for (const block of data.blocks ?? []) {
    for (const para of block.paragraphs ?? []) {
      for (const line of para.lines ?? []) {
        const b = sb(line.bbox);
        const cy = offsetY + (b.y0 + b.y1) / 2;
        if (cy < coreTop || cy >= coreBottom || b.y1 - b.y0 < 5) continue;
        // Text inside a speech bubble is almost certainly real: accept lower confidence there.
        const inBubble = bubbles && bubbleAt(bubbles, { x0: b.x0, y0: b.y0 + offsetY, x1: b.x1, y1: b.y1 + offsetY });
        if (line.confidence < (inBubble ? 25 : 40)) continue;
        for (const seg of lineSegments(line, b, sb, offsetY, lang)) {
          if (!seg.text.match(LETTERS)) continue;
          seg.bubble = bubbles ? bubbleAt(bubbles, seg.box) : null;
          if (seg.conf >= (seg.bubble ? 30 : 45)) segs.push(seg);
        }
      }
    }
  }
  segs.sort((a, b) => a.box.y0 - b.box.y0 || a.box.x0 - b.box.x0);
  if (lang.cjk) markRuby(segs);

  const groups = [];
  const byBubble = new Map();
  const columns = [];
  const owner = new Map(); // seg -> raw group, to attach furigana afterwards
  for (const seg of segs) {
    if (seg.rubyOf) continue;
    if (seg.bubble) {
      if (!byBubble.has(seg.bubble)) byBubble.set(seg.bubble, []);
      byBubble.get(seg.bubble).push(seg);
      continue;
    }
    if (seg.vertical) { columns.push(seg); continue; }
    let g = groups.find((o) => !o.closed && !o.bubble && continuesGroup(o, seg, lang));
    if (g) g.lines.push(seg);
    else groups.push((g = { lines: [seg] }));
    owner.set(seg, g);
    // A group can't continue past a line that landed in another group below it.
    for (const o of groups) if (o !== g && !o.closed && !o.bubble && xOverlap(o.lines.at(-1).box, seg.box) > 0) o.closed = true;
  }
  // Vertical CJK text reads in columns from right to left.
  columns.sort((a, b) => b.box.x1 - a.box.x1 || a.box.y0 - b.box.y0);
  for (const seg of columns) {
    let g = groups.find((o) => o.vertical && !o.closed && continuesColumn(o, seg));
    if (g) g.lines.push(seg);
    else groups.push((g = { lines: [seg], vertical: true }));
    owner.set(seg, g);
  }
  // Furigana: erased together with the text they annotate, never translated on their own.
  for (const seg of segs) {
    const g = seg.rubyOf && owner.get(seg.rubyOf);
    if (g) (g.extra ??= []).push(seg.box);
  }
  // On a page with bubbles, text outside them is mostly sound effects and artwork.
  const strictOutside = sparse && !!bubbles?.list.length;
  const out = groups.map((g) => finalizeGroup(g, lang, sparse, strictOutside)).filter(Boolean);
  for (const [bb, list] of byBubble) out.push(...bubbleClusters(list, bb, lang));
  return out;
}

/**
 * Lines found inside one bubble -> one block per text cluster. Usually a single
 * cluster; overlapping bubbles that merged into one white region give several,
 * and each gets its own part of the shape.
 */
/**
 * Furigana (small kana printed beside or above kanji as a reading aid) would be
 * read as separate lines and translated as gibberish. Mark them so they are only
 * erased: kana-only, under 2/3 the size of an adjacent line they run along.
 */
const KANA_ONLY = /^[\p{scx=Hira}\p{scx=Kana}ー・\s]+$/u;
function markRuby(segs) {
  for (const s of segs) {
    if (!KANA_ONLY.test(s.text)) continue;
    const host = segs.find((h) => {
      if (h === s || h.rubyOf || !!h.vertical !== !!s.vertical || s.h > h.h * 0.65) return false;
      if (s.vertical) {
        const gap = Math.max(s.box.x0 - h.box.x1, h.box.x0 - s.box.x1);
        const along = Math.min(s.box.y1, h.box.y1) - Math.max(s.box.y0, h.box.y0);
        return gap < h.h * 0.5 && along >= (s.box.y1 - s.box.y0) * 0.6;
      }
      const gap = h.box.y0 - s.box.y1; // furigana sit above horizontal text
      return gap > -h.h * 0.3 && gap < h.h * 0.5 && xOverlap(s.box, h.box) >= (s.box.x1 - s.box.x0) * 0.6;
    });
    if (host) s.rubyOf = host;
  }
}

export function bubbleClusters(segs, bb, lang) {
  // Manga lettered vertically reads column by column, right to left.
  const vertical = segs.filter((s) => s.vertical).length > segs.length / 2;
  segs.sort(vertical ? (a, b) => b.box.x1 - a.box.x1 || a.box.y0 - b.box.y0 : (a, b) => a.box.y0 - b.box.y0 || a.box.x0 - b.box.x0);
  const block = (lines, bubble) => finalizeGroup({ lines, bubble }, lang, true, false);

  // Overlapping bubbles that merged into one white region: split by shape first.
  const parts = bubbleParts(bb);
  if (parts.length > 1) {
    const byPart = parts.map(() => []);
    for (const seg of segs) {
      const cx = (seg.box.x0 + seg.box.x1) / 2, cy = (seg.box.y0 + seg.box.y1) / 2;
      let i = partIndexAt(bb, cx, cy);
      if (i < 0) {
        const dist = (p) => Math.hypot(Math.max(p.x0 - cx, 0, cx - p.x1), Math.max(p.y0 - cy, 0, cy - p.y1));
        i = parts.indexOf(parts.reduce((a, b) => (dist(b) < dist(a) ? b : a)));
      }
      byPart[i].push(seg);
    }
    return byPart.map((lines, i) => (lines.length ? block(lines, parts[i]) : null)).filter(Boolean);
  }

  // One region: normally one utterance, unless its text sits in clearly separate clusters.
  const clusters = [];
  for (const seg of segs) {
    const near = (l) => {
      const h = Math.max(l.h, seg.h);
      if (vertical) {
        const gap = Math.max(seg.box.x0 - l.box.x1, l.box.x0 - seg.box.x1);
        return gap < h * 2.2 && Math.min(l.box.y1, seg.box.y1) - Math.max(l.box.y0, seg.box.y0) > -h;
      }
      const gap = Math.max(seg.box.y0 - l.box.y1, l.box.y0 - seg.box.y1);
      return gap < h * 2.2 && xOverlap(l.box, seg.box) > -h;
    };
    const c = clusters.find((cl) => cl.lines.some(near));
    if (c) c.lines.push(seg);
    else clusters.push({ lines: [seg] });
  }
  if (clusters.length === 1) return [block(clusters[0].lines, bb)].filter(Boolean);
  const subs = splitBubble(bb, clusters.map((c) => ({
    x0: Math.min(...c.lines.map((l) => l.box.x0)), y0: Math.min(...c.lines.map((l) => l.box.y0)),
    x1: Math.max(...c.lines.map((l) => l.box.x1)), y1: Math.max(...c.lines.map((l) => l.box.y1)),
  })));
  return clusters.map((c, i) => block(c.lines, subs[i])).filter(Boolean);
}

/** Blocks from a bubble-only OCR pass (see bubbleCrop): crop pixels -> page coordinates. */
export function bubbleGroups(data, crop, bb, lang) {
  const sb = (b) => ({ x0: crop.x + b.x0 / crop.scale, y0: crop.y + b.y0 / crop.scale, x1: crop.x + b.x1 / crop.scale, y1: crop.y + b.y1 / crop.scale });
  const segs = [];
  for (const block of data.blocks ?? []) {
    for (const para of block.paragraphs ?? []) {
      for (const line of para.lines ?? []) {
        if (line.confidence < 25) continue;
        for (const seg of lineSegments(line, sb(line.bbox), sb, 0, lang)) {
          if (seg.text.match(LETTERS) && seg.conf >= 30 && seg.h >= 4) segs.push(seg);
        }
      }
    }
  }
  return segs.length ? bubbleClusters(segs, bb, lang) : [];
}

/**
 * Web layouts put nav items, table cells and side-by-side cards on one baseline,
 * which Tesseract reports as one line. Split a line at wide word gaps and at
 * separator glyphs (|, >, ・ …) so each piece is translated and placed on its own.
 */
function lineSegments(line, b, sb, offsetY, lang) {
  if (line.vertical) {
    // A vertical CJK column: one piece; its width is the character size.
    let text = line.text.replace(/\s+/g, lang.cjk ? '' : ' ').trim();
    if (lang.cjk) text = text.replace(CJK_GAP, '$1');
    return [{ text, h: b.x1 - b.x0, conf: line.confidence, vertical: true, box: { x0: b.x0, y0: b.y0 + offsetY, x1: b.x1, y1: b.y1 + offsetY } }];
  }
  let words = line.words?.length
    ? line.words.map((w) => trimWord(w, sb))
    : [{ text: line.text, bbox: b, confidence: line.confidence }];
  // A multi-script recogniser reads icons as CJK characters (a gift box as 由):
  // drop scripts the page language doesn't use.
  if (!lang.cjk) words = words.map((w) => ({ ...w, text: w.text.replace(FOREIGN_CJK, '') })).filter((w) => w.text.trim());
  if (!words.length) return [];
  // Word boxes are tighter than the line box, which icons and arrows can inflate.
  const heights = words.map((w) => w.bbox.y1 - w.bbox.y0).sort((p, q) => p - q);
  const wh = heights[heights.length >> 1] || b.y1 - b.y0;
  const segs = [];
  let cur = null;
  for (const w of words) {
    const t = w.text.trim();
    const sep = !t || SEPARATOR.test(t);
    if (cur && (sep || w.bbox.x0 - cur.x1 > wh)) { segs.push(cur); cur = null; }
    if (sep) continue;
    cur ??= { x0: w.bbox.x0, x1: w.bbox.x1, y0: w.bbox.y0, y1: w.bbox.y1, words: [], conf: 0 };
    cur.words.push(t);
    cur.x1 = Math.max(cur.x1, w.bbox.x1);
    cur.y0 = Math.min(cur.y0, w.bbox.y0);
    cur.y1 = Math.max(cur.y1, w.bbox.y1);
    cur.conf += w.confidence;
  }
  if (cur) segs.push(cur);
  return segs.map((s) => {
    let text = s.words.join(' ').replace(/\s+/g, ' ');
    if (lang.cjk) text = text.replace(CJK_GAP, '$1');
    if (s.y1 - s.y0 < wh * 0.5) { s.y0 = b.y0; s.y1 = b.y1; } // e.g. a lone "ー"
    return { text, h: s.y1 - s.y0, conf: s.conf / s.words.length, box: { x0: s.x0, y0: s.y0 + offsetY, x1: s.x1, y1: s.y1 + offsetY } };
  });
}

// Heading bars, bullets and icons touching a word get glued onto it by Tesseract
// and inflate its box; drop over-tall glyphs at either end of the word.
function trimWord(w, sb) {
  let syms = (w.symbols ?? []).filter((s) => s.text.trim());
  if (syms.length < 3) return { text: w.text, confidence: w.confidence, bbox: sb(w.bbox) };
  // Reference = 75th percentile: small kana/punctuation (ッ ー 、) drag the median down.
  const hs = syms.map((s) => s.bbox.y1 - s.bbox.y0).sort((p, q) => p - q);
  const ref = hs[Math.floor(hs.length * 0.75)];
  const tall = (s) => {
    const h = s.bbox.y1 - s.bbox.y0;
    return h > ref * 1.4 && s.bbox.x1 - s.bbox.x0 < h * 0.4; // tall *and* thin: a bar, not a glyph
  };
  const before = syms.length;
  while (syms.length > 1 && tall(syms[0])) syms = syms.slice(1);
  while (syms.length > 1 && tall(syms.at(-1))) syms = syms.slice(0, -1);
  if (syms.length === before) return { text: w.text, confidence: w.confidence, bbox: sb(w.bbox) };
  const bbox = {
    x0: Math.min(...syms.map((s) => s.bbox.x0)), y0: Math.min(...syms.map((s) => s.bbox.y0)),
    x1: Math.max(...syms.map((s) => s.bbox.x1)), y1: Math.max(...syms.map((s) => s.bbox.y1)),
  };
  return { text: syms.map((s) => s.text).join(''), confidence: w.confidence, bbox: sb(bbox) };
}

const xOverlap = (a, b) => Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);

// Same column, similar font size, directly below the group's last line.
function continuesGroup(g, seg, lang) {
  const last = g.lines.at(-1);
  const ratio = Math.max(seg.h, last.h) / Math.min(seg.h, last.h);
  // Stacked diacritics (Vietnamese Ể, Thai) make line boxes vary much more in height.
  const maxRatio = lang.tall ? 1.8 : 1.45;
  const gap = seg.box.y0 - last.box.y1;
  const h = Math.min(seg.h, last.h);
  // gap < 0.9·h keeps wrapped lines together but stops at typical paragraph margins.
  return ratio < maxRatio && gap > -h * 0.5 && gap < h * 0.9 && xOverlap(seg.box, last.box) > 0;
}

// Vertical text continues down the same column or into the next column to the left.
function continuesColumn(g, seg) {
  const last = g.lines.at(-1);
  const w = Math.min(seg.h, last.h);
  const ratio = Math.max(seg.h, last.h) / w;
  if (ratio >= 1.45) return false;
  // The same column, broken into pieces by the detector.
  const below = seg.box.y0 - last.box.y1;
  if (xOverlap(seg.box, last.box) >= w * 0.5 && below > -w * 0.5 && below < w) return true;
  // The next column: just to the left, overlapping in height.
  const gap = last.box.x0 - seg.box.x1;
  const yOverlap = Math.min(seg.box.y1, last.box.y1) - Math.max(seg.box.y0, last.box.y0);
  return gap > -w * 0.5 && gap < w * 1.2 && yOverlap > 0;
}

function finalizeGroup(g, lang, sparse, strictOutside) {
  let text = g.lines.reduce((acc, l) => joinLine(acc, l.text, lang), '');
  const conf = g.lines.reduce((s, l) => s + l.conf, 0) / g.lines.length;
  const letters = text.match(LETTERS)?.length ?? 0;
  if (!letters) return null;
  const short = lang.dense ? 1 : 3; // CJK/Hangul pack a word into 1–2 characters
  if (g.bubble) {
    if (conf < 35 || letters < (lang.dense ? 1 : 2)) return null;
    if (letters < short && conf < 80) return null; // false bubbles (white artwork) read as "kh", "li"…
    // Lettering fills a good part of a real bubble; a few specks in a big white
    // area (a shirt, a wall) are artwork.
    let cells = 0;
    for (const v of g.bubble.area) cells += v;
    const textArea = g.lines.reduce((sum, l) => sum + (l.box.x1 - l.box.x0) * (l.box.y1 - l.box.y0), 0);
    if (textArea / (cells / (g.bubble.s * g.bubble.s)) < 0.05 && conf < 85) return null;
  } else {
    if (letters < 2 && !CJK_CHAR.test(text)) return null;
    // Short low-confidence hits are usually artwork.
    if (letters <= short && conf < 75) return null;
    // Sparse mode (comics) also reads textures and sound effects: demand more confidence.
    if (sparse && conf < 60 && letters < 12) return null;
    if (sparse && letters <= short + 1 && conf < 88) return null;
    if (strictOutside && (conf < 75 || letters < short)) return null;
  }
  // Text misread from artwork is full of stray symbols (@ ¬ § …).
  const symbols = text.match(/[^\p{L}\p{N}\p{M}\s.,!?…'"“”‘’«»()\-:;~、。，！？「」『』・ー]/gu)?.length ?? 0;
  if (symbols / text.length > (g.bubble ? 0.3 : 0.15)) return null;
  // On a Japanese/Russian/... page, Latin-only blocks (brand names, English UI) stay as they are.
  if (lang.script && !lang.script.test(text)) return null;

  const boxes = g.lines.map((l) => l.box);
  const hs = g.lines.map((l) => l.h).sort((a, b) => a - b);
  const lineH = hs[hs.length >> 1];
  // ALL-CAPS text (comic lettering, buttons) translates badly: send it in sentence
  // case and restore the caps on the way out.
  const cased = text.match(/[\p{Lu}\p{Ll}]/gu)?.length ?? 0;
  const lower = text.match(/\p{Ll}/gu)?.length ?? 0;
  const caps = cased >= (g.bubble ? 2 : 4) && cased >= letters * 0.6 && lower <= cased * 0.1; // OCR slips in the odd lowercase letter
  if (caps) text = text.toLocaleLowerCase().replace(/(^|[.!?…]\s*)(\p{L})/gu, (_, a, b) => a + b.toLocaleUpperCase());
  const vertical = g.lines.filter((l) => l.vertical).length > g.lines.length / 2;
  const centered = vertical || !!g.bubble || isCentered(boxes, lineH) || (caps && boxes.length === 1);
  return { text, lines: boxes, extra: g.extra ?? [], lineH, caps, vertical, align: centered ? 'center' : 'start', bubble: g.bubble ?? null, score: letters * conf };
}

// Speech bubbles and headings: line centres line up while their edges don't.
function isCentered(boxes, h) {
  if (boxes.length < 2) return false;
  const cx = boxes.map((b) => (b.x0 + b.x1) / 2);
  const x0 = boxes.map((b) => b.x0);
  const spread = (v) => Math.max(...v) - Math.min(...v);
  return spread(cx) < h * 0.8 && spread(x0) > h * 0.8;
}

function joinLine(acc, next, lang) {
  if (!acc) return next;
  if (lang.cjk && (CJK_CHAR.test(acc.at(-1)) || CJK_CHAR.test(next[0]))) return acc + next;
  if (/\p{Ll}-$/u.test(acc) && /^\p{Ll}/u.test(next)) return acc.slice(0, -1) + next;
  return `${acc} ${next}`;
}
/** Whether the PaddleOCR files for a language are already in the cache (false for Tesseract languages). */
export function ocrCached(lang, lite = false) {
  const models = paddleModels(lang, lite);
  if (!models) return Promise.resolve(true);
  return cachedAll(OCR_CACHE, [models.det, models.rec].flatMap((repo) => ['inference.onnx', 'inference.yml'].map((f) => HF(repo, f))));
}
