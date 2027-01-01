import { LANGS, canRead, fromLangTag } from './languages.js';
import { getTranslator, releaseTranslator, translatorCached } from './translator.js';
import { releaseOcr } from './ocr.js';
import { mountGroup, paintGroup } from './paint.js';
import { LOW_END, findBubbles, loadEngines, planTiles, readTile as readPageTile, translateText } from './pipeline.js';
import { APP_ORIGIN, bookmarkletHref } from './bookmarklet-link.js';
import { createTextLayer } from './live-text.js';
import { browse, forgetSite, loadCookies, saveCookies, siteName } from './session.js';

const $ = (id) => document.getElementById(id);
const form = $('form'), urlIn = $('url'), srcSel = $('src'), tgtSel = $('tgt'), qualSel = $('quality');
const goBtn = $('go'), swapBtn = $('swap'), fileIn = $('file'), showOrig = $('showOriginal'), modelSel = $('model');
const statusEl = $('status'), progressEl = $('progress'), actionBtn = $('action'), engineEl = $('engine'), modeHint = $('modeHint');
const empty = $('empty'), stage = $('stage'), pagesEl = $('pages'), drop = $('drop'), fab = $('fab');
const interactBtn = $('interact'), readBtn = $('read'), backBtn = $('back'), forgetBtn = $('forget'), typeDialog = $('typeDialog');
const liveBtn = $('live'), scanSel = $('scanEvery'), liveFrame = $('liveFrame');

// A live page once could leave a service worker on this origin, scoped to "/". Worker scripts
// are answered with one that removes itself now; also drop every registration still here
// (the app has none of its own) and reload once so the open tab stops being answered by it.
navigator.serviceWorker?.getRegistrations?.().then(async (regs) => {
  try {
    if (!regs.length) return sessionStorage.removeItem('lens-sw-reload');
    const controlled = !!navigator.serviceWorker.controller;
    await Promise.all(regs.map((r) => r.unregister().catch(() => {})));
    if (controlled && !sessionStorage.getItem('lens-sw-reload')) {
      sessionStorage.setItem('lens-sw-reload', '1');
      location.reload();
    }
  } catch {}
}).catch(() => {});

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
const savePrefs = () => {
  swapBtn.disabled = srcSel.value === 'auto';
  localStorage.setItem(PREFS_KEY, JSON.stringify({ src: srcSel.value, tgt: tgtSel.value, quality: qualSel.value, model: modelSel.value, mode: prefs.mode }));
};
swapBtn.disabled = srcSel.value === 'auto';
const saveMode = () => {
  prefs.mode = live ? 'live' : interacting ? 'interact' : 'read';
  savePrefs();
};
qualSel.addEventListener('change', savePrefs);

// MangaDex chapters (as lib/core.js accepts them, scheme optional) always use the direct image feed.
const MANGADEX_URL = /^(?:https?:\/\/)?(?:www\.)?mangadex\.org\/chapter\/[0-9a-f-]{36}(?:\/\d+)?/i;

// Some sites put a bot check in front of the page that only the visitor's own browser can pass.
// The panel says so and holds the bookmark section; it goes away when another address or
// image is opened.
const install = $('install'), installHome = install.parentNode, installNext = install.nextElementSibling;
let botPanel = null;

function showBotCheck(url) {
  hideBotCheck();
  const el = document.createElement('section');
  el.className = 'botcheck';
  const note = document.createElement('div');
  note.setAttribute('role', 'alert');
  const h = document.createElement('h2');
  h.textContent = 'Blocked by a bot check.';
  const p = document.createElement('p');
  let href = '';
  try { href = /^https?:\/\//i.test(url) ? new URL(url).href : new URL(`https://${url}`).href; } catch {}
  if (href) {
    const a = document.createElement('a');
    a.href = href;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.textContent = 'Open the site';
    p.append(a);
  } else p.append('Open the site');
  p.append(', pass the check, then run the bookmark there. Or paste a screenshot here.');
  note.append(h, p);
  el.append(note, install);
  $('main').prepend(el);
  botPanel = el;
  setStatus('', false);
  el.scrollIntoView({ block: 'start' }); // Live had scrolled down to the frame
}

function hideBotCheck() {
  if (!botPanel) return;
  installHome.insertBefore(install, installNext);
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
{
  const href = bookmarkletHref(publicOrigin());
  const link = $('bmLink'), hint = $('bmHint');
  link.href = href;
  const say = (t) => { hint.textContent = t; };
  link.addEventListener('click', (e) => { // inside the app it would only run on this page
    e.preventDefault();
    say('Drag or copy it.');
  });
  $('bmCopy').addEventListener('click', async () => {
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
      if (!ok) return say("Couldn't copy. Drag it.");
    }
    say('Copied.');
    setTimeout(() => say(''), 2500);
  });
  // Only the steps for the visitor's own device.
  const ua = navigator.userAgent;
  const device = /Android/i.test(ua) ? 'android' : /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1) ? 'ios' : 'desktop';
  for (const steps of install.querySelectorAll('[data-device]')) steps.hidden = steps.dataset.device !== device;
  $('bmFirefox').hidden = !(device === 'android' && /Firefox/.test(ua));
}

