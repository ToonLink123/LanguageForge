import { LANGS, canRead, fromLangTag } from './languages.js';
import { getTranslator, releaseTranslator } from './translator.js';
import { releaseOcr } from './ocr.js';
import { mountGroup, paintGroup } from './paint.js';
import { LOW_END, findBubbles, loadEngines, planTiles, readTile as readPageTile, translateText } from './pipeline.js';
import { APP_ORIGIN, bookmarkletHref } from './bookmarklet-link.js';
import { createTextLayer } from './live-text.js';
import { browse, forgetSite, loadCookies, saveCookies, siteName } from './session.js';

const $ = (id) => document.getElementById(id);
const form = $('form'), urlIn = $('url'), srcSel = $('src'), tgtSel = $('tgt'), qualSel = $('quality');
const goBtn = $('go'), swapBtn = $('swap'), fileIn = $('file'), showOrig = $('showOriginal'), modelSel = $('model');
const statusEl = $('status'), progressEl = $('progress'), actionBtn = $('action'), engineEl = $('engine');
const empty = $('empty'), stage = $('stage'), pagesEl = $('pages'), drop = $('drop'), fab = $('fab');
const pageTitle = $('pageTitle'), pageLink = $('pageLink');
const interactBtn = $('interact'), backBtn = $('back'), forgetBtn = $('forget'), typeDialog = $('typeDialog');
const liveBtn = $('live'), scanSel = $('scanEvery'), liveFrame = $('liveFrame');

// ---------- preferences ----------
const PREFS_KEY = 'lens-translate';
const prefs = (() => { try { return JSON.parse(localStorage.getItem(PREFS_KEY)) ?? {}; } catch { return {}; } })();
srcSel.append(new Option('Auto-detect', 'auto'));
for (const [code, l] of Object.entries(LANGS)) {
  if (canRead(code)) srcSel.append(new Option(l.name, code));
  tgtSel.append(new Option(l.name, code));
}
globalThis.caches?.delete('transformers-cache').catch(() => {}); // Opus-MT / NLLB-200 files of earlier versions: up to 1 GB
srcSel.value = prefs.src ?? 'auto';
tgtSel.value = prefs.tgt ?? fromLangTag(navigator.language) ?? 'en';
qualSel.value = prefs.quality ?? '2';
modelSel.value = prefs.model ?? 'auto';
for (const sel of [srcSel, tgtSel, qualSel, modelSel]) if (sel.selectedIndex < 0) sel.selectedIndex = sel === qualSel ? 1 : 0;
// mode: 'live' | 'interact' | 'read' (read = translate a snapshot, taps peek at the original).
const savePrefs = () => localStorage.setItem(PREFS_KEY, JSON.stringify({ src: srcSel.value, tgt: tgtSel.value, quality: qualSel.value, model: modelSel.value, mode: prefs.mode }));
const saveMode = () => {
  prefs.mode = live ? 'live' : interacting ? 'interact' : 'read';
  savePrefs();
};
qualSel.addEventListener('change', savePrefs);

// MangaDex chapters (as lib/core.js accepts them, scheme optional) always use the direct image feed.
const MANGADEX_URL = /^(?:https?:\/\/)?(?:www\.)?mangadex\.org\/chapter\/[0-9a-f-]{36}(?:\/\d+)?/i;

// Some sites put a bot check in front of the page that only the visitor's own browser can pass.
// The panel explains the two ways on; it goes away when another address or image is opened.
const install = $('install'), installHome = install?.parentNode;
let botPanel = null;

function showBotCheck(url) {
  hideBotCheck();
  const el = document.createElement('section');
  el.className = 'botcheck';
  el.setAttribute('role', 'alert');
  const h = document.createElement('h2');
  h.textContent = 'This site checks that you are human';
  const p = document.createElement('p');
  p.textContent = "That check only works on the site itself, so this app can't pass it. Two ways on:";
  const ol = document.createElement('ol');
  const one = document.createElement('li'), two = document.createElement('li');
  let href = '';
  try { href = /^https?:\/\//i.test(url) ? new URL(url).href : new URL(`https://${url}`).href; } catch {}
  if (href) {
    const a = document.createElement('a');
    a.href = href;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.textContent = 'Open the site';
    one.append(a, ', pass the check, then run the bookmark on it. ');
  } else one.append('Open the site, pass the check, then run the bookmark on it. ');
  const steps = document.createElement('button');
  steps.type = 'button';
  steps.className = 'ghost-btn';
  steps.textContent = 'Show install steps';
  steps.addEventListener('click', () => {
    if (!install) return;
    el.append(install);
    install.hidden = false;
    install.querySelector('summary')?.focus();
    steps.hidden = true;
  });
  one.append(steps);
  two.append('Take a screenshot and paste it here, or use the ');
  const b = document.createElement('b');
  b.textContent = 'Image…';
  two.append(b, ' button.');
  ol.append(one, two);
  el.append(h, p, ol);
  $('main').prepend(el);
  botPanel = el;
  el.style.scrollMarginTop = `${(document.querySelector('header')?.offsetHeight ?? 0) + 8}px`; // below the sticky header
  el.scrollIntoView({ block: 'start' }); // Live had scrolled down to the frame
  setStatus('Blocked by a bot check.', false, true);
}

function hideBotCheck() {
  if (!botPanel) return;
  if (install && install.parentNode === botPanel) installHome.append(install);
  botPanel.remove();
  botPanel = null;
}

// ---------- "Add to bookmarks" ----------
// Other sites and phones can't reach localhost, so only a public https address is used as the origin.
const publicOrigin = () => {
  const h = location.hostname;
  const ok = location.protocol === 'https:' && h.includes('.') && !/^[\d.]+$/.test(h) && !/\.(local|localhost|internal|lan)$/i.test(h);
  return ok ? location.origin : APP_ORIGIN;
};
if (install) {
  const href = bookmarkletHref(publicOrigin());
  const link = $('bmLink'), copyBtn = $('bmCopy'), hint = $('bmHint');
  link.href = href;
  const say = (t) => { hint.textContent = t; };
  link.addEventListener('click', (e) => { // inside the app it would only run on this page
    e.preventDefault();
    say('Drag this link to your bookmarks bar, or tap Copy. Click it on the manga page, not here.');
  });
  copyBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(href);
    } catch {
      const t = document.createElement('textarea');
      t.value = href;
      t.style.cssText = 'position:fixed;opacity:0';
      document.body.append(t);
      t.select();
      const ok = document.execCommand?.('copy');
      t.remove();
      if (!ok) return say("Couldn't copy. Drag the link instead.");
    }
    say('Copied.');
    copyBtn.textContent = 'Copied';
    setTimeout(() => { copyBtn.textContent = 'Copy'; say(''); }, 2500);
  });
  // The visitor's own device first and open.
  const ua = navigator.userAgent;
  const device = /Android/i.test(ua) ? 'android' : /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1) ? 'ios' : 'desktop';
  const mine = install.querySelector(`details[data-device="${device}"]`);
  if (mine) {
    mine.open = true;
    mine.parentNode.prepend(mine);
  }
}

