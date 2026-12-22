// Speech-bubble detection for comics and manga. A bubble is an enclosed, mostly
// white region (it doesn't touch the page edge, unlike the gutters between
// panels). Knowing the bubbles lets us
//   - keep every line of a bubble together, whatever OCR thinks of its layout,
//   - trust low-confidence text inside bubbles and distrust text on artwork,
//   - erase the whole bubble interior (including lines OCR missed) and letter the
//     translation inside the bubble's own shape.
// Runs on a downscaled copy (~360 px wide), so it costs a few ms per page.

const GRID = 360;

/**
 * @returns {{ s: number, w: number, h: number, map: Uint16Array, list: Bubble[] }}
 * Bubble = { x0, y0, x1, y1 (page px), s, gx0, gy0, bw, bh (grid), cells (shrunk shape), area (full shape),
 *            rows: ([xl, xr] | null)[], text: has lettering, root: the detected bubble a part came from }
 */
export function detectBubbles(img) {
  const W = img.naturalWidth || img.width; // <img> or <canvas>
  const H = img.naturalHeight || img.height;
  const s = Math.min(1, GRID / W);
  const w = Math.max(1, Math.round(W * s));
  const h = Math.max(1, Math.round(H * s));
  const n = w * h;
  // A grid cell is white only if every pixel under it is: thin bubble outlines
  // must survive the downscale or bubbles leak into the artwork around them.
  // Read the image in stripes to keep memory flat on long webtoon strips.
  const white = new Uint8Array(n).fill(1);
  // Very wide images (2x desktop screenshots) are pre-shrunk with smoothing first:
  // a thin dark line averages to grey, which still counts as "not white".
  const f = Math.min(1, 1400 / W);
  const cw = Math.max(1, Math.round(W * f));
  const stripe = Math.max(1, Math.min(H, Math.floor(4_000_000 / W))); // source rows per pass
  // OffscreenCanvas when running in bubble-worker.js.
  const canvas = typeof document === 'undefined' ? new OffscreenCanvas(1, 1) : document.createElement('canvas');
  canvas.width = cw;
  canvas.height = Math.max(1, Math.round(stripe * f));
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  for (let sy = 0; sy < H; sy += stripe) {
    const sh = Math.min(stripe, H - sy);
    const ch = Math.max(1, Math.round(sh * f));
    ctx.clearRect(0, 0, cw, canvas.height);
    ctx.drawImage(img, 0, sy, W, sh, 0, 0, cw, ch);
    const px = ctx.getImageData(0, 0, cw, ch).data;
    for (let y = 0; y < ch; y++) {
      const gy = Math.min(h - 1, Math.floor((sy + y / f) * s));
      for (let x = 0; x < cw; x++) {
        const j = (y * cw + x) * 4;
        if (px[j] * 0.3 + px[j + 1] * 0.59 + px[j + 2] * 0.11 <= 200) white[gy * w + Math.min(w - 1, Math.floor((x / f) * s))] = 0;
      }
    }
  }

  // Connected white components (4-neighbour flood fill with an explicit stack).
  const label = new Int32Array(n);
  const stack = new Int32Array(n);
  const comps = [null];
  for (let i = 0; i < n; i++) {
    if (!white[i] || label[i]) continue;
    const id = comps.length;
    let sp = 0, area = 0, x0 = w, y0 = h, x1 = 0, y1 = 0, edge = false;
    label[i] = id;
    stack[sp++] = i;
    while (sp) {
      const p = stack[--sp];
      area++;
      const x = p % w, y = (p / w) | 0;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
      if (x === 0 || y === 0 || x === w - 1 || y === h - 1) edge = true;
      if (x > 0 && white[p - 1] && !label[p - 1]) { label[p - 1] = id; stack[sp++] = p - 1; }
      if (x < w - 1 && white[p + 1] && !label[p + 1]) { label[p + 1] = id; stack[sp++] = p + 1; }
      if (y > 0 && white[p - w] && !label[p - w]) { label[p - w] = id; stack[sp++] = p - w; }
      if (y < h - 1 && white[p + w] && !label[p + w]) { label[p + w] = id; stack[sp++] = p + w; }
    }
    comps.push({ id, area, x0, y0, x1, y1, edge });
  }

  const list = [];
  const map = new Uint16Array(n);
  const stack2 = new Int32Array(n);
  for (const c of comps) {
    if (!c || c.edge) continue;
    const bw = c.x1 - c.x0 + 1;
    const bh = c.y1 - c.y0 + 1;
    if (bw < 12 || bh < 10 || c.area < n * 0.0006 || c.area > n * 0.25) continue;

    // Fill the holes (the lettering): every cell of the box that can't reach the
    // box edge without crossing the component belongs to the bubble.
    const at = (lx, ly) => label[(c.y0 + ly) * w + c.x0 + lx] === c.id;
    const outside = new Uint8Array(bw * bh);
    let sp = 0;
    const seed = (lx, ly) => {
      const k = ly * bw + lx;
      if (!outside[k] && !at(lx, ly)) { outside[k] = 1; stack2[sp++] = k; }
    };
    for (let lx = 0; lx < bw; lx++) { seed(lx, 0); seed(lx, bh - 1); }
    for (let ly = 0; ly < bh; ly++) { seed(0, ly); seed(bw - 1, ly); }
    while (sp) {
      const k = stack2[--sp];
      const lx = k % bw, ly = (k / bw) | 0;
      if (lx > 0) seed(lx - 1, ly);
      if (lx < bw - 1) seed(lx + 1, ly);
      if (ly > 0) seed(lx, ly - 1);
      if (ly < bh - 1) seed(lx, ly + 1);
    }
    let filled = 0;
    for (let k = 0; k < bw * bh; k++) if (!outside[k]) filled++;
    const fill = filled / (bw * bh);
    // Ellipses ≈ 0.79, rounded boxes ≈ 0.95; sharp rectangles (web cards, panels)
    // and ragged artwork highlights are not bubbles.
    if (fill < 0.5 || fill > 0.975) continue;

    // Shrink by one cell so the paint never touches the bubble's outline.
    const cells = new Uint8Array(bw * bh);
    const area = new Uint8Array(bw * bh);
    for (let k = 0; k < bw * bh; k++) area[k] = outside[k] ? 0 : 1;
    const inside = (lx, ly) => lx >= 0 && ly >= 0 && lx < bw && ly < bh && !outside[ly * bw + lx];
    const rows = [];
    for (let ly = 0; ly < bh; ly++) {
      let xl = -1, xr = -1;
      for (let lx = 0; lx < bw; lx++) {
        if (inside(lx, ly) && inside(lx - 1, ly) && inside(lx + 1, ly) && inside(lx, ly - 1) && inside(lx, ly + 1)) {
          cells[ly * bw + lx] = 1;
          if (xl < 0) xl = lx;
          xr = lx;
        }
        if (inside(lx, ly)) map[(c.y0 + ly) * w + c.x0 + lx] = list.length + 1;
      }
      rows.push(xl < 0 ? null : [xl, xr]);
    }
    const bubble = {
      x0: c.x0 / s, y0: c.y0 / s, x1: (c.x1 + 1) / s, y1: (c.y1 + 1) / s, s, gx0: c.x0, gy0: c.y0, bw, bh, cells, rows, area,
      // Dark marks inside a white region: lettering (worth an OCR pass of its own).
      text: (filled - c.area) / filled > 0.02,
    };
    bubble.root = bubble;
    list.push(bubble);
  }
  return { s, w, h, map, list };
}

