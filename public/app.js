import { LANGS, canRead, fromLangTag } from './languages.js';
import { getTranslator, releaseTranslator, translatorCached } from './translator.js';
import { releaseOcr } from './ocr.js';
import { mountGroup, paintGroup } from './paint.js';
import { LOW_END, findBubbles, loadEngines, planTiles, readTile as readPageTile, translateText } from './pipeline.js';
import { APP_ORIGIN, bookmarkletHref } from './bookmarklet-link.js';
import { createLiveFrame } from './live-host.js';
import { browse, forgetSite, loadCookies, saveCookies, siteName } from './session.js';

const $ = (id) => document.getElementById(id);
const form = $('form'), urlIn = $('url'), srcSel = $('src'), tgtSel = $('tgt'), qualSel = $('quality');
const goBtn = $('go'), swapBtn = $('swap'), fileIn = $('file'), showOrig = $('showOriginal'), modelSel = $('model');
const statusEl = $('status'), progressEl = $('progress'), actionBtn = $('action'), engineEl = $('engine'), modeHint = $('modeHint');
const empty = $('empty'), stage = $('stage'), pagesEl = $('pages'), drop = $('drop'), fab = $('fab');
const interactBtn = $('interact'), readBtn = $('read'), backBtn = $('back'), forgetBtn = $('forget'), typeDialog = $('typeDialog');
const liveBtn = $('live'), scanSel = $('scanEvery');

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
  if (live && liveOpen) return void startLiveSession(livePage);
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
  if (session?.live) liveFrame.set({ original: showOrig.checked });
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
  const liveUrl = live && liveOpen && urlIn.value.trim();
  interacting = true;
  if (live) { live = false; closeLive(); updateLiveUi(); }
  saveMode();
  updateInteractUi();
  const m = liveUrl ? null : view?.manifest; // what was captured before Live is not the page on screen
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
    dispose() { this.io.disconnect(); this.queue.clear(); if (this.live) liveFrame.stop(); actionBtn.hidden = true; },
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
  setBusy(true);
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
      setBusy(false);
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
// The site runs in a frame on an origin of its own (lib/live-server.js), so it can't touch this
// page or what it stores. live-page.js, in that frame, finds what is new on the page; it is read
// and translated here (live-host.js).
let live = false;
let liveOrigin = null; // where Live pages are served, or null where there is no Live mode
let liveOpen = false; // a live page is showing
let livePage = null; // what the frame last reported, see live-host.js
let liveAddress = ''; // its real address, as last seen

const configReady = fetch('/api/config').then((r) => r.json())
  // app: how the server sees this page's address. Behind a tunnel or a port mapping it may not know ours.
  .then((c) => {
    if (c.proxy && c.app === location.origin) liveOrigin = c.live;
    else if ((c.proxy || c.reason === 'address') && prefs.mode === 'live') setStatus('Live needs an address of its own here. See "Phones" in the README.', false);
  }).catch(() => {});

const liveFrame = createLiveFrame(stage, {
  page: startLiveSession,
  address(url, title, lang) { // a single-page site went to another page without loading one
    if (!url || !liveOpen) return;
    setTitle(title || url);
    if (livePage) { livePage.title = title; if (lang) livePage.lang = lang; }
    // Only within the site it came from: a page must not pass for another one.
    if (url === liveAddress || !liveAddress) return;
    try { if (new URL(url).origin !== new URL(liveAddress).origin) return; } catch { return; }
    if (urlIn.value === liveAddress) urlIn.value = url; // else another address is being typed
    if (livePage) livePage.url = url;
    liveAddress = url;
  },
  state: (state) => { if (session?.live && session.ready && !session.error) renderLive(session, state); },
  error: (e) => { if (session?.live) { session.error = true; setStatus(e?.message ?? String(e), false, true); } },
  hung: () => setStatus('The last page stopped responding. Starting Live again…', null),
  down: () => setStatus(`Live couldn't start at ${liveOrigin}. Is that port blocked, or used by something else?`, false, true),
});

function updateLiveUi() {
  updateModes();
  $('scanRow').hidden = !live;
  const showing = live && liveOpen;
  document.body.classList.toggle('live', showing);
  pagesEl.hidden = showing;
}

/** Leaves the live page (e.g. to show a dropped image). */
function closeLive() {
  if (!liveOpen) return;
  if (session?.live) cancel();
  liveOpen = false;
  livePage = null;
  liveFrame.close();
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

scanSel.addEventListener('change', () => liveFrame.set({ every: Number(scanSel.value) }));

function openLive(url) {
  hideBotCheck();
  if (MANGADEX_URL.test(url)) { // an SPA the proxy can't load: use the direct image feed
    history.replaceState(null, '', `?url=${encodeURIComponent(url)}`);
    Object.assign(browse, { url: '', actions: [], history: [], ...captureParamsFor() });
    return void run({ url });
  }
  try { new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(url) ? url : `https://${url}`); } catch { return void setStatus('Not a valid URL.', false, true); }
  history.replaceState(null, '', `?url=${encodeURIComponent(url)}`);
  if (session) cancel();
  setStatus('Loading…', null);
  liveOpen = true;
  leaveHome();
  updateLiveUi();
  liveFrame.open(liveOrigin, url);
  stage.scrollIntoView({ block: 'start' });
}

function renderLive(s, { reading, translating, blocks, done, total }) {
  setStatus(reading ? 'Reading images…' : translating ? 'Translating…' : `${blocks ? `${blocks} translated` : ''}${s.notes}`,
    (reading || translating) && done / total);
}

/** The frame shows a new page (or the language changed): translate it. */
async function startLiveSession(page) {
  if (!page || !live || !liveOpen) return;
  const samePage = page === livePage; // the language changed under the page already showing
  livePage = page;
  if (page.botCheck) return void showBotCheck(page.url || urlIn.value); // our proxy's own page for a bot check
  hideBotCheck();
  if (page.left) return void setStatus('That link left Live mode. Go back, or open the address again.', false);
  if (page.url && !samePage) {
    liveAddress = urlIn.value = page.url;
    setTitle(page.title || page.url);
  }
  const s = newSession();
  s.live = true;
  if (page.still) s.notes = ' · The page kept reloading: its scripts are off.'; // see proxy-rt.js
  const tgt = tgtSel.value;
  const picked = srcSel.value;
  const src = picked === 'auto' ? fromLangTag(page.lang) : picked;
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
  s.ready = true;
  liveFrame.start(s.id, page.page, s, { every: Number(scanSel.value), original: showOrig.checked, ahead: LOW_END ? 0.6 : 1.2 });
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
  live = mode === 'live' && !!liveOrigin;
  interacting = !live && mode !== 'read';
  liveBtn.hidden = !liveOrigin;
  updateLiveUi();
  updateInteractUi();
  if (initial) {
    urlIn.value = initial;
    form.requestSubmit();
  }
});