const cantRead = (code) => `${LANGS[code].name} can only be translated into: no OCR model here reads its text.`;

// Changing a language re-translates what's on screen without capturing the page again.
const retranslate = () => {
  if (live && liveOpen) return void startLiveSession();
  if (view) run({ manifest: view.manifest });
};
for (const sel of [srcSel, tgtSel, modelSel]) {
  sel.addEventListener('change', () => { savePrefs(); retranslate(); });
}
swapBtn.addEventListener('click', () => {
  if (srcSel.value === 'auto') return;
  if (!canRead(tgtSel.value)) return void setStatus(cantRead(tgtSel.value), false);
  [srcSel.value, tgtSel.value] = [tgtSel.value, srcSel.value];
  savePrefs();
  retranslate();
});

// ---------- status ----------
let runId = 0;
let busy = false;

function setStatus(text, progress, isError = false) {
  statusEl.textContent = text;
  statusEl.classList.toggle('error', isError);
  if (progress === undefined) return;
  progressEl.hidden = progress === false;
  if (progress === null) progressEl.removeAttribute('value');
  else if (typeof progress === 'number') progressEl.value = progress;
}

function setBusy(on) {
  busy = on;
  goBtn.textContent = on ? 'Stop' : 'Translate';
  goBtn.classList.toggle('stop', on);
}

function waitForClick(label) {
  actionBtn.textContent = label;
  actionBtn.hidden = false;
  return new Promise((resolve) => {
    actionBtn.onclick = () => {
      actionBtn.hidden = true;
      actionBtn.onclick = null;
      resolve();
    };
  });
}

// ---------- page view ----------
// view    = what is on screen: the capture manifest and one entry per page image.
// session = one translation pass over the view (replaced when a language changes).
let view = null;
let session = null;
let stageW = 0;

function layoutPage(pg) {
  if (!stageW) return;
  if (!pg.w) {
    pg.frame.style.width = `${Math.min(stageW, 800)}px`;
    return;
  }
  const dispW = Math.min(stageW, pg.w / pg.dpr);
  const s = dispW / pg.w;
  Object.assign(pg.frame.style, { width: `${dispW}px`, height: `${pg.h * s}px`, aspectRatio: '' });
  Object.assign(pg.page.style, { width: `${pg.w}px`, height: `${pg.h}px`, transform: `scale(${s})` });
}

new ResizeObserver(([entry]) => {
  const w = Math.floor(entry.contentRect.width);
  if (!w || w === stageW) return;
  stageW = w;
  view?.pages.forEach(layoutPage);
}).observe(stage);

function createPage(p, i, manifest) {
  const frame = document.createElement('div');
  frame.className = 'frame';
  const page = document.createElement('div');
  page.className = 'page';
  const img = new Image();
  img.alt = manifest.pages.length > 1 ? `Page ${i + 1}` : 'Rendered page';
  img.decoding = 'async';
  // Only fetch pages next to the one asked for; the rest load as they scroll in.
  if (Math.abs(i - (manifest.start ?? 0)) > 1) img.loading = 'lazy';
  const overlay = document.createElement('div');
  overlay.className = 'overlay';
  page.append(img, overlay);
  frame.append(page);

  const pg = { frame, page, img, overlay, w: p.width ?? 0, h: p.height ?? 0, dpr: p.dpr || 1, k: p.dpr || 1, loaded: false, failed: false };
  if (!pg.w) {
    frame.style.aspectRatio = '0.7';
    Object.assign(page.style, { width: '100%', height: '100%' });
  }
  img.onload = () => {
    pg.w = img.naturalWidth;
    pg.h = img.naturalHeight;
    if (!p.dpr) pg.k = Math.max(1, pg.w / 1000); // uploaded image: scale margins with its size
    pg.loaded = true;
    layoutPage(pg);
    if (session?.ready && !session.stale()) addPage(session, pg);
    session?.update();
  };
  // Manga CDNs that send CORS headers are loaded directly (pixels stay readable for OCR).
  if (p.cors) img.crossOrigin = 'anonymous';
  img.onerror = () => {
    if (p.fallback && !pg.usedFallback) {
      pg.usedFallback = true; // e.g. the CDN refused CORS: go through our proxy
      img.src = p.fallback;
      return;
    }
    pg.failed = true;
    frame.classList.add('broken');
    session?.update();
  };
  // Upstream image servers hiccup: tap a failed page to try it again.
  frame.addEventListener('click', () => {
    if (!pg.failed) return;
    pg.failed = false;
    frame.classList.remove('broken');
    const src = pg.usedFallback ? p.fallback : p.src;
    img.src = src.startsWith('data:') ? src : `${src}${src.includes('?') ? '&' : '?'}retry=${Date.now()}`;
  });
  img.src = p.src;
  return pg;
}

