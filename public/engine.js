// The bookmarklet's engine: this page is embedded as a tiny hidden frame on other
// sites. It receives images as Blobs over one MessagePort, runs bubble detection,
// OCR and translation here (in workers), and answers with plain data to paint:
// never HTML. Any site may embed it, so every message is validated and answers
// go only to the port that was handed over.
import { LANGS, canRead, fromLangTag } from './languages.js';
import { LOW_END, canvasAltered, findBubbles, loadEngines, planTiles, readTile, translateText } from './pipeline.js';
import { layoutGroup } from './paint.js';
import { ocrCached, releaseOcr } from './ocr.js';
import { releaseTranslator, translatorCached } from './translator.js';
import { canShareCaches, cachesShared, shareAppCaches, shareIfGranted, storageAccessState } from './modelcache.js';

const TAP_WAIT = 45_000; // ms a strip waits for a tap before carrying on without it
const SHARE_WAIT = 8_000; // the model-sharing offer holds everything up, so it waits less
const MAX_BYTES = 40e6;
const MAX_SIDE = 60000;
const MAX_PIXELS = LOW_END ? 40e6 : 100e6;
const MAX_QUEUE = 4;
const IDLE_MS = 60_000; // free the models' memory when nothing arrives for a minute
const PREFS_KEY = 'lens-bookmarklet';

const $ = (id) => document.getElementById(id);
let port = null;
let closed = false;
let engines = null; // { key, translator, ocr, detect, memo }
const memos = new Map();
const queue = [];
let current = null;
let idleTimer = 0;
let stripDone = null;

const loadPrefs = () => { try { return JSON.parse(localStorage.getItem(PREFS_KEY)) ?? {}; } catch { return {}; } };
const savePrefs = (p) => { try { localStorage.setItem(PREFS_KEY, JSON.stringify(p)); } catch {} };

const post = (msg, transfer = []) => { try { port?.postMessage(msg, transfer); } catch {} };
const fail = (code, message) => Object.assign(new Error(message), { code });
const isId = (v) => Number.isSafeInteger(v) && v >= 0;
const isLang = (v) => typeof v === 'string' && Object.hasOwn(LANGS, v);
const tag = (v) => (typeof v === 'string' ? v.slice(0, 40) : '');
/** [top, bottom] in image px of what the visitor is looking at, or null. */
const focusOf = (v) => (Array.isArray(v) && v.length === 2 && v.every((n) => Number.isFinite(n)) ? [Math.max(0, v[0]), Math.max(0, v[1])].sort((a, b) => a - b) : null);

// ---------- the one tap Chrome needs inside this frame ----------
// The page makes the frame visible as a strip while this is open.
function askTap(label, text = 'Chrome needs a language pack.', action = null, wait = TAP_WAIT) {
  $('stripText').textContent = text;
  $('tap').textContent = label;
  document.body.classList.add('tap');
  post({ type: 'strip', on: true });
  return new Promise((resolve) => {
    let timer = 0;
    const finish = (answer) => {
      clearTimeout(timer);
      stripDone = null;
      document.body.classList.remove('tap');
      post({ type: 'strip', on: false });
      resolve(answer);
    };
    stripDone = finish;
    // `action` runs inside the tap itself: browsers only allow some calls from a real tap.
    $('tap').onclick = () => { try { action?.(); } finally { finish('tap'); } };
    $('skip').onclick = () => finish('skip');
    // A visitor who ignores the strip is not left waiting: carry on as if they skipped.
    timer = setTimeout(() => {
      finish('skip');
    }, wait);
  });
}

// ---------- jobs ----------
async function getBytes(job) {
  if (job.blob) return { blob: job.blob, via: 'page' };
  // Last resort: the app's server fetches the image (only its address came from the page).
  let r;
  try {
    r = await fetch(`/api/img?u=${encodeURIComponent(job.url)}`, { headers: { 'x-lens-engine': '1' }, cache: 'no-store' });
  } catch {
    throw fail('fetch', 'The app\'s server could not be reached.');
  }
  if (!r.ok || !(r.headers.get('content-type') ?? '').startsWith('image/')) {
    const body = await r.json().catch(() => ({}));
    throw fail(body.code === 'bot-check' ? 'bot-check' : 'fetch', body.error || `The image could not be fetched (HTTP ${r.status}).`);
  }
  const blob = await r.blob();
  if (blob.size > MAX_BYTES) throw fail('too-big', 'The image is too large.');
  return { blob, via: 'server' };
}

