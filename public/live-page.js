// Live mode, the site's side. This page (live.html) sits between the app and the site, on the Live
// origin: it can use the site's document, which the app can't. Every scan looks for pictures
// (large <img>/<canvas>: manga pages, banners) that are new or have changed, and live-text.js
// handles the page's own text. Reading and translating happen in the app (live-host.js), asked
// for over one MessagePort. The site shares this origin and can reach in here, so nothing here
// is secret and the app trusts nothing it is told.
import { mountGroup, paintLaid } from './paint.js';
import { createTextLayer } from './live-text.js';

let site = document.getElementById('site');
let port = null;
let seq = 0;
const waiting = new Map(); // question -> resolve
let pageNo = 0;
let shownDoc = null; // the document last reported to the app
let shownAs = ''; // its address and title, as last reported
let session = null; // one translation pass over the page

const proxied = (url) => {
  const u = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(url) ? url : `https://${url}`);
  return `/p/${u.protocol.slice(0, -1)}/${u.host}${u.pathname}${u.search}${u.hash}`;
};
const realUrl = (loc) => {
  const m = loc.pathname.match(/^\/p\/(https?)\/([^/]+)(\/.*)?$/);
  return m ? `${m[1]}://${m[2]}${m[3] ?? '/'}${loc.search}${loc.hash}` : null;
};
// A page can point its address at another site while it loads (Navigation API intercept, history
// from a blank frame): the address the proxy loaded is the one it really is.
const loadedUrl = (win) => win?.__lensProxy?.real ?? realUrl(win.location);

const tell = (msg, transfer = []) => port?.postMessage(msg, transfer);
/** Asks the app; resolves null when it can't or won't answer. */
const ask = (s, what, data, transfer = []) => new Promise((resolve) => {
  const id = ++seq;
  waiting.set(id, resolve);
  tell({ type: 'ask', id, run: s.run, what, ...data }, transfer);
});

/** The live page's document plus same-origin frames inside it (some readers nest one). */
function liveDocs() {
  const out = [];
  const walk = (doc, depth) => {
    if (!doc?.body || depth > 2) return;
    out.push(doc);
    for (const f of doc.querySelectorAll('iframe')) {
      try { walk(f.contentDocument, depth + 1); } catch {}
    }
  };
  try { walk(site.contentDocument, 0); } catch {}
  return out;
}

// ---------- which page is showing ----------
/** Single-page sites go to another page (or change their language) without loading a document. */
function followAddress(doc) {
  let url = null;
  try { url = realUrl(doc.defaultView.location); } catch {}
  if (!url) return;
  const lang = doc.documentElement?.getAttribute('lang') ?? '';
  const seen = `${url} ${doc.title} ${lang}`;
  if (seen === shownAs) return;
  shownAs = seen;
  tell({ type: 'address', url, title: doc.title, lang });
}

/** Tells the app about a new page as soon as its HTML is in, not after every image has loaded. */
function checkPage() {
  if (!port || !site.getAttribute('src')) return;
  let doc = null;
  try { doc = site.contentDocument; } catch {}
  if (doc && doc === shownDoc) return followAddress(doc);
  if (doc ? doc.readyState === 'loading' || !doc.URL.includes('/p/') : shownDoc === 'left') return;
  shownDoc = doc ?? 'left';
  stop();
  const html = doc?.documentElement;
  let url = null;
  try { url = html ? loadedUrl(site.contentWindow) : null; } catch {}
  const lang = html?.getAttribute('lang') ?? '';
  tell({
    type: 'page', page: ++pageNo, left: !html, url, title: doc?.title ?? '', lang,
    still: !!html && 'lensStill' in html.dataset, // see proxy-rt.js
    botCheck: !!html?.hasAttribute('data-lens-botcheck'),
  });
  if (url) shownAs = `${url} ${doc?.title ?? ''} ${lang}`;
}
site.addEventListener('load', checkPage);
setInterval(checkPage, 250);