function showManifest(manifest) {
  if (view?.manifest === manifest) {
    for (const pg of view.pages) pg.overlay.replaceChildren();
    return;
  }
  if (view?.manifest.local) for (const p of view.manifest.pages) URL.revokeObjectURL(p.src);
  view = { manifest, pages: manifest.pages.map((p, i) => createPage(p, i, manifest)) };
  pagesEl.replaceChildren(...view.pages.map((pg) => pg.frame));
      pagesEl.classList.toggle('continuous', !!manifest.continuous); // one long page captured in pieces
    updateInteractUi();
  empty.hidden = true;
  stage.hidden = false;
  fab.hidden = false;
  // Measure now (the ResizeObserver reports a frame later) so pages get real sizes
  // before we scroll to the requested one.
  const cs = getComputedStyle(stage);
  stageW = Math.floor(stage.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight));
  pageTitle.textContent = manifest.title || manifest.url || 'Image';
  const safe = /^https?:\/\//i.test(manifest.url ?? '');
  pageLink.textContent = safe ? manifest.url : '';
  if (safe) pageLink.href = manifest.url; else pageLink.removeAttribute('href');
  view.pages.forEach(layoutPage);
  if (manifest.start) requestAnimationFrame(() => view.pages[manifest.start]?.frame.scrollIntoView({ block: 'start' }));
}

pagesEl.addEventListener('click', (e) => {
  if (interacting && view?.manifest.kind === 'screenshot') return void clickPage(e);
  e.target.closest('.tgroup')?.classList.toggle('peek');
});
showOrig.addEventListener('change', () => {
  pagesEl.classList.toggle('off', showOrig.checked);
  for (const doc of liveDocs()) doc.documentElement.classList.toggle('lens-off', showOrig.checked);
  session?.live?.text?.showOriginal(showOrig.checked);
  fab.textContent = showOrig.checked ? 'Show translation' : 'Show original';
  fab.classList.toggle('on', showOrig.checked);
});
fab.addEventListener('click', () => {
  showOrig.checked = !showOrig.checked;
  showOrig.dispatchEvent(new Event('change'));
});

const scan = document.createElement('div');
scan.className = 'scan';
function showScan(pg, y, h) {
  scan.style.top = `${y}px`;
  scan.style.height = `${h}px`;
  pg.overlay.append(scan);
}

// ---------- capture ----------
function captureParams() {
  // Render the site at the width it will be shown at: phones get the phone layout,
  // which is also far fewer pixels to OCR.
  const pad = innerWidth <= 720 ? 16 : 32;
  const width = Math.round(Math.max(360, Math.min(1280, document.documentElement.clientWidth - pad)));
  return { width, mobile: width < 820 ? '1' : '0' };
}

// ---------- interactive mode ----------
// Tap the rendered page to click it on the server (age gates, "next page",
// logins); text fields open a small input. See session.js for the state kept here.
let interacting = false;
let capturing = false;

const captureParamsFor = () => {
  const { width, mobile } = captureParams();
  return { width, mobile };
};

function updateInteractUi() {
  interactBtn.setAttribute('aria-pressed', String(interacting));
  pagesEl.classList.toggle('interacting', interacting && view?.manifest.kind === 'screenshot'); // pages/images stay tappable
  backBtn.hidden = !interacting || !browse.history.length;
  forgetBtn.hidden = !interacting || !browse.url;
}

interactBtn.addEventListener('click', () => {
  interacting = !interacting;
  if (interacting && live) { live = false; closeLive(); updateLiveUi(); }
  saveMode();
  updateInteractUi();
  if (!interacting) return;
  const m = view?.manifest;
  if (m?.kind === 'screenshot' || m?.kind === 'pages') {
    // Re-render with pop-ups kept (they are removed for reading) so they can be clicked.
    if (!browse.url) Object.assign(browse, { url: m.url, actions: [], history: [], ...(m.width ? { width: m.width, mobile: m.mobile ? '1' : '0' } : captureParamsFor()) });
    run({ url: browse.url, raw: true, actions: browse.actions });
  } else if (urlIn.value.trim()) {
    Object.assign(browse, { url: '', actions: [], history: [], ...captureParamsFor() });
    run({ url: urlIn.value.trim(), raw: true });
  } else {
    setStatus('Interactive mode: enter a URL, then tap the page to click links, buttons and pop-ups.', false);
  }
});

backBtn.addEventListener('click', () => {
  const prev = browse.history.pop();
  if (!prev) return;
  Object.assign(browse, { url: prev.url, actions: prev.actions });
  updateInteractUi();
  run({ url: prev.url, raw: true, actions: prev.actions });
});

forgetBtn.addEventListener('click', () => {
  forgetSite(browse.url);
  setStatus(`Forgot the cookies and logins saved for ${siteName(browse.url)}.`, false);
});

