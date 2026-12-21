// OCR with Tesseract.js (WebAssembly, runs in a Web Worker) and the geometry that
// turns its raw lines into translatable blocks.
import { bubbleAt, bubbleParts, partIndexAt, splitBubble } from './bubbles.js';

let worker = null;
let workerLang = '';
let logger = null;

export const setOcrLogger = (fn) => { logger = fn; };

let workerPsm = '';

/**
 * @param sparse  true for comics/photos: PSM 11 ("sparse text") finds scattered
 *                speech bubbles that the page-layout mode (PSM 3) skips.
 */
export async function getOcr(lang, sparse = false) {
  if (typeof Tesseract === 'undefined') throw new Error('Tesseract.js failed to load — check your connection or ad blocker.');
  if (!worker || workerLang !== lang) {
    await releaseOcr();
    worker = await Tesseract.createWorker(lang, 1, { logger: (m) => logger?.(m) });
    workerLang = lang;
  }
  const psm = sparse ? Tesseract.PSM.SPARSE_TEXT : Tesseract.PSM.AUTO;
  if (workerPsm !== psm) {
    await worker.setParameters({ tessedit_pageseg_mode: psm });
    workerPsm = psm;
  }
  return worker;
}

/** Frees the worker's memory (tens of MB) — used on phones once a page is done. */
export async function releaseOcr() {
  const w = worker;
  worker = null;
  workerLang = '';
  workerPsm = '';
  await w?.terminate().catch(() => {});
}

const CJK_CLASS = '[\\p{scx=Han}\\p{scx=Hira}\\p{scx=Kana}\\u3000-\\u303f\\uff00-\\uffef]';
const CJK_CHAR = new RegExp(CJK_CLASS, 'u');
const CJK_GAP = new RegExp(`(${CJK_CLASS})\\s+(?=${CJK_CLASS})`, 'gu');
const LETTERS = /\p{L}/gu;
const SEPARATOR = /^[|¦[\]<>»«›‹•·・*=_~〈〉＜＞]+$/u;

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

  const groups = [];
  const byBubble = new Map();
  for (const seg of segs) {
    if (seg.bubble) {
      if (!byBubble.has(seg.bubble)) byBubble.set(seg.bubble, []);
      byBubble.get(seg.bubble).push(seg);
      continue;
    }
    let g = groups.find((o) => !o.closed && !o.bubble && continuesGroup(o, seg, lang));
    if (g) g.lines.push(seg);
    else groups.push((g = { lines: [seg] }));
    // A group can't continue past a line that landed in another group below it.
    for (const o of groups) if (o !== g && !o.closed && !o.bubble && xOverlap(o.lines.at(-1).box, seg.box) > 0) o.closed = true;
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
export function bubbleClusters(segs, bb, lang) {
  segs.sort((a, b) => a.box.y0 - b.box.y0 || a.box.x0 - b.box.x0);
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
  const words = line.words?.length
    ? line.words.map((w) => trimWord(w, sb))
    : [{ text: line.text, bbox: b, confidence: line.confidence }];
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
  const centered = !!g.bubble || isCentered(boxes, lineH) || (caps && boxes.length === 1);
  return { text, lines: boxes, lineH, caps, align: centered ? 'center' : 'start', bubble: g.bubble ?? null, score: letters * conf };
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