// ---------- one translation pass ----------
function start({ run, page, src, tgt, every, original, ahead }) {
  if (page !== pageNo) return; // the visitor has moved on
  stop();
  const s = session = { run, entries: new Map(), tiles: [], working: false, stopped: false, original, ahead, blocks: 0 };
  s.text = createTextLayer({
    src, tgt,
    translate: async (text) => (await ask(s, 'text', { text })) ?? '',
    onChange: () => { s.blocks++; report(s); },
  });
  setOriginal(s, original);
  setEvery(s, every);
}

function stop() {
  const s = session;
  if (!s) return;
  session = null;
  s.stopped = true;
  clearInterval(s.scanTimer);
  clearInterval(s.placeTimer);
  s.text.stop();
  for (const entry of s.entries.values()) entry.layer.remove();
  for (const resolve of waiting.values()) resolve(null);
  waiting.clear();
}

function setEvery(s, every) {
  clearInterval(s.scanTimer);
  clearInterval(s.placeTimer);
  scan(s);
  s.scanTimer = setInterval(() => scan(s), every);
  // Content loading above an image moves it: catch up within half a second.
  s.placeTimer = setInterval(() => { placeLayers(s); pump(s); }, 500);
}

function setOriginal(s, on) {
  s.original = on;
  s.text.showOriginal(on);
  for (const doc of liveDocs()) doc.documentElement.classList.toggle('lens-off', on);
}

function report(s) {
  if (s.stopped) return;
  const text = s.text.counts;
  tell({
    type: 'state', run: s.run, reading: s.working, translating: text.done < text.total, blocks: s.blocks,
    done: text.done + s.tiles.filter((t) => t.state === 'done').length, total: text.total + s.tiles.length,
  });
}

// ---------- pictures ----------
let probeCtx = null;

/** A cheap fingerprint of what an image/canvas shows; null if its pixels can't be read (cross-origin). */
function fingerprint(el) {
  probeCtx ??= Object.assign(document.createElement('canvas'), { width: 16, height: 16 }).getContext('2d', { willReadFrequently: true });
  try {
    probeCtx.clearRect(0, 0, 16, 16);
    probeCtx.drawImage(el, 0, 0, 16, 16);
    const d = probeCtx.getImageData(0, 0, 16, 16).data;
    let h = 0;
    for (let i = 0; i < d.length; i += 4) h = (h * 31 + d[i] + d[i + 1] * 3 + d[i + 2] * 7) >>> 0;
    return `${el.currentSrc ?? 'canvas'}#${h}`;
  } catch {
    // A cross-origin picture (an ad in a script-written frame) taints a canvas for
    // good, which would make every later read fail: start a fresh probe instead.
    probeCtx = null;
    return null;
  }
}

function scan(s) {
  if (s.stopped) return;
  let budget = 3; // new images registered per scan: spreads the work on long webtoon pages
  for (const doc of liveDocs()) {
    const vh = doc.defaultView.innerHeight;
    if (!doc.querySelector('link[data-lens]')) {
      const link = doc.createElement('link');
      link.rel = 'stylesheet';
      link.href = `${location.origin}/overlay.css`; // absolute: the page's runtime leaves our own origin alone
      link.dataset.lens = '';
      doc.head?.append(link);
      doc.documentElement.classList.toggle('lens-off', s.original);
      watchDoc(doc);
    }
    for (const el of doc.querySelectorAll('img, canvas')) {
      const isImg = el.tagName === 'IMG';
      const w = isImg ? el.naturalWidth : el.width;
      const h = isImg ? el.naturalHeight : el.height;
      const banner = h >= 60 && w >= h * 3; // a headline or button drawn as a picture
      if ((isImg && !el.complete) || w < 300 || (h < 300 && !banner)) continue; // icons, avatars, thumbnails
      if (isImg && !/^(data|blob):/.test(el.currentSrc) && !el.currentSrc.startsWith(`${location.origin}/`)) continue; // not proxied: pixels unreadable
      const r = el.getBoundingClientRect();
      if (r.width < 150 || r.height < (banner ? 25 : 150)) continue;
      const entry = s.entries.get(el);
      // Only what is on screen or about to be: a 150-image episode costs no more than a page.
      if (!entry && (r.bottom < -vh || r.top > vh * 2.5)) continue;
      if (!entry && budget <= 0) continue;
      // Images are checked by address; canvases (page-flip readers) by content.
      if (entry && isImg && entry.src === el.currentSrc) continue;
      const key = fingerprint(el);
      if (!key || (entry && entry.key === key)) continue;
      if (entry) dropEntry(s, el, entry);
      addImage(s, el, w, h, key, doc, banner);
      budget--;
    }
    s.text.scan(doc);
  }
  for (const [el, entry] of s.entries) if (!el.isConnected) dropEntry(s, el, entry);
  placeLayers(s);
  pump(s);
  report(s);
}