/** Page coordinates (CSS px of the captured layout) of a tap on the rendered page. */
function pagePoint(e) {
  const i = view?.pages.findIndex((pg) => pg.frame.contains(e.target)) ?? -1;
  if (i < 0) return null;
  const pg = view.pages[i];
  if (!pg.w) return null;
  const r = pg.frame.getBoundingClientRect();
  let top = 0;
  for (const prev of view.pages.slice(0, i)) top += prev.h / prev.dpr;
  return {
    x: (((e.clientX - r.left) / r.width) * pg.w) / pg.dpr,
    y: top + (((e.clientY - r.top) / r.height) * pg.h) / pg.dpr,
    frame: pg.frame, fx: e.clientX - r.left, fy: e.clientY - r.top,
  };
}

function clickPage(e) {
  if (view?.manifest.kind !== 'screenshot') {
    setStatus('Interactive mode works on rendered web pages. Turn it on, then open the page again.', false);
    return;
  }
  if (capturing) return void setStatus('Still loading the last click…', undefined);
  const pt = pagePoint(e);
  if (!pt) return;
  const ripple = document.createElement('div');
  ripple.className = 'ripple';
  Object.assign(ripple.style, { left: `${pt.fx}px`, top: `${pt.fy}px` });
  pt.frame.append(ripple);
  doActions([{ type: 'click', x: Math.round(pt.x), y: Math.round(pt.y) }]);
}

function doActions(steps) {
  run({ url: browse.url, raw: true, actions: [...browse.actions, ...steps], prev: { url: browse.url, actions: browse.actions } });
}

/** Bookkeeping after each capture: where we are now, and the site's cookies. */
function afterCapture(input, manifest) {
  if (manifest.kind !== 'screenshot') return;
  saveCookies(manifest.url, manifest.cookies);
  if (input.prev && manifest.url !== input.prev.url) {
    // The click navigated: the new page is the starting point; Back returns here.
    browse.history.push(input.prev);
    Object.assign(browse, { url: manifest.url, actions: [] });
  } else if (input.actions?.length) {
    browse.actions = input.actions; // same page, new state (menu, form, flipped page)
  } else {
    Object.assign(browse, { url: manifest.url, actions: [] });
  }
  if (!browse.width) Object.assign(browse, { width: manifest.width, mobile: manifest.mobile ? '1' : '0' });
  urlIn.value = browse.url;
  updateInteractUi();
}

function openTypeDialog(focus) {
  const input = typeDialog.querySelector('input');
  input.type = focus.kind === 'password' ? 'password' : 'text';
  input.value = '';
  typeDialog.querySelector('.type-label').textContent = focus.label ? `Type into “${focus.label}”` : 'Type into the selected field';
  typeDialog.showModal();
  input.focus();
}

// Enter in the field means "Type + Enter" (the form's first button is Cancel).
typeDialog.querySelector('input').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  e.preventDefault();
  typeDialog.close('enter');
});

typeDialog.addEventListener('close', () => {
  const text = typeDialog.querySelector('input').value;
  if (!['type', 'enter'].includes(typeDialog.returnValue) || !text) return;
  doActions([{ type: 'type', text }, ...(typeDialog.returnValue === 'enter' ? [{ type: 'key', key: 'Enter' }] : [])]);
});