/** The bubble that holds most of a box (page px), or null. */
export function bubbleAt(B, b) {
  if (!B?.list.length) return null;
  const votes = new Map();
  let total = 0;
  for (let gy = Math.floor(b.y0 * B.s); gy <= Math.ceil(b.y1 * B.s); gy++) {
    for (let gx = Math.floor(b.x0 * B.s); gx <= Math.ceil(b.x1 * B.s); gx++) {
      if (gx < 0 || gy < 0 || gx >= B.w || gy >= B.h) continue;
      total++;
      const id = B.map[gy * B.w + gx];
      if (id) votes.set(id, (votes.get(id) ?? 0) + 1);
    }
  }
  let best = 0, bestN = 0;
  for (const [id, c] of votes) if (c > bestN) { best = id; bestN = c; }
  return bestN >= total * 0.5 ? B.list[best - 1] : null;
}

/** Text rows (page px) that fit inside a bubble's shape, `pitch` apart. */
export function bubbleRows(bb, pitch) {
  const rows = [];
  const step = pitch * bb.s;
  const margin = Math.max(1, bb.bh * 0.06);
  for (let gy = margin; gy + step <= bb.bh - margin; gy += step) {
    // Narrowest extent across the row band keeps text inside a curved outline.
    let xl = -Infinity, xr = Infinity;
    for (let r = Math.floor(gy); r < Math.ceil(gy + step); r++) {
      const e = bb.rows[r];
      if (!e) { xl = Infinity; break; }
      xl = Math.max(xl, e[0]);
      xr = Math.min(xr, e[1]);
    }
    const width = xr - xl + 1;
    if (!(width > 2)) continue;
    const pad = width * 0.07;
    const x = (bb.gx0 + xl + pad) / bb.s;
    const tw = (width - 2 * pad) / bb.s;
    rows.push({ x, y: (bb.gy0 + gy) / bb.s, w: tw, h: pitch, tw });
  }
  return rows;
}