let imageSeq = 0;

async function addImage(s, el, w, h, key, doc, banner) {
  const layer = doc.createElement('div');
  layer.className = 'lens-layer';
  const inner = doc.createElement('div');
  inner.className = 'lens-page';
  Object.assign(inner.style, { width: `${w}px`, height: `${h}px` });
  layer.append(inner);
  lensRoot(doc).append(layer);
  const entry = { id: ++imageSeq, key, src: el.currentSrc, w, inner, layer, tf: '', dropped: false };
  s.entries.set(el, entry); // placed by placeLayers() at the end of this scan, before the next paint
  let tiles = null;
  try {
    const bitmap = await createImageBitmap(el);
    tiles = await ask(s, 'image', { image: entry.id, bitmap, banner }, [bitmap]);
  } catch (e) { console.warn('Could not read a picture', el, e); }
  if (!tiles || entry.dropped || s.stopped) return;
  tiles.forEach((t, i) => {
    const sentinel = doc.createElement('div');
    sentinel.className = 'sentinel';
    Object.assign(sentinel.style, { top: `${t.y}px`, height: `${t.h}px` });
    inner.append(sentinel);
    s.tiles.push({ entry, el, i, sentinel, state: 'waiting' });
  });
  pump(s);
}

function dropEntry(s, el, entry) {
  entry.dropped = true;
  entry.layer.remove();
  s.entries.delete(el);
  s.tiles = s.tiles.filter((t) => t.entry !== entry);
  tell({ type: 'drop', image: entry.id });
}

// Only tiles near the screen are read, nearest first. (An IntersectionObserver can't look ahead
// here: what is outside the frame counts as hidden, whatever its rootMargin.)
function nearest(s) {
  let best = null;
  let bestD = Infinity;
  for (const t of s.tiles) {
    if (t.state !== 'waiting') continue;
    const r = t.sentinel.getBoundingClientRect();
    if (!r.width) continue; // hidden pages of page-flip readers
    const vh = t.sentinel.ownerDocument.defaultView?.innerHeight ?? 0;
    if (r.bottom < -vh * s.ahead || r.top > vh * (1 + s.ahead)) continue;
    const mid = vh * 0.45;
    const d = r.top > mid ? r.top - mid : r.bottom < mid ? (mid - r.bottom) * 1.5 : 0;
    if (d < bestD) { bestD = d; best = t; }
  }
  return best;
}

async function pump(s) {
  if (s.working || s.stopped) return;
  let t = nearest(s);
  if (!t) return;
  s.working = true;
  report(s);
  let lettering = Promise.resolve();
  for (; t && !s.stopped; t = nearest(s)) {
    t.state = 'busy';
    const groups = await ask(s, 'read', { image: t.entry.id, tile: t.i });
    if (s.stopped) return;
    if (!groups) { dropEntry(s, t.el, t.entry); continue; } // the app let go of this picture: found again by a later scan
    const items = t.entry.dropped ? [] : groups.map((g) => mountGroup(t.entry.inner, g));
    // OCR of this tile overlapped the previous tile's translation; never run further ahead.
    await lettering;
    lettering = letter(s, t, items);
  }
  await lettering;
  s.working = false;
  report(s);
}