async function fetchManifest(url, picked, { raw = false, actions = [] } = {}) {
  // POST: the site's cookies and the steps on this page travel with the request.
  const size = browse.width ? { width: browse.width, mobile: browse.mobile } : captureParams();
  const body = { url, scale: qualSel.value, ...size, raw, actions, cookies: loadCookies(url) };
  if (picked !== 'auto') body.lang = picked;
  capturing = true;
  try {
    const r = await fetch('/api/capture', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const res = await r.json().catch(() => ({}));
    if (r.status === 504 && !res.error) {
      throw new Error('The page took too long to render on the server. Try again (it is faster once the server is warm), or screenshot the page and use Image….');
    }
    if (!r.ok) throw Object.assign(new Error(res.error || `${r.status} ${r.statusText}`), { code: res.code });
    return res;
  } finally {
    capturing = false;
  }
}

// ---------- lazy, on-screen-first processing ----------
// Pages are cut into tiles. Only tiles near the viewport are read and translated,
// nearest first, so a long page or a 40-page chapter costs no more than what the
// user actually looks at.
const sentinelTile = new WeakMap();
const memos = new Map();

function newSession() {
  session?.dispose();
  const id = ++runId;
  const s = {
    id, ready: false, working: false, tiles: [], queue: new Set(), blocks: 0, t0: performance.now(), notes: '',
    stale: () => id !== runId,
    dispose() { this.io.disconnect(); this.queue.clear(); this.live?.text?.stop(); },
    update: () => {
      if (s.statusQueued) return;
      s.statusQueued = true;
      requestAnimationFrame(() => { s.statusQueued = false; renderStatus(s); });
    },
  };
  s.io = new IntersectionObserver((entries) => {
    for (const e of entries) {
      const t = sentinelTile.get(e.target);
      if (!t || t.started) continue;
      if (e.isIntersecting) s.queue.add(t); else s.queue.delete(t);
    }
    pump(s);
  }, { rootMargin: LOW_END ? '60% 0px' : '120% 0px' });
  session = s;
  return s;
}

// ---------- speech bubbles, found in a worker ----------

async function addPage(s, pg) {
  if (pg.tiledFor === s.id) return;
  pg.tiledFor = s.id;
  // Speech bubbles are found on every page (web pages hold comics too: webtoons,
  // manga viewers); tiles are never cut through one.
  if (pg.bubbles === undefined) {
    s.pendingPages = (s.pendingPages ?? 0) + 1;
    pg.bubbles = await (pg.bubblesP ??= findBubbles(pg.img));
    s.pendingPages--;
    if (s.stale() || pg.dropped) return;
  }
  for (const plan of planTiles(pg.bubbles, pg.h, pg.k, s.sparse)) {
    const t = { pg, ...plan, started: false, done: false };
    t.sentinel = document.createElement('div');
    t.sentinel.className = 'sentinel';
    t.sentinel.style.top = `${t.y}px`;
    t.sentinel.style.height = `${t.h}px`;
    pg.overlay.append(t.sentinel);
    sentinelTile.set(t.sentinel, t);
    s.tiles.push(t);
    s.io.observe(t.sentinel);
  }
}

function nearest(queue) {
  const mid = innerHeight * 0.45;
  let best = null;
  let bestD = Infinity;
  for (const t of queue) {
    const r = t.sentinel.getBoundingClientRect();
    const d = r.top > mid ? r.top - mid : r.bottom < mid ? (mid - r.bottom) * 1.5 : 0;
    if (d < bestD) { bestD = d; best = t; }
  }
  return best;
}

async function pump(s) {
  if (s.working || !s.ready || s.stale() || !s.queue.size) return;
  s.working = true;
  if (!s.live) setBusy(true); // Live sessions never end: keep the button for opening addresses
  s.update();
  let translating = Promise.resolve();
  try {
    while (s.queue.size && !s.stale()) {
      const t = nearest(s.queue);
      s.queue.delete(t);
      t.started = true;
      s.io.unobserve(t.sentinel);
      const items = await readTile(s, t);
      if (s.stale()) break;
      // OCR of this tile overlapped the previous tile's translation; never run further ahead.
      await translating;
      translating = translateTile(s, t, items);
    }
    await translating;
  } catch (e) {
    if (!s.stale()) {
      console.error(e);
      s.error = true;
      setStatus(e?.message ?? String(e), false, true);
    }
  } finally {
    s.working = false;
    scan.remove();
    if (!s.stale()) {
      if (!s.live) setBusy(false);
      s.update();
      if (s.queue.size) pump(s);
    }
  }
}

async function readTile(s, t) {
  const { pg } = t;
  const plans = await readPageTile(s, pg, t, () => showScan(pg, t.y, t.h));
  return s.stale() ? [] : plans.map((plan) => mountGroup(pg.overlay, plan));
}

// Each speech bubble gets an OCR pass of its own: cropped, cleaned of the artwork
// around it and enlarged, comic lettering reads far better than in the full page.
// Small MT models sometimes loop ("R//////…"): collapse runs and cap the length.

async function translateTile(s, t, items) {
  for (const it of items) {
    if (s.stale()) return;
    try {
      const out = await translateText(s, it.text);
      if (s.stale()) return;
      if (out) {
        paintGroup(it, out, s.tgt);
        s.blocks++;
      } else it.el.remove();
    } catch (e) {
      console.warn('Translation failed for block:', it.text, e);
      it.el.remove();
    }
    s.update();
  }
  t.done = true;
  t.sentinel.remove();
  s.update();
}

function renderStatus(s) {
  if (s.stale() || !s.ready || s.error) return;
  const total = s.tiles.length;
  const done = s.tiles.filter((t) => t.done).length;
  if (s.live) {
    const every = Number(scanSel.value) / 1000;
    const text = s.live.text.counts;
    const all = total + text.total;
    setStatus(`Live · ${s.blocks} blocks translated · checking for changes every ${every}s${s.working ? ' · reading images…' : text.done < text.total ? ' · translating text…' : ''}`, all ? (done + text.done) / all : 1);
    return;
  }
  const loading = s.pendingPages > 0 || view.pages.some((pg) => !pg.loaded && !pg.failed);
  const frac = total ? done / total : 0;
  if (s.working) {
    setStatus(`Translating what's on screen… ${s.blocks} blocks`, frac);
  } else if (done < total || loading) {
    setStatus(`${s.blocks} blocks translated · scroll and the rest translates as you read`, frac);
  } else if (!s.finished) {
    s.finished = true;
    const secs = ((performance.now() - s.t0) / 1000).toFixed(1);
    setStatus(`Done: ${s.blocks} blocks in ${secs}s${s.notes}. Tap a block to see the original.`, 1);
    if (LOW_END) { releaseOcr(); releaseTranslator(); }
  }
}

// ---------- run ----------
/** Translator + OCR engine + language detector for a session; false if it went stale. */
// ---------- Live mode (self-hosted): browse the real site, translate as it changes ----------
// The page is shown through the rewriting proxy (lib/proxy.js) in an iframe on our
// origin, so the visitor uses it normally while we read it. Every scan looks for pictures
// (large <img>/<canvas>: manga pages, banners) that are new or have changed and hands them
// to the same lazy OCR → translate → paint pipeline; the page's own text needs no OCR and
// is translated in place (live-text.js).
let live = false;
let liveAvailable = false;
let liveOpen = false; // a live page is showing
let scanTimer = 0;
let placeTimer = 0;
let docWatch = 0;
let liveStartedFor = null; // the live document the current session reads

const configReady = fetch('/api/config').then((r) => r.json()).then((c) => { liveAvailable = !!c.proxy; }).catch(() => {});

const proxied = (url) => {
  const u = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(url) ? url : `https://${url}`);
  return `/p/${u.protocol.slice(0, -1)}/${u.host}${u.pathname}${u.search}${u.hash}`;
};
const realUrl = (loc) => {
  const m = loc.pathname.match(/^\/p\/(https?)\/([^/]+)(\/.*)?$/);
  return m ? `${m[1]}://${m[2]}${m[3] ?? '/'}${loc.search}${loc.hash}` : null;
};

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
  if (live && !liveFrame.hidden) {
    try { walk(liveFrame.contentDocument, 0); } catch {}
  }
  return out;
}