translatorCached('en', 'ja').then((cached) => { $('firstUse').hidden = cached; });

const cantRead = (code) => `${LANGS[code].name} can't be read, only translated into.`;
/** Why a page can't be translated yet: its language is unknown, unreadable or already the target. */
const askLanguage = (src, tgt) => (!src ? 'Pick the language of the text.'
  : !canRead(src) ? cantRead(src)
  : `This page is already in ${LANGS[tgt].name}. If not, pick its language.`);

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

/** `progress`: 0 to 1 shows the bar, false or null hides it, undefined leaves it as it is. */
function setStatus(text, progress, isError = false) {
  statusEl.textContent = text;
  statusEl.classList.toggle('error', isError);
  if (progress === undefined) return;
  progressEl.hidden = typeof progress !== 'number' || progress >= 1;
  if (!progressEl.hidden) progressEl.value = progress;
}

function setBusy(on) {
  busy = on;
  goBtn.textContent = on ? 'Stop' : 'Translate';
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

/** From the start page to the reading view. */
function leaveHome() {
  empty.hidden = true;
  stage.hidden = false;
  fab.hidden = false;
  document.body.classList.remove('home');
}

const setTitle = (t) => { document.title = t ? `${t} · Lens Translate` : 'Lens Translate'; };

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
  leaveHome();
  // Measure now (the ResizeObserver reports a frame later) so pages get real sizes
  // before we scroll to the requested one.
  const cs = getComputedStyle(stage);
  stageW = Math.floor(stage.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight));
  setTitle(manifest.title || manifest.url);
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
  fab.textContent = showOrig.checked ? 'Translation' : 'Original';
});
fab.addEventListener('click', () => {
  showOrig.checked = !showOrig.checked;
  showOrig.dispatchEvent(new Event('change'));
});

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

function updateModes() {
  for (const [btn, on] of [[liveBtn, live], [interactBtn, interacting], [readBtn, !live && !interacting]]) {
    btn.setAttribute('aria-pressed', String(on));
    if (on) modeHint.textContent = btn.title;
  }
}

function updateInteractUi() {
  updateModes();
  pagesEl.classList.toggle('interacting', interacting && view?.manifest.kind === 'screenshot'); // pages/images stay tappable
  backBtn.hidden = !interacting || !browse.history.length;
  forgetBtn.hidden = !interacting || !browse.url;
}

interactBtn.addEventListener('click', () => {
  if (interacting) return;
  const livePage = live && liveOpen && urlIn.value.trim();
  interacting = true;
  if (live) { live = false; closeLive(); updateLiveUi(); }
  saveMode();
  updateInteractUi();
  const m = livePage ? null : view?.manifest; // what was captured before Live is not the page on screen
  if (m?.kind === 'screenshot' || m?.kind === 'pages') {
    // Re-render with pop-ups kept (they are removed for reading) so they can be clicked.
    if (!browse.url) Object.assign(browse, { url: m.url, actions: [], history: [], ...(m.width ? { width: m.width, mobile: m.mobile ? '1' : '0' } : captureParamsFor()) });
    run({ url: browse.url, raw: true, actions: browse.actions });
  } else if (urlIn.value.trim()) {
    Object.assign(browse, { url: '', actions: [], history: [], ...captureParamsFor() });
    run({ url: urlIn.value.trim(), raw: true });
  }
});