async function decode(blob) {
  let bitmap;
  try { bitmap = await createImageBitmap(blob); } catch { throw fail('decode', 'The image could not be decoded.'); }
  const { width: w, height: h } = bitmap;
  if (w < 1 || h < 1 || Math.max(w, h) > MAX_SIDE || w * h > MAX_PIXELS) {
    bitmap.close();
    throw fail('too-big', 'The image is too large for this device.');
  }
  return bitmap;
}

let lastProgress = 0;
// The OCR models and the translator download side by side: one combined figure for the pill.
const downloads = new Map(); // label -> [loaded, total]
const onProgress = (p) => {
  const label = String(p.label ?? '');
  downloads.set(label, [p.loaded ?? 0, p.total ?? 0]);
  const now = performance.now();
  if (now - lastProgress < 150 && p.progress < 1) return;
  lastProgress = now;
  let loaded = 0;
  let total = 0;
  for (const [l, t] of downloads.values()) { loaded += l; total += t; }
  post({ type: 'progress', label: downloads.size > 1 ? 'Downloading models' : label, loaded, total });
};

// Chrome can hand this frame the app's own model caches (one allow, from a real tap), so
// models downloaded on any site are reused. Asked only where it can help: the models
// are not in this site's storage yet and Chrome has not been told yes or no before.
const modelsCached = async ({ src, tgt }) => (await ocrCached(LANGS[src], LOW_END)) && translatorCached(src, tgt);
let sharingOffered = false;
async function offerSharing(job) {
  if (sharingOffered || cachesShared() || !canShareCaches()) return;
  sharingOffered = true;
  if (await modelsCached(job)) return;
  if ((await storageAccessState()) !== 'prompt') return;
  let sharing = null;
  const answer = await askTap(
    'Reuse',
    'Reuse models downloaded on other sites? Chrome will ask you to allow it.',
    () => { sharing = shareAppCaches(); },
    SHARE_WAIT,
  );
  if (answer === 'tap') await sharing;
}

async function ensureEngines(job, stale) {
  const key = `${job.src}>${job.tgt}`;
  if (engines?.key === key && engines.ocr) return engines;
  downloads.clear();
  await offerSharing(job);
  if (stale()) return null;
  if (!cachesShared() && !(await modelsCached(job))) {
    post({ type: 'notice', text: 'This browser downloads the models again for each site.' });
  }
  const loaded = await loadEngines({
    src: job.src, tgt: job.tgt, model: 'auto', parallel: true, stale, askTap, onProgress,
    onPhase: (text) => post({ type: 'phase', text }),
  });
  if (!loaded) return null;
  if (!memos.has(key)) memos.set(key, new Map());
  engines = { key, ...loaded, memo: memos.get(key) };
  return engines;
}

/** A translated block as plain data, or null when it needs no translation. */
async function makeBlock(eng, job, plan) {
  const text = await translateText({ ...eng, src: job.src, tgt: job.tgt }, plan.text);
  if (!text) return null;
  const lay = layoutGroup(plan, text, job.tgt);
  const bubble = lay.bubble && { ...lay.bubble, cells: lay.bubble.cells.slice() };
  return { masks: plan.masks, bg: lay.bg, fg: lay.fg, lines: lay.lines, pad: lay.pad, center: lay.center, rtl: lay.rtl, bubble };
}

/** Translates plans one by one and sends each block as soon as it is ready. */
async function translatePlans(eng, job, plans, stale) {
  let count = 0;
  for (const plan of plans) {
    if (stale()) return count;
    try {
      const block = await makeBlock(eng, job, plan);
      if (!block) continue;
      post({ type: 'blocks', id: job.id, blocks: [block] }, block.bubble ? [block.bubble.cells.buffer] : []);
      count++;
    } catch (e) {
      console.warn('Translation failed for block:', plan.text, e);
    }
  }
  return count;
}