function updateLiveUi() {
  liveBtn.setAttribute('aria-pressed', String(live));
  scanSel.hidden = !live;
  const showing = live && liveOpen;
  liveFrame.hidden = !showing;
  pagesEl.hidden = showing;
}

/** Leaves the live page (e.g. to show a dropped image). */
function closeLive() {
  if (!liveOpen) return;
  stopLive();
  liveOpen = false;
  clearInterval(docWatch);
  liveStartedFor = null;
  liveFrame.removeAttribute('src');
  updateLiveUi();
}

liveBtn.addEventListener('click', () => {
  if (!liveAvailable) {
    setStatus('Live mode needs the self-hosted server (npm start): it works by proxying sites, which Vercel does not allow. Interact mode works here instead.', false);
    return;
  }
  live = !live;
  if (live && interacting) { interacting = false; updateInteractUi(); }
  saveMode();
  const url = urlIn.value.trim() || view?.manifest.url;
  if (!live) {
    // Back to a translated snapshot of the page that was open.
    const wasOpen = liveOpen;
    closeLive();
    if (wasOpen && url) run({ url });
    else if (view) view.pages.forEach(layoutPage);
    return;
  }
  updateLiveUi();
  if (url) openLive(url);
  else setStatus('Live mode: enter a URL and press Translate.', false);
});

scanSel.addEventListener('change', () => {
  if (session?.live) startScanning(session);
});

function openLive(url) {
  hideBotCheck();
  if (MANGADEX_URL.test(url)) { // an SPA the proxy can't load: use the direct image feed
    history.replaceState(null, '', `?url=${encodeURIComponent(url)}`);
    Object.assign(browse, { url: '', actions: [], history: [], ...captureParamsFor() });
    return void run({ url });
  }
  let target;
  try { target = proxied(url); } catch { return void setStatus('That does not look like a valid URL.', false, true); }
  history.replaceState(null, '', `?url=${encodeURIComponent(url)}`);
  if (session && !session.live) cancel(); // a snapshot was being translated
  setStatus(`Opening ${url}…`, null);
  liveOpen = true;
  empty.hidden = true;
  stage.hidden = false;
  fab.hidden = false;
  updateLiveUi();
  liveFrame.src = target;
  // Start reading as soon as the page's HTML is in (DOMContentLoaded), not after
  // every image has loaded; this also catches navigations inside the page.
  clearInterval(docWatch);
  docWatch = setInterval(checkLiveDoc, 250);
  liveFrame.scrollIntoView({ block: 'start' });
}

function stopLive() {
  clearInterval(scanTimer);
  clearInterval(placeTimer);
  if (session?.live) cancel();
}

function checkLiveDoc() {
  if (!live || !liveOpen) return;
  let doc = null;
  try { doc = liveFrame.contentDocument; } catch {}
  if (doc ? doc === liveStartedFor || doc.readyState === 'loading' || !doc.URL.includes('/p/') : liveStartedFor === 'left') return;
  startLiveSession();
}
liveFrame.addEventListener('load', checkLiveDoc);

async function startLiveSession() {
  let doc = null;
  let real = null;
  try {
    doc = liveFrame.contentDocument;
    real = realUrl(liveFrame.contentWindow.location);
  } catch {}
  liveStartedFor = doc ?? 'left';
  if (doc?.documentElement?.hasAttribute('data-lens-botcheck')) return void showBotCheck(real || urlIn.value); // our proxy's own page for a bot check
  hideBotCheck();
  if (!doc?.documentElement) {
    setStatus('Live: that link left the proxy, so this page can\'t be read. Use Back in the page, or open the address again.', false);
    return;
  }
  if (real) {
    urlIn.value = real;
    pageTitle.textContent = doc.title || real;
    pageLink.textContent = real;
    pageLink.href = real;
  }
  if (session?.live) for (const entry of session.live.entries.values()) entry.layer.remove(); // language changed
  const s = newSession();
  s.live = { entries: new Map() };
  const tgt = tgtSel.value;
  const picked = srcSel.value;
  const src = picked === 'auto' ? fromLangTag(doc.documentElement.lang) : picked;
  srcSel.classList.remove('attention');
  if (!canRead(src) || src === tgt) {
    srcSel.classList.add('attention');
    setStatus(!src ? 'Live: pick the language of the page under "From".' : !canRead(src) ? cantRead(src) : `Live: the page says it's in ${LANGS[tgt].name}. If its text is in another language, pick it under "From".`, false);
    return;
  }
  const onModelProgress = (pr) => { if (!s.stale()) setStatus(`${pr.label} · ${Math.round(pr.progress * 100)}%`, pr.progress); };
  try {
    if (!(await prepare(s, { src, tgt, model: modelSel.value, sparse: true, onModelProgress }))) return;
  } catch (e) {
    if (!s.stale()) setStatus(e?.message ?? String(e), false, true);
    return;
  }
  s.live.text = createTextLayer({
    src, tgt,
    translate: (text) => translateText(s, text),
    onChange: () => { s.blocks++; s.update(); },
  });
  s.live.text.showOriginal(showOrig.checked);
  s.ready = true;
  startScanning(s);
}