/** A canvas in the bubble's exact (shrunk) shape, filled with `rgb`. */
export function bubbleMask(bb, rgb) {
  const c = document.createElement('canvas');
  c.width = bb.bw;
  c.height = bb.bh;
  const ctx = c.getContext('2d');
  const img = ctx.createImageData(bb.bw, bb.bh);
  for (let k = 0; k < bb.cells.length; k++) {
    if (!bb.cells[k]) continue;
    img.data.set([rgb[0], rgb[1], rgb[2], 255], k * 4);
  }
  ctx.putImageData(img, 0, 0);
  Object.assign(c.style, { left: `${bb.x0}px`, top: `${bb.y0}px`, width: `${bb.x1 - bb.x0}px`, height: `${bb.y1 - bb.y0}px` });
  return c;
}

// Overlapping bubbles merge into one white region joined by a narrow neck. Erode
// the shape until it falls apart into separate cores, then give every cell to the
// core it reaches first (a geodesic Voronoi split). A plain ellipse never splits.
function geometricParts(bb) {
  const { bw, bh } = bb;
  const n = bw * bh;
  const lab = new Int32Array(n);
  const stack = new Int32Array(n);
  let cur = Uint8Array.from(bb.area);
  let seeds = null;
  for (let depth = 0; depth < Math.min(bw, bh) / 2 && !seeds; depth++) {
    const next = new Uint8Array(n);
    let alive = 0;
    for (let ly = 1; ly < bh - 1; ly++) {
      for (let lx = 1; lx < bw - 1; lx++) {
        const k = ly * bw + lx;
        if (cur[k] && cur[k - 1] && cur[k + 1] && cur[k - bw] && cur[k + bw]) { next[k] = 1; alive++; }
      }
    }
    cur = next;
    if (!alive) break;
    lab.fill(0);
    const sizes = [0];
    for (let k = 0; k < n; k++) {
      if (!cur[k] || lab[k]) continue;
      const id = sizes.length;
      let sp = 0, size = 0;
      lab[k] = id;
      stack[sp++] = k;
      while (sp) {
        const q = stack[--sp];
        size++;
        const x = q % bw;
        for (const r of [x > 0 ? q - 1 : -1, x < bw - 1 ? q + 1 : -1, q - bw, q + bw]) {
          if (r >= 0 && r < n && cur[r] && !lab[r]) { lab[r] = id; stack[sp++] = r; }
        }
      }
      sizes.push(size);
    }
    const big = sizes.map((size, id) => ({ size, id })).slice(1).sort((a, b) => b.size - a.size);
    const keep = big.filter((c) => c.size >= 6 && c.size >= big[0].size * 0.15);
    if (keep.length >= 2) seeds = { lab: Int32Array.from(lab), ids: keep.map((c) => c.id) };
  }
  const labels = new Uint8Array(n);
  if (!seeds) {
    for (let k = 0; k < n; k++) if (bb.area[k]) labels[k] = 1;
    return { labels, count: 1 };
  }
  const index = new Map(seeds.ids.map((id, i) => [id, i + 1]));
  const queue = new Int32Array(n);
  let head = 0, tail = 0;
  for (let k = 0; k < n; k++) {
    const part = index.get(seeds.lab[k]);
    if (part) { labels[k] = part; queue[tail++] = k; }
  }
  while (head < tail) {
    const q = queue[head++];
    const x = q % bw;
    for (const r of [x > 0 ? q - 1 : -1, x < bw - 1 ? q + 1 : -1, q - bw, q + bw]) {
      if (r >= 0 && r < n && bb.area[r] && !labels[r]) { labels[r] = labels[q]; queue[tail++] = r; }
    }
  }
  return { labels, count: seeds.ids.length };
}

