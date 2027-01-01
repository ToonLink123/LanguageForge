// Painting translations back onto the page: sample colours, mask each original
// line, then flow the translation through those line boxes (like Google Lens).
// Speech bubbles are erased whole and lettered inside their own outline.
import { bubbleMask, bubbleRows } from './bubbles.js';

const lum = ([r, g, b]) => {
  const f = (c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
};
const contrast = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

function dominant(colors) {
  const buckets = new Map();
  for (const c of colors) {
    const k = ((c[0] >> 4) << 8) | ((c[1] >> 4) << 4) | (c[2] >> 4);
    const e = buckets.get(k);
    if (e) { e.n++; e.r += c[0]; e.g += c[1]; e.b += c[2]; } else buckets.set(k, { n: 1, r: c[0], g: c[1], b: c[2] });
  }
  let best = null;
  for (const e of buckets.values()) if (!best || e.n > best.n) best = e;
  return best ? [best.r / best.n, best.g / best.n, best.b / best.n].map(Math.round) : [255, 255, 255];
}

/** True when a tile is (nearly) one flat colour — no point running OCR on it. */
export function isBlank({ data, width, height }) {
  const step = Math.max(1, Math.floor((width * height) / 4000));
  let n = 0, sum = 0, sq = 0;
  for (let p = 0; p < width * height; p += step) {
    const i = p * 4;
    const v = data[i] * 0.3 + data[i + 1] * 0.59 + data[i + 2] * 0.11;
    sum += v; sq += v * v; n++;
  }
  const mean = sum / n;
  return Math.sqrt(Math.max(0, sq / n - mean * mean)) < 3;
}

/** Background = dominant colour around the lines; text = the pixels inside them that differ most from it. */
export function sampleColors(img, offsetY, boxes, margin) {
  const { data, width, height } = img;
  const px = (x, y) => {
    const xi = Math.min(width - 1, Math.max(0, Math.round(x)));
    const yi = Math.min(height - 1, Math.max(0, Math.round(y - offsetY)));
    const i = (yi * width + xi) * 4;
    return [data[i], data[i + 1], data[i + 2]];
  };
  const border = [];
  const inner = [];
  for (const b of boxes) {
    const x0 = b.x0 - margin, x1 = b.x1 + margin, y0 = b.y0 - margin, y1 = b.y1 + margin;
    const sx = Math.max(1, (x1 - x0) / 60), sy = Math.max(1, (y1 - y0) / 12);
    for (let x = x0; x <= x1; x += sx) border.push(px(x, y0), px(x, y1));
    for (let y = y0; y <= y1; y += sy) border.push(px(x0, y), px(x1, y));
    const ix = Math.max(1, (b.x1 - b.x0) / 80), iy = Math.max(1, (b.y1 - b.y0) / 16);
    for (let y = b.y0; y < b.y1; y += iy) for (let x = b.x0; x < b.x1; x += ix) inner.push(px(x, y));
  }
  const bg = dominant(border);
  const scored = inner.map((c) => [dist(c, bg), c]).sort((p, q) => q[0] - p[0]);
  const top = scored.slice(0, Math.max(1, Math.ceil(scored.length * 0.08)));
  let fg = [0, 1, 2].map((i) => Math.round(top.reduce((s, t) => s + t[1][i], 0) / top.length));
  if (!top.length || top[0][0] < 50 || contrast(fg, bg) < 2.5) fg = lum(bg) > 0.35 ? [20, 20, 24] : [245, 245, 248];
  return { bg, fg };
}

const FONT_STACK = 'system-ui, -apple-system, "Segoe UI", Roboto, "Noto Sans", "Hiragino Sans", "Yu Gothic UI", "Microsoft YaHei", "Malgun Gothic", sans-serif';

const place = (node, s) => {
  node.style.left = `${s.x}px`;
  node.style.top = `${s.y}px`;
  node.style.width = `${s.w}px`;
  node.style.height = `${s.h}px`;
};

/** What to erase and where to letter a text block, as plain data (no page needed). */
export function planGroup(group, colors, k, rtl) {
  const m = Math.round(2 * k);
  const toSlot = (b) => ({ x: b.x0 - m, y: b.y0 - m, w: b.x1 - b.x0 + 2 * m, h: b.y1 - b.y0 + 2 * m });
  const masks = group.lines.map(toSlot);
  const allMasks = masks.concat((group.extra ?? []).map(toSlot)); // + furigana: erased, not lettered
  // Centred blocks (speech bubbles, headings) may use the block's full width on
  // every line: the space beside a short line is the bubble's empty interior.
  let slots = masks.map((s) => ({ ...s, tw: s.w - 2 * m }));
  let maxF = Math.max(6 * k, Math.min(group.lineH * 0.82, Math.min(...masks.map((s) => s.h - 2 * m)) * 0.95));
  const rows = group.bubble ? bubbleRows(group.bubble, group.lineH * 1.25) : [];
  let centerRows = false;
  if (rows.length) {
    slots = rows.map((r) => ({ ...r, x: r.x - m, w: r.tw + 2 * m }));
    maxF = Math.max(6 * k, group.lineH * 0.85);
    centerRows = true;
  } else if (group.vertical) {
    // Vertical CJK columns: letter the translation horizontally across the block.
    const x0 = Math.min(...allMasks.map((s) => s.x)), y0 = Math.min(...allMasks.map((s) => s.y));
    const x1 = Math.max(...allMasks.map((s) => s.x + s.w)), y1 = Math.max(...allMasks.map((s) => s.y + s.h));
    const pitch = group.lineH * 1.25;
    slots = [];
    for (let y = y0; y + pitch <= y1 + 0.01; y += pitch) slots.push({ x: x0, y, w: x1 - x0, h: pitch, tw: x1 - x0 - 2 * m });
    if (!slots.length) slots = [{ x: x0, y: y0, w: x1 - x0, h: y1 - y0, tw: x1 - x0 - 2 * m }];
    maxF = Math.max(6 * k, group.lineH * 0.8);
    centerRows = true;
  } else if (group.align === 'center' && slots.length > 1) {
    const x0 = Math.min(...slots.map((s) => s.x));
    const w = Math.max(...slots.map((s) => s.x + s.w)) - x0;
    slots = slots.map((s) => ({ ...s, x: x0, w, tw: w - 2 * m }));
  }
  return {
    masks: allMasks, slots, m, rtl,
    text: group.text, caps: group.caps, align: group.align, bg: colors.bg, fg: colors.fg,
    bubble: rows.length ? group.bubble : null,
    centerRows,
    // One size for the whole block, never taller than its smallest line.
    maxF,
    minF: 4 * k,
  };
}

/** Adds the (pending) masks of a planned block to `overlay`; sets `plan.el` for `paintGroup`. */
export function mountGroup(overlay, plan) {
  const el = document.createElement('div');
  el.className = 'tgroup pending';
  el.style.setProperty('--bg-c', `rgb(${plan.bg.join(',')})`);
  el.style.setProperty('--fg-c', `rgb(${plan.fg.join(',')})`);
  for (const s of plan.masks) {
    const mask = document.createElement('div');
    mask.className = 'mask';
    mask.title = plan.text;
    place(mask, s);
    el.append(mask);
  }
  overlay.append(el);
  plan.el = el;
  return plan;
}

export const addGroup = (overlay, group, colors, k, rtl) => mountGroup(overlay, planGroup(group, colors, k, rtl));

const measureCtx = document.createElement('canvas').getContext('2d');
let segmenter = null;
let segmenterLang = '';

function tokenize(text, lang) {
  if (!('Segmenter' in Intl)) return text.split(/(\s+)/).filter(Boolean);
  if (segmenterLang !== lang) {
    segmenter = new Intl.Segmenter(lang, { granularity: 'word' });
    segmenterLang = lang;
  }
  return Array.from(segmenter.segment(text), (s) => s.segment);
}

/** Flow text through the line slots at the largest font size that fits (binary search). */
function flowText(text, slots, maxF, minF, lang) {
  const toks = tokenize(text, lang);
  measureCtx.font = `100px ${FONT_STACK}`;
  const unit = toks.map((t) => measureCtx.measureText(t).width / 100);
  const space = toks.map((t) => !t.trim());
  const attempt = (f) => {
    const lines = [];
    let i = 0;
    let overflow = false;
    for (const s of slots) {
      while (i < toks.length && space[i]) i++;
      const start = i;
      let w = 0;
      while (i < toks.length) {
        const tw = unit[i] * f;
        if (!space[i] && w + tw > s.tw) {
          if (i === start) { overflow = true; i++; }
          break;
        }
        w += tw;
        i++;
      }
      lines.push(toks.slice(start, i).join('').trim());
    }
    return { lines, ok: i >= toks.length && !overflow, rest: toks.slice(i).join('').trim() };
  };
  const first = attempt(maxF);
  if (first.ok) return { lines: first.lines, f: maxF, ok: true };
  let best = attempt(minF);
  if (!best.ok) {
    // Doesn't fit even at the minimum size: the last line gets the rest and an ellipsis.
    if (best.rest) best.lines[best.lines.length - 1] += ` ${best.rest}`;
    return { lines: best.lines, f: minF, ok: false };
  }
  let lo = minF, hi = maxF, f = minF;
  for (let n = 0; n < 8; n++) {
    const mid = (lo + hi) / 2;
    const r = attempt(mid);
    if (r.ok) { lo = mid; f = mid; best = r; } else hi = mid;
  }
  return { lines: best.lines, f, ok: true };
}

/** Bubbles have more rows than needed: use the fewest middle rows at the largest size. */
function flowCentered(text, slots, maxF, minF, lang) {
  let best = null;
  for (let n = 1; n <= slots.length; n++) {
    const win = slots.slice(Math.floor((slots.length - n) / 2), Math.floor((slots.length - n) / 2) + n);
    const r = flowText(text, win, maxF, minF, lang);
    if (!r.ok) continue;
    if (!best || r.f > best.f * 1.03) best = { ...r, slots: win };
    if (r.f >= maxF) break;
  }
  return best ?? { ...flowText(text, slots, maxF, minF, lang), slots };
}

/**
 * Letters a translation into a planned block: the lines to draw (position, font
 * size, text) and the bubble shape to erase. Plain data, so a hidden frame can
 * compute it and another page can paint it.
 */
export function layoutGroup(item, text, lang) {
  if (item.caps) text = text.toLocaleUpperCase(lang);
  let slots = item.slots;
  let laid;
  if (item.bubble || item.centerRows) {
    laid = flowCentered(text, slots, item.maxF, item.minF, lang);
    slots = laid.slots;
  } else {
    laid = flowText(text, slots, item.maxF, item.minF, lang);
  }
  const lines = [];
  laid.lines.forEach((line, i) => {
    if (line) lines.push({ x: slots[i].x, y: slots[i].y, w: slots[i].w, h: slots[i].h, fs: laid.f, text: line });
  });
  const bb = item.bubble;
  return {
    lines, pad: item.m, center: item.align === 'center', rtl: !!item.rtl, bg: item.bg, fg: item.fg,
    bubble: bb ? { x0: bb.x0, y0: bb.y0, x1: bb.x1, y1: bb.y1, bw: bb.bw, bh: bb.bh, cells: bb.cells } : null,
  };
}

export const paintGroup = (item, text, lang) => paintLaid(item, layoutGroup(item, text, lang));

/** Draws what layoutGroup returned into a block mountGroup added. */
export function paintLaid(item, laid) {
  if (laid.bubble) {
    const mask = bubbleMask(laid.bubble, laid.bg);
    mask.className = 'bmask';
    mask.title = item.text;
    item.el.append(mask);
  }
  for (const line of laid.lines) {
    const d = document.createElement('div');
    d.className = 'tline';
    place(d, line);
    d.style.fontSize = `${line.fs}px`;
    d.style.lineHeight = `${line.h}px`;
    d.style.padding = `0 ${laid.pad}px`;
    if (laid.center) d.style.textAlign = 'center';
    if (laid.rtl) d.dir = 'rtl';
    d.textContent = line.text;
    d.title = item.text;
    item.el.append(d);
  }
  item.el.classList.remove('pending');
}