function startScanning(s) {
  clearInterval(scanTimer);
  clearInterval(placeTimer);
  scanLive(s);
  scanTimer = setInterval(() => scanLive(s), Number(scanSel.value));
  // Content loading above an image moves it: catch up within half a second.
  placeTimer = setInterval(() => placeLayers(s), 500);
}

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

function scanLive(s) {
  if (s.stale() || !live) return;
  let budget = 3; // new images registered per scan: spreads the work on long webtoon pages
  for (const doc of liveDocs()) {
    const vh = doc.defaultView.innerHeight;
    if (!doc.querySelector('link[data-lens]')) {
      const link = doc.createElement('link');
      link.rel = 'stylesheet';
      link.href = `${location.origin}/overlay.css`; // absolute: the page's runtime leaves our own origin alone
      link.dataset.lens = '';
      doc.head?.append(link);
      doc.documentElement.classList.toggle('lens-off', showOrig.checked);
        watchLiveDoc(doc);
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
      const entry = s.live.entries.get(el);
      // Only what is on screen or about to be: a 150-image episode costs no more than a page.
      if (!entry && (r.bottom < -vh || r.top > vh * 2.5)) continue;
      if (!entry && budget <= 0) continue;
      // Images are checked by address; canvases (page-flip readers) by content.
      if (entry && isImg && entry.src === el.currentSrc) continue;
      const key = fingerprint(el);
      if (!key || (entry && entry.key === key)) continue;
      if (entry) dropEntry(s, el, entry);
      addLiveImage(s, el, w, h, key, doc, banner);
      budget--;
    }
    s.live.text.scan(doc);
  }
  for (const [el, entry] of s.live.entries) if (!el.isConnected) dropEntry(s, el, entry);
  placeLayers(s);
  s.update();
}

function addLiveImage(s, el, w, h, key, doc, banner) {
  let source = el;
  if (el.tagName === 'CANVAS') {
    // Snapshot: the reader redraws its canvas when the page flips.
    source = document.createElement('canvas');
    source.width = w;
    source.height = h;
    source.getContext('2d').drawImage(el, 0, 0);
  }
  const layer = doc.createElement('div');
  layer.className = 'lens-layer';
  const inner = doc.createElement('div');
  inner.className = 'lens-page';
  Object.assign(inner.style, { width: `${w}px`, height: `${h}px` });
  layer.append(inner);
  lensRoot(doc).append(layer);
  const pg = { frame: layer, page: inner, img: source, overlay: inner, w, h, dpr: 1, k: Math.max(1, w / 1000), loaded: true, failed: false };
  if (banner) pg.bubbles = null; // big white letters would pass for speech bubbles
  s.live.entries.set(el, { key, src: el.currentSrc, pg, layer, tf: '' });
  addPage(s, pg); // placed by placeLayers() at the end of this scan, before the next paint
}

function dropEntry(s, el, entry) {
  entry.pg.dropped = true;
  entry.layer.remove();
  s.live.entries.delete(el);
  s.tiles = s.tiles.filter((t) => t.pg !== entry.pg);
  for (const t of [...s.queue]) if (t.pg === entry.pg) s.queue.delete(t);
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
  if (s.stale() || !s.live) return;
  // Read every position first, then write only what moved: at most one layout.
  const roots = new Map();
  const todo = [];
  for (const [el, entry] of s.live.entries) {
    const doc = el.ownerDocument;
    if (!entry.layer.isConnected) lensRoot(doc).append(entry.layer); // the site rebuilt its <html>
    if (!roots.has(doc)) roots.set(doc, lensRoot(doc).getBoundingClientRect());
    todo.push([entry, el.getBoundingClientRect(), roots.get(doc)]);
  }
  for (const [entry, r, rr] of todo) {
    const tf = r.width ? `translate(${Math.round(r.left - rr.left)}px, ${Math.round(r.top - rr.top)}px) scale(${(r.width / entry.pg.w).toFixed(4)})` : 'none';
    if (tf === entry.tf) continue;
    entry.tf = tf;
    entry.layer.style.display = r.width ? '' : 'none'; // hidden pages of page-flip readers
    if (r.width) entry.layer.style.transform = tf;
  }
}

/** Once per live document: re-place layers when something other than the page itself scrolls, or on resize. */
function watchLiveDoc(doc) {
  const win = doc.defaultView;
  const kick = (e) => {
    if (e.type === 'scroll' && (e.target === doc || e.target === doc.documentElement)) return; // layers ride along
    const s = session;
    if (!s?.live || s.placeQueued) return;
    s.placeQueued = true;
    win.requestAnimationFrame(() => { s.placeQueued = false; placeLayers(s); });
  };
  doc.addEventListener('scroll', kick, { capture: true, passive: true });
  win.addEventListener('resize', kick, { passive: true });
}

async function prepare(s, { src, tgt, model, pending = null, sparse, onModelProgress }) {
  s.src = src;
  s.tgt = tgt;
  s.sparse = sparse;
  const engines = await loadEngines({
    src, tgt, model, pending, onProgress: onModelProgress,
    stale: s.stale,
    onPhase: (text) => setStatus(text, null),
    askTap: (label) => {
      setStatus('Chrome needs one tap to download the on-device language pack.', false);
      return waitForClick(label);
    },
  });
  if (!engines) return false;
  Object.assign(s, engines);
  const memoKey = `${src}>${tgt}:${model}`;
  if (!memos.has(memoKey)) memos.set(memoKey, new Map());
  s.memo = memos.get(memoKey);
  engineEl.textContent = `${LANGS[src].name} → ${LANGS[tgt].name} · OCR: ${s.ocr.name} · ${s.translator.name}`;
  return true;
}