/** The bubble's separate parts (just [bb] for a single bubble); cached. */
export function bubbleParts(bb) {
  if (!bb.parts) {
    const { labels, count } = geometricParts(bb);
    bb.partLabels = labels;
    bb.parts = count < 2 ? [bb] : Array.from({ length: count }, (_, i) => subBubble(bb, (k) => labels[k] === i + 1));
  }
  return bb.parts;
}

/** Index into bubbleParts(bb) of the part under a page point, or -1. */
export function partIndexAt(bb, x, y) {
  bubbleParts(bb);
  const lx = Math.floor(x * bb.s) - bb.gx0, ly = Math.floor(y * bb.s) - bb.gy0;
  if (lx < 0 || ly < 0 || lx >= bb.bw || ly >= bb.bh) return -1;
  return bb.partLabels[ly * bb.bw + lx] - 1;
}

/** Whether a page point lies inside the bubble's outline. */
export function bubbleContains(bb, x, y) {
  const lx = Math.floor(x * bb.s) - bb.gx0, ly = Math.floor(y * bb.s) - bb.gy0;
  return lx >= 0 && ly >= 0 && lx < bb.bw && ly < bb.bh && !!bb.area[ly * bb.bw + lx];
}

/** A bubble made of the parent's cells k for which `keep(k)` holds. */
function subBubble(bb, keep) {
  const s = bb.s;
  let mx0 = bb.bw, my0 = bb.bh, mx1 = -1, my1 = -1;
  for (let k = 0; k < bb.area.length; k++) {
    if (!keep(k)) continue;
    const lx = k % bb.bw, ly = (k / bb.bw) | 0;
    mx0 = Math.min(mx0, lx); mx1 = Math.max(mx1, lx); my0 = Math.min(my0, ly); my1 = Math.max(my1, ly);
  }
  const bw = mx1 - mx0 + 1, bh = my1 - my0 + 1;
  const area = new Uint8Array(bw * bh);
  const cells = new Uint8Array(bw * bh);
  const rows = [];
  for (let ly = 0; ly < bh; ly++) {
    let xl = -1, xr = -1;
    for (let lx = 0; lx < bw; lx++) {
      const k = (my0 + ly) * bb.bw + mx0 + lx;
      if (!keep(k)) continue;
      area[ly * bw + lx] = 1;
      if (bb.cells[k]) {
        cells[ly * bw + lx] = 1;
        if (xl < 0) xl = lx;
        xr = lx;
      }
    }
    rows.push(xl < 0 ? null : [xl, xr]);
  }
  const gx0 = bb.gx0 + mx0, gy0 = bb.gy0 + my0;
  return { x0: gx0 / s, y0: gy0 / s, x1: (gx0 + bw) / s, y1: (gy0 + bh) / s, s, gx0, gy0, bw, bh, cells, rows, area, text: true, root: bb };
}