async function letter(s, t, items) {
  for (const [n, item] of items.entries()) {
    const laid = await ask(s, 'letter', { image: t.entry.id, tile: t.i, group: n });
    if (s.stopped || t.entry.dropped) return;
    if (laid) {
      paintLaid(item, laid);
      s.blocks++;
    } else item.el.remove();
    report(s);
  }
  t.state = 'done';
  t.sentinel.remove();
}

// Layers live in one #lens-root, absolutely positioned in document coordinates:
// they scroll with the page on the compositor, so nothing of ours runs while the
// visitor scrolls. They are re-placed after layout changes (timer), resizes and
// scrolling inside nested scroll boxes.
function lensRoot(doc) {
  let root = doc.getElementById('lens-root');
  if (!root) {
    root = doc.createElement('div');
    root.id = 'lens-root';
    doc.documentElement.append(root);
  }
  return root;
}

function placeLayers(s) {
  if (s.stopped) return;
  // Read every position first, then write only what moved: at most one layout.
  const roots = new Map();
  const todo = [];
  for (const [el, entry] of s.entries) {
    const doc = el.ownerDocument;
    if (!entry.layer.isConnected) lensRoot(doc).append(entry.layer); // the site rebuilt its <html>
    if (!roots.has(doc)) roots.set(doc, lensRoot(doc).getBoundingClientRect());
    todo.push([entry, el.getBoundingClientRect(), roots.get(doc)]);
  }
  for (const [entry, r, rr] of todo) {
    const tf = r.width ? `translate(${Math.round(r.left - rr.left)}px, ${Math.round(r.top - rr.top)}px) scale(${(r.width / entry.w).toFixed(4)})` : 'none';
    if (tf === entry.tf) continue;
    entry.tf = tf;
    entry.layer.style.display = r.width ? '' : 'none'; // hidden pages of page-flip readers
    if (r.width) entry.layer.style.transform = tf;
  }
}

/** Once per live document: re-place layers when something other than the page itself scrolls, or on resize; read on while it scrolls. */
function watchDoc(doc) {
  const win = doc.defaultView;
  const kick = (e) => {
    const s = session;
    if (!s || s.placeQueued) return;
    const ride = e.type === 'scroll' && (e.target === doc || e.target === doc.documentElement); // layers ride along
    s.placeQueued = true;
    win.requestAnimationFrame(() => { s.placeQueued = false; if (!ride) placeLayers(s); pump(s); });
  };
  doc.addEventListener('scroll', kick, { capture: true, passive: true });
  win.addEventListener('resize', kick, { passive: true });
}

// ---------- the app ----------
const HANDLERS = {
  open({ url }) {
    tell({ type: 'opening' });
    stop();
    // The visitor typed this address: the page's runtime must let the move pass and start its
    // move counts again. The frame stays, so Back and the "Leave site?" question still work.
    try { site.contentWindow.__lensAsked = true; } catch {}
    site.src = proxied(url);
  },
  start,
  stop,
  set({ every, original }) {
    if (!session) return;
    if (every !== undefined) setEvery(session, every);
    if (original !== undefined) setOriginal(session, original);
  },
  answer({ id, value }) { waiting.get(id)?.(value ?? null); waiting.delete(id); },
};
addEventListener('message', (e) => {
  // The server lets only the app frame this page (frame-ancestors), so the top window is the app.
  if (port || e.source !== top || e.data?.type !== 'lens-live' || e.ports.length !== 1) return;
  port = e.ports[0];
  port.onmessage = ({ data }) => HANDLERS[data.type]?.(data);
});
top.postMessage({ type: 'lens-live-up' }, '*');