async function run(input) {
  closeLive();
  hideBotCheck();
  const s = newSession();
  const tgt = tgtSel.value;
  const picked = srcSel.value;
  const model = modelSel.value;
  const onModelProgress = (p) => { if (!s.stale()) setStatus(`${p.label} · ${Math.round(p.progress * 100)}%`, p.progress); };
  // Start the translator while we still hold the click's user activation
  // (Chrome needs it to download a language pack for its built-in translator).
  const early = picked !== 'auto' && picked !== tgt ? getTranslator(picked, tgt, model, onModelProgress) : null;
  early?.catch(() => {});

  setBusy(true);
  actionBtn.hidden = true;
  engineEl.textContent = '';
  srcSel.classList.remove('attention');

  try {
    let manifest = input.manifest;
    if (!manifest && input.url) {
      setStatus(input.actions?.length ? 'Clicking on the page…' : `Opening ${input.url}…`, null);
      manifest = await fetchManifest(input.url, picked, input);
      if (!s.stale()) afterCapture(input, manifest);
    }
    manifest ??= { kind: 'image', local: true, title: input.name ?? 'Image', url: '', lang: '', pages: [{ src: URL.createObjectURL(input.blob), dpr: 0 }] };
    if (s.stale()) return;
    // Same page after a click (menu opened, form filled): keep the reading position.
    const keepScroll = view?.manifest.url && view.manifest.url === manifest.url ? scrollY : null;
    showManifest(manifest);
    if (keepScroll !== null) requestAnimationFrame(() => scrollTo(0, keepScroll));
    if (manifest.focus && interacting) openTypeDialog(manifest.focus);

    const src = picked === 'auto' ? fromLangTag(manifest.lang) : picked;
    if (!canRead(src) || src === tgt) {
      srcSel.classList.add('attention');
      setStatus(!src
        ? (manifest.kind === 'image' ? 'Pick the language of the text under "From".' : `Couldn't tell the page's language${manifest.lang ? ` ("${manifest.lang}")` : ''} — pick it under "From".`)
        : !canRead(src) ? cantRead(src) : `The page says it's in ${LANGS[tgt].name}. If the text (e.g. inside images) is in another language, pick it under "From".`, false);
      setBusy(false);
      return;
    }
    if (!(await prepare(s, { src, tgt, model, pending: src === picked ? early : null, sparse: manifest.kind !== 'screenshot', onModelProgress }))) return;
    const declared = manifest.kind === 'screenshot' ? fromLangTag(manifest.lang) : null;
    if (manifest.truncated) s.notes += ' · page cut at max height';
    if (declared && declared !== src) s.notes += ` · the page declares lang="${manifest.lang}"`;

    s.ready = true;
    for (const pg of view.pages) if (pg.loaded) addPage(s, pg);
    setBusy(false);
    s.update();
  } catch (e) {
    if (s.stale()) return;
    console.error(e);
    setBusy(false);
    if (e?.code === 'bot-check' && input.url) showBotCheck(input.url);
    else setStatus(e?.message ?? String(e), false, true);
  }
}

function cancel() {
  session?.dispose();
  runId++;
  scan.remove();
  setBusy(false);
  setStatus('Stopped.', false);
}

// ---------- inputs ----------
form.addEventListener('submit', (e) => {
  e.preventDefault();
  if (busy) return cancel();
  const url = urlIn.value.trim();
  if (!url) return;
  history.replaceState(null, '', `?url=${encodeURIComponent(url)}`);
  if (live) return void openLive(url);
  Object.assign(browse, { url: '', actions: [], history: [], ...captureParamsFor() });
  run({ url, raw: interacting && !MANGADEX_URL.test(url) });
});

document.querySelectorAll('.examples button').forEach((b) => b.addEventListener('click', () => {
  urlIn.value = b.dataset.url;
  srcSel.value = b.dataset.src;
  savePrefs();
  form.requestSubmit();
}));

fileIn.addEventListener('change', () => {
  const f = fileIn.files?.[0];
  if (f) run({ blob: f, name: f.name });
  fileIn.value = '';
});

document.addEventListener('paste', (e) => {
  const f = [...(e.clipboardData?.files ?? [])].find((x) => x.type.startsWith('image/'));
  if (!f) return;
  e.preventDefault();
  run({ blob: f, name: 'Pasted image' });
});

const hasFiles = (e) => [...(e.dataTransfer?.types ?? [])].includes('Files');
window.addEventListener('dragover', (e) => { if (hasFiles(e)) { e.preventDefault(); drop.hidden = false; } });
drop.addEventListener('dragleave', () => { drop.hidden = true; });
window.addEventListener('drop', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  drop.hidden = true;
  const f = [...e.dataTransfer.files].find((x) => x.type.startsWith('image/'));
  if (f) run({ blob: f, name: f.name });
});

// People click through what they read (next page, age checks, logins), so an
// interactive mode is the default: Live where this server can proxy sites,
// Interact where it can't (Vercel). Turning both off is remembered.
const initial = new URLSearchParams(location.search).get('url');
configReady.then(() => {
  const mode = prefs.mode ?? 'live';
  live = mode === 'live' && liveAvailable;
  interacting = !live && mode !== 'read';
  updateLiveUi();
  updateInteractUi();
  if (initial) {
    urlIn.value = initial;
    form.requestSubmit();
  }
});