// Fallback when the shape gives no hint: every cell goes to the nearest text cluster.
export function splitBubble(bb, boxes) {
  const s = bb.s;
  const local = boxes.map((b) => ({ x0: b.x0 * s - bb.gx0, x1: b.x1 * s - bb.gx0, y0: b.y0 * s - bb.gy0, y1: b.y1 * s - bb.gy0 }));
  const owner = new Int16Array(bb.bw * bb.bh).fill(-1);
  for (let ly = 0; ly < bb.bh; ly++) {
    for (let lx = 0; lx < bb.bw; lx++) {
      const k = ly * bb.bw + lx;
      if (!bb.area[k]) continue;
      let best = 0, bestD = Infinity;
      local.forEach((b, i) => {
        const dx = Math.max(b.x0 - lx, 0, lx - b.x1);
        const dy = Math.max(b.y0 - ly, 0, ly - b.y1);
        const d = dx * dx + dy * dy;
        if (d < bestD) { bestD = d; best = i; }
      });
      owner[k] = best;
    }
  }
  return local.map((_, i) => subBubble(bb, (k) => owner[k] === i));
}

/**
 * The bubble alone, upscaled for OCR (lettering ~38 px tall) with everything
 * outside its outline painted white. Coordinates map back as page = x + px / scale.
 */
export function bubbleCrop(img, bb, lineH) {
  const pad = 2 / bb.s;
  const x = Math.max(0, bb.x0 - pad), y = Math.max(0, bb.y0 - pad);
  const w = Math.min(img.naturalWidth || img.width, bb.x1 + pad) - x;
  const h = Math.min(img.naturalHeight || img.height, bb.y1 + pad) - y;
  const scale = Math.min(Math.max(1.5, Math.min(4, lineH ? 38 / lineH : 3)), 1600 / w, 1600 / h);
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(w * scale);
  canvas.height = Math.round(h * scale);
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, x, y, w, h, 0, 0, canvas.width, canvas.height);
  const mask = document.createElement('canvas');
  mask.width = bb.bw;
  mask.height = bb.bh;
  const mctx = mask.getContext('2d');
  const data = mctx.createImageData(bb.bw, bb.bh);
  for (let k = 0; k < bb.area.length; k++) if (!bb.area[k]) data.data.set([255, 255, 255, 255], k * 4);
  mctx.putImageData(data, 0, 0);
  ctx.fillStyle = '#fff';
  const bx = (bb.x0 - x) * scale, by = (bb.y0 - y) * scale, bwp = (bb.x1 - bb.x0) * scale, bhp = (bb.y1 - bb.y0) * scale;
  ctx.fillRect(0, 0, canvas.width, by);
  ctx.fillRect(0, by + bhp, canvas.width, canvas.height);
  ctx.fillRect(0, 0, bx, canvas.height);
  ctx.fillRect(bx + bwp, 0, canvas.width, canvas.height);
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(mask, bx, by, bwp, bhp);
  return { canvas, x, y, scale };
}

/** Cut positions for tiling a page so that no bubble is split between two tiles. */
export function bubbleSafeCuts(B, height, tileH) {
  const cuts = [0];
  const blocked = (y) => B?.list.some((b) => b.y0 - 4 < y && y < b.y1 + 4);
  for (let target = tileH; target < height - tileH * 0.25; target = cuts.at(-1) + tileH) {
    let cut = target;
    const reach = tileH * 0.35;
    for (let d = 0; d <= reach; d += 4) {
      if (!blocked(target - d)) { cut = target - d; break; }
      if (!blocked(target + d)) { cut = target + d; break; }
    }
    cuts.push(Math.round(cut));
  }
  cuts.push(height);
  return cuts;
}