readBtn.addEventListener('click', () => {
  if (live) {
    // Back to a translated snapshot of the page that was open.
    const url = liveOpen && (urlIn.value.trim() || view?.manifest.url);
    live = false;
    closeLive();
    updateLiveUi();
    if (url) run({ url });
    else view?.pages.forEach(layoutPage);
  } else interacting = false;
  saveMode();
  updateInteractUi();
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
  setStatus(`Forgot ${siteName(browse.url)}.`, false);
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
  if (capturing) return void setStatus('Still loading…');
  const pt = pagePoint(e);
  if (!pt) return;
  const mark = document.createElement('div');
  mark.className = 'tap-mark';
  Object.assign(mark.style, { left: `${pt.fx}px`, top: `${pt.fy}px` });
  pt.frame.append(mark);
  doActions([{ type: 'click', x: Math.round(pt.x), y: Math.round(pt.y) }]);
}

function doActions(steps) {
  run({ url: browse.url, raw: true, actions: [...browse.actions, ...steps], prev: { url: browse.url, actions: browse.actions } });
}

/** Bookkeeping after each capture: where we are now, and the site's cookies. */
function afterCapture(input, manifest) {
  if (manifest.kind !== 'screenshot') return;
  saveCookies(manifest.url, manifest.cookies, input.url);
  if (input.prev && manifest.url !== input.prev.url) {
    // The click navigated: the new page is the starting point; Back returns here.
    browse.history.push(input.prev);
    Object.assign(browse, { url: manifest.url, actions: [] });
  } else if (input.actions?.length) {
    // Same page, new state (menu, form, flipped page). `on`: see runActions in lib/core.js.
    browse.actions = input.actions.map((a, i) => (manifest.hits?.[i] ? { ...a, on: manifest.hits[i] } : a));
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
  typeDialog.querySelector('.type-label').textContent = focus.label || (focus.kind === 'password' ? 'Password' : 'Text');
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

let captureAbort = null;
/** Tells the server to stop the capture in flight (pressing Stop, leaving the page, starting another). */
function abortCapture() {
  captureAbort?.abort();
  captureAbort = null;
  capturing = false;
}

async function fetchManifest(url, picked, { raw = false, actions = [] } = {}) {
  // POST: the site's cookies and the steps on this page travel with the request.
  const size = browse.width ? { width: browse.width, mobile: browse.mobile } : captureParams();
  const body = { url, scale: qualSel.value, ...size, raw, actions, cookies: loadCookies(url) };
  if (picked !== 'auto') body.lang = picked;
  abortCapture();
  const ac = new AbortController();
  captureAbort = ac;
  capturing = true;
  try {
    const r = await fetch('/api/capture', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: ac.signal });
    const res = await r.json().catch(() => ({}));
    if (r.status === 504 && !res.error) {
      throw new Error('The page took too long. Try again, or paste a screenshot of it.');
    }
    if (!r.ok) throw Object.assign(new Error(res.error || `${r.status} ${r.statusText}`), { code: res.code });
    return res;
  } finally {
    if (captureAbort === ac) {
      captureAbort = null;
      capturing = false;
    }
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
    id, ready: false, working: false, tiles: [], queue: new Set(), blocks: 0, notes: '',
    stale: () => id !== runId,
    dispose() { this.io.disconnect(); this.queue.clear(); this.live?.text?.stop(); actionBtn.hidden = true; },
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
    if (!s.stale()) {
      if (!s.live) setBusy(false);
      s.update();
      if (s.queue.size) pump(s);
    }
  }
}

async function readTile(s, t) {
  const { pg } = t;
  const plans = await readPageTile(s, pg, t);
  return s.stale() ? [] : plans.map((plan) => mountGroup(pg.overlay, plan));
}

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
    const text = s.live.text.counts;
    const translating = text.done < text.total;
    setStatus(s.working ? 'Reading images…' : translating ? 'Translating…' : `${s.blocks ? `${s.blocks} translated` : ''}${s.notes}`,
      (s.working || translating) && (done + text.done) / (total + text.total));
    return;
  }
  const loading = s.pendingPages > 0 || view.pages.some((pg) => !pg.loaded && !pg.failed);
  if (s.working) {
    setStatus('Reading…', total ? done / total : 0);
  } else if (done < total || loading) {
    setStatus(s.blocks ? `${s.blocks} translated` : '', false);
  } else if (!s.finished) {
    s.finished = true;
    setStatus(`${s.blocks ? `${s.blocks} translated` : 'No text found'}${s.notes}`, 1);
    if (LOW_END) { releaseOcr(); releaseTranslator(); }
  }
}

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
let liveAddress = ''; // its real address, as last seen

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
  updateModes();
  $('scanRow').hidden = !live;
  const showing = live && liveOpen;
  document.body.classList.toggle('live', showing);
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
  if (live) return;
  live = true;
  interacting = false;
  saveMode();
  updateInteractUi();
  updateLiveUi();
  const url = urlIn.value.trim() || view?.manifest.url;
  if (url) openLive(url);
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
  try { target = proxied(url); } catch { return void setStatus('Not a valid URL.', false, true); }
  history.replaceState(null, '', `?url=${encodeURIComponent(url)}`);
  if (session && !session.live) cancel(); // a snapshot was being translated
  setStatus('Loading…', null);
  liveOpen = true;
  leaveHome();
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

/** Single-page sites go to another page without loading a document: Interact and Read must open that one. */
function followAddress(doc) {
  const real = realUrl(doc.defaultView.location);
  if (!real) return;
  setTitle(doc.title || real);
  // Only within the site it came from: a page must not pass for another one.
  if (real === liveAddress || !liveAddress || new URL(real).origin !== new URL(liveAddress).origin) return;
  if (urlIn.value === liveAddress) urlIn.value = real; // else another address is being typed
  liveAddress = real;
}