async function runJob(job) {
  const stale = () => job.cancelled || closed;
  let bitmap = null;
  try {
    const { blob, via } = await getBytes(job);
    if (stale()) return;
    bitmap = await decode(blob);
    post({ type: 'start', id: job.id, w: bitmap.width, h: bitmap.height, via });
    const eng = await ensureEngines(job, stale);
    if (!eng || stale()) return;
    const k = Math.max(1, bitmap.width / 1000);
    const pg = { img: bitmap, w: bitmap.width, h: bitmap.height, k, bubbles: null };
    pg.bubbles = await findBubbles(bitmap);
    // Translation runs behind the reading and sends each block as it is done, so the
    // first lines show long before the last bubble has been read.
    let translating = Promise.resolve();
    let total = 0;
    const translate = (plans) => {
      if (!plans.length) return;
      translating = translating.then(async () => { total += await translatePlans(eng, job, plans, stale); });
    };
    const read = { ...eng, src: job.src, tgt: job.tgt, sparse: true, stale, onPlans: translate };
    const behind = [];
    for (const tile of planTiles(pg.bubbles, pg.h, k, true, Math.round(700 * k), job.focus)) {
      await behind.at(-2); // reading never runs more than a tile ahead of the translation
      if (stale()) return;
      post({ type: 'phase', text: 'Reading…' });
      translate(await readTile(read, pg, tile));
      behind.push(translating);
    }
    await translating;
    if (!stale()) post({ type: 'done', id: job.id, blocks: total });
  } catch (e) {
    if (stale()) return;
    console.warn('Engine job failed', e);
    // An OCR worker that died would fail every later job: start fresh next time.
    if (!e.code) { engines = null; releaseOcr(); }
    post({ type: 'error', id: job.id, code: e.code ?? 'engine', message: String(e?.message ?? e) });
  } finally {
    bitmap?.close();
  }
}

async function drain() {
  if (current) return;
  while (queue.length && !closed) {
    current = queue.shift();
    clearTimeout(idleTimer);
    if (!current.cancelled) await runJob(current);
    current = null;
  }
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => { engines = null; releaseOcr(); releaseTranslator(); }, IDLE_MS);
}

// ---------- messages from the page ----------
function onPage({ data: d }) {
  if (!d || typeof d !== 'object' || typeof d.type !== 'string') return;
  if (d.type === 'image') {
    const okBlob = d.blob instanceof Blob && d.blob.size > 0 && d.blob.size <= MAX_BYTES;
    const okUrl = typeof d.url === 'string' && d.url.length <= 4096 && /^https?:\/\//i.test(d.url);
    if (!isId(d.id) || !isLang(d.src) || !canRead(d.src) || !isLang(d.tgt) || okBlob === okUrl) {
      return post({ type: 'error', id: isId(d.id) ? d.id : -1, code: 'bad-request', message: 'Bad request.' });
    }
    if (queue.length >= MAX_QUEUE) return post({ type: 'error', id: d.id, code: 'busy', message: 'The engine is busy.' });
    queue.push({ id: d.id, src: d.src, tgt: d.tgt, blob: okBlob ? d.blob : null, url: okUrl ? d.url : null, focus: focusOf(d.focus), cancelled: false });
    drain();
  } else if (d.type === 'cancel' && isId(d.id)) {
    for (const j of [current, ...queue]) if (j?.id === d.id) j.cancelled = true;
    stripDone?.('cancel');
  } else if (d.type === 'prefs') {
    const prefs = loadPrefs();
    if (isLang(d.src)) prefs.src = d.src;
    if (isLang(d.tgt)) prefs.tgt = d.tgt;
    savePrefs(prefs);
  } else if (d.type === 'close') {
    close();
  }
}

function close() {
  closed = true;
  for (const j of [current, ...queue]) if (j) j.cancelled = true;
  stripDone?.('cancel');
  releaseOcr();
  releaseTranslator();
  port?.close();
  port = null;
}

// ---------- the one-time hello: page language, our port ----------
addEventListener('message', async (e) => {
  const d = e.data;
  // Only the page that embeds us, once, with exactly one port.
  if (port || e.source !== parent || !d || d.type !== 'lens-hello' || e.ports.length !== 1) return;
  port = e.ports[0];
  port.onmessage = onPage;
  const saved = loadPrefs();
  const src = [saved.src, fromLangTag(tag(d.lang))].find((l) => isLang(l) && canRead(l)) ?? null;
  const tgt = isLang(saved.tgt) ? saved.tgt : fromLangTag(tag(d.nav)) ?? 'en';
  // Chrome can give this frame the app's own model caches, so models are fetched once for all sites.
  const sharedModels = await shareIfGranted();
  post({
    type: 'ready', src, tgt, lite: LOW_END, canvasAltered: canvasAltered(), sharedModels,
    langs: Object.entries(LANGS).map(([code, l]) => [code, l.name, canRead(code)]),
  });
});

if (parent !== window) parent.postMessage({ type: 'lens-engine-up' }, '*');