function checkLiveDoc() {
  if (!live || !liveOpen) return;
  let doc = null;
  try { doc = liveFrame.contentDocument; } catch {}
  if (doc && doc === liveStartedFor) return void followAddress(doc);
  if (doc ? doc.readyState === 'loading' || !doc.URL.includes('/p/') : liveStartedFor === 'left') return;
  startLiveSession();
}
liveFrame.addEventListener('load', checkLiveDoc);

async function startLiveSession() {
  let doc = null;
  let real = null;
  try {
    doc = liveFrame.contentDocument;
    real = realUrl(liveFrame.contentWindow.location);
    // A page can point its address at another site while it loads (Navigation API intercept, history
    // from a blank frame). The address the proxy loaded is the one it really is.
    const loaded = liveFrame.contentWindow.__lensProxy?.real;
    if (loaded) real = loaded;
  } catch {}
  liveStartedFor = doc ?? 'left';
  if (doc?.documentElement?.hasAttribute('data-lens-botcheck')) return void showBotCheck(real || urlIn.value); // our proxy's own page for a bot check
  hideBotCheck();
  if (!doc?.documentElement) {
    setStatus('That link left Live mode. Go back, or open the address again.', false);
    return;
  }
  if (real) {
    liveAddress = urlIn.value = real;
    setTitle(doc.title || real);
  }
  if (session?.live) for (const entry of session.live.entries.values()) entry.layer.remove(); // language changed
  const s = newSession();
  s.live = { entries: new Map() };
  if ('lensStill' in doc.documentElement.dataset) s.notes = ' · The page kept reloading: its scripts are off.'; // see proxy-rt.js
  const tgt = tgtSel.value;
  const picked = srcSel.value;
  const src = picked === 'auto' ? fromLangTag(doc.documentElement.lang) : picked;
  srcSel.classList.remove('attention');
  if (!canRead(src) || src === tgt) {
    srcSel.classList.add('attention');
    setStatus(askLanguage(src, tgt), false);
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

/** Translator + OCR engine + language detector for a session; false if it went stale. */
async function prepare(s, { src, tgt, model, pending = null, sparse, onModelProgress }) {
  s.src = src;
  s.tgt = tgt;
  s.sparse = sparse;
  const engines = await loadEngines({
    src, tgt, model, pending, onProgress: onModelProgress,
    stale: s.stale,
    onPhase: (text) => setStatus(text, null),
    askTap: (label) => {
      setStatus('Chrome needs a language pack.', false);
      return waitForClick(label);
    },
  });
  if (!engines) return false;
  Object.assign(s, engines);
  const memoKey = `${src}>${tgt}:${model}`;
  if (!memos.has(memoKey)) memos.set(memoKey, new Map());
  s.memo = memos.get(memoKey);
  engineEl.textContent = model === 'auto' && s.translator.name === 'Chrome' ? "Using Chrome. PLaMo 3 can't translate this here." : '';
  return true;
}

// ---------- run ----------
async function run(input) {
  abortCapture();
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
      setStatus('Loading…', null);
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
      setStatus(askLanguage(src, tgt), false);
      setBusy(false);
      return;
    }
    if (!(await prepare(s, { src, tgt, model, pending: src === picked ? early : null, sparse: manifest.kind !== 'screenshot', onModelProgress }))) return;
    const declared = manifest.kind === 'screenshot' ? fromLangTag(manifest.lang) : null;
    if (manifest.truncated) s.notes += ' · page cut short';
    if (declared && declared !== src) s.notes += ` · page says ${LANGS[declared].name}`;

    s.ready = true;
    for (const pg of view.pages) if (pg.loaded) addPage(s, pg);
    setBusy(false);
    s.update();
  } catch (e) {
    if (s.stale() || e?.name === 'AbortError') return;
    console.error(e);
    setBusy(false);
    if (e?.code === 'bot-check' && input.url) showBotCheck(input.url);
    else setStatus(e?.message ?? String(e), false, true);
  }
}

function cancel() {
  abortCapture();
  session?.dispose();
  runId++;
  setBusy(false);
  setStatus('', false);
}

let captureOnLeave = false;
window.addEventListener('pagehide', () => {
  captureOnLeave = !!captureAbort;
  abortCapture();
});
window.addEventListener('pageshow', (e) => {
  if (e.persisted && captureOnLeave) {
    captureOnLeave = false;
    cancel();
  }
});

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
  liveBtn.hidden = !liveAvailable;
  updateLiveUi();
  updateInteractUi();
  if (initial) {
    urlIn.value = initial;
    form.requestSubmit();
  }
});
