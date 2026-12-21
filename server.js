// Local server: serves the app and renders target pages to PNG with a headless
// Chromium (your installed Chrome/Edge). OCR and translation happen in the browser.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dns from 'node:dns/promises';
import net from 'node:net';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import puppeteer from 'puppeteer-core';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');
const PORT = Number(process.env.PORT) || 5050;
const HOST = process.env.HOST || '127.0.0.1';
const ALLOW_PRIVATE = process.env.ALLOW_PRIVATE === '1';
const MAX_HEIGHT = Number(process.env.MAX_PAGE_HEIGHT) || 8000; // CSS px
const MAX_CONCURRENT = Number(process.env.MAX_CONCURRENT) || 2;
const KEEP_OVERLAYS = process.env.KEEP_OVERLAYS === '1';
const CACHE_TTL = 15 * 60_000;
const API_UA = 'LensTranslate/1.0 (on-device page translator)';
const NAV_TIMEOUT = 30_000;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
};

// COOP + COEP(credentialless) make the page cross-origin isolated so the
// fallback translation model can use multi-threaded WASM.
const BASE_HEADERS = {
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-embedder-policy': 'credentialless',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const firstLine = (e) => String(e?.message ?? e).split('\n')[0];

function findBrowser() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const env = process.env;
  const candidates = {
    win32: [
      `${env.PROGRAMFILES}\\Google\\Chrome\\Application\\chrome.exe`,
      `${env['PROGRAMFILES(X86)']}\\Google\\Chrome\\Application\\chrome.exe`,
      `${env.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe`,
      `${env['PROGRAMFILES(X86)']}\\Microsoft\\Edge\\Application\\msedge.exe`,
      `${env.PROGRAMFILES}\\Microsoft\\Edge\\Application\\msedge.exe`,
    ],
    darwin: [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    ],
    linux: [
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/bin/microsoft-edge',
      '/snap/bin/chromium',
    ],
  }[process.platform] ?? [];
  return candidates.find((p) => p && !p.startsWith('undefined') && existsSync(p));
}

let browserPromise;
function getBrowser() {
  if (!browserPromise) {
    const executablePath = findBrowser();
    if (!executablePath) {
      throw new HttpError(500, 'No Chrome/Edge/Chromium found. Set CHROME_PATH to a Chromium-based browser executable.');
    }
    browserPromise = puppeteer
      .launch({
        executablePath,
        headless: true,
        // Without these, bot checks (Cloudflare, MangaDex, ...) see navigator.webdriver and never let us through.
        ignoreDefaultArgs: ['--enable-automation'],
        args: [
          '--hide-scrollbars',
          '--mute-audio',
          '--disable-blink-features=AutomationControlled',
          ...(process.platform === 'linux' ? ['--no-sandbox'] : []),
        ],
      })
      .then((b) => {
        b.on('disconnected', () => { browserPromise = undefined; });
        return b;
      })
      .catch((e) => {
        browserPromise = undefined;
        throw e;
      });
  }
  return browserPromise;
}

// ---- SSRF guard: refuse loopback / private / link-local targets ----------
function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  if (net.isIPv6(ip)) {
    const v = ip.toLowerCase();
    if (v.startsWith('::ffff:')) return isPrivateIp(v.slice(7));
    return v === '::' || v === '::1' || /^f[cd]/.test(v) || /^fe[89ab]/.test(v);
  }
  return true;
}

const hostCache = new Map();
function hostAllowed(hostname) {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  let p = hostCache.get(host);
  if (!p) {
    p = (async () => {
      if (host === 'localhost' || /\.(localhost|local|internal)$/.test(host)) return false;
      if (net.isIP(host)) return !isPrivateIp(host);
      try {
        const addrs = await dns.lookup(host, { all: true });
        return addrs.length > 0 && !addrs.some((a) => isPrivateIp(a.address));
      } catch {
        return null; // unresolvable
      }
    })();
    hostCache.set(host, p);
    if (hostCache.size > 1000) hostCache.delete(hostCache.keys().next().value);
  }
  return p;
}

function normalizeUrl(raw) {
  let s = String(raw ?? '').trim();
  if (!s) throw new HttpError(400, 'Missing url');
  if (!/^[a-z][a-z\d+.-]*:\/\//i.test(s)) s = `https://${s}`;
  let u;
  try { u = new URL(s); } catch { throw new HttpError(400, 'That does not look like a valid URL'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new HttpError(400, 'Only http(s) URLs are supported');
  return u;
}

// ---- Capture ---------------------------------------------------------------
let active = 0;
const waiting = [];
async function withSlot(fn) {
  if (active >= MAX_CONCURRENT) await new Promise((r) => waiting.push(r));
  active++;
  try {
    return await fn();
  } finally {
    active--;
    waiting.shift()?.();
  }
}

const timeout = (ms) => new Promise((r) => setTimeout(r, ms));

async function settle(page) {
  // Scroll through the page so lazy-loaded images render, then wait for fonts.
  await Promise.race([
    page.evaluate(async (max) => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const step = Math.max(200, innerHeight * 0.85);
      const end = Math.min(document.documentElement.scrollHeight, max);
      for (let y = 0; y < end; y += step) {
        scrollTo(0, y);
        await sleep(100);
      }
      scrollTo(0, 0);
      await document.fonts?.ready;
    }, MAX_HEIGHT).catch(() => {}),
    timeout(10_000),
  ]);
  await page.waitForNetworkIdle({ idleTime: 500, timeout: 5000 }).catch(() => {});
  if (!KEEP_OVERLAYS) await clearOverlays(page);
  await timeout(300);
}

// Cookie walls and modals would otherwise cover the content we want to read.
// The headless profile is throwaway, so accepting a consent banner there has no
// effect on the user's own browser.
const CONSENT_BUTTONS = [
  '#onetrust-accept-btn-handler',
  '#didomi-notice-agree-button',
  '#CybotCookiebotDialogBodyLevelButtonLevelOptinAllowAll',
  '#CybotCookiebotDialogBodyButtonAccept',
  '.qc-cmp2-summary-buttons button[mode="primary"]',
  '#truste-consent-button',
  'button[data-testid="uc-accept-all-button"]',
  '.fc-cta-consent',
  '#L2AGLb',
];

async function clearOverlays(page) {
  const clicked = await page.evaluate((sels) => {
    let n = 0;
    for (const s of sels) {
      const el = document.querySelector(s);
      if (el) { el.click(); n++; }
    }
    return n;
  }, CONSENT_BUTTONS).catch(() => 0);
  if (clicked) await page.waitForNetworkIdle({ idleTime: 400, timeout: 3000 }).catch(() => {});

  await page.evaluate(() => {
    const vArea = innerWidth * innerHeight;
    const consent = /cookie|consent|gdpr|datenschutz|同意|クッキー|쿠키/i;
    for (const el of document.querySelectorAll('body *')) {
      if (!el.isConnected) continue;
      const cs = getComputedStyle(el);
      if (cs.position !== 'fixed') continue;
      const r = el.getBoundingClientRect();
      const share = (Math.max(0, r.width) * Math.max(0, r.height)) / vArea;
      if (share >= 0.25 || (share >= 0.04 && consent.test(el.textContent ?? '') && !el.querySelector('nav'))) el.remove();
    }
    document.querySelectorAll('[id^="sp_message_container"]').forEach((el) => el.remove());
    for (const el of [document.documentElement, document.body]) {
      if (!el) continue;
      const cs = getComputedStyle(el);
      if (cs.overflow === 'hidden' || cs.overflowY === 'hidden') el.style.setProperty('overflow', 'visible', 'important');
      if (cs.position === 'fixed') el.style.setProperty('position', 'static', 'important');
    }
  }).catch(() => {});
}

// Bot-check interstitials (Cloudflare, DDoS-Guard, MangaDex, ...) usually solve
// themselves within a few seconds in a real browser: wait for them to go away.
const CHALLENGE = /just a moment|checking (your|that you|if the site)|browser verification|verify(ing)? (you are|that you are) (a )?human|attention required|ddos-guard|one more step|security check|please wait while|not a bot/i;

/** true = challenge page, false = real page, null = mid-navigation (can't tell yet). */
async function isChallenge(page) {
  return page.evaluate((re) => {
    const text = `${document.title} ${(document.body?.innerText ?? '').slice(0, 600)}`;
    return new RegExp(re, 'i').test(text) && (document.body?.innerText ?? '').length < 3000;
  }, CHALLENGE.source).catch(() => null);
}

async function passChallenge(page) {
  if ((await isChallenge(page)) === false) return;
  const deadline = Date.now() + 25_000;
  while (Date.now() < deadline) {
    await timeout(1000);
    if ((await isChallenge(page)) === false) {
      await page.waitForNetworkIdle({ idleTime: 800, timeout: 15_000 }).catch(() => {});
      return;
    }
  }
  throw new HttpError(502, "The site's bot protection didn't let the renderer through. Take a screenshot on your device and use Image… instead.");
}
async function capture(url, { width, scale, mobile, lang }) {
  const browser = await getBrowser();
  const page = await browser.newPage();
  try {
    const ua = await browser.userAgent();
    const version = ua.match(/Chrome\/([\d.]+)/)?.[1] ?? '130.0.0.0';
    const major = version.split('.')[0];
    if (mobile) {
      // Render the site's phone layout: narrow, touch, mobile UA + client hints.
      await page.setUserAgent({
        userAgent: `Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${version} Mobile Safari/537.36`,
        userAgentMetadata: {
          brands: [{ brand: 'Chromium', version: major }, { brand: 'Google Chrome', version: major }, { brand: 'Not=A?Brand', version: '24' }],
          fullVersion: version, platform: 'Android', platformVersion: '10', architecture: '', model: 'K', mobile: true,
        },
      });
    } else {
      await page.setUserAgent({ userAgent: ua.replace('HeadlessChrome', 'Chrome') });
    }
    await page.setViewport({ width, height: mobile ? 844 : 900, deviceScaleFactor: scale, isMobile: mobile, hasTouch: mobile });
    // Ask for the source-language version on sites that negotiate by Accept-Language.
    if (lang) await page.setExtraHTTPHeaders({ 'accept-language': `${lang},${lang.split('-')[0]};q=0.9,en;q=0.5` });
    if (!ALLOW_PRIVATE) {
      await page.setRequestInterception(true);
      page.on('request', (req) => {
        if (req.isInterceptResolutionHandled()) return;
        let u;
        try { u = new URL(req.url()); } catch { return void req.abort().catch(() => {}); }
        if (u.protocol !== 'http:' && u.protocol !== 'https:') return void req.continue().catch(() => {});
        hostAllowed(u.hostname)
          .then((ok) => (ok ? req.continue() : req.abort('accessdenied')))
          .catch(() => {});
      });
    }

    try {
      await page.goto(url, { waitUntil: 'networkidle2', timeout: NAV_TIMEOUT });
    } catch (e) {
      // A slow page is still worth capturing; real navigation failures are not.
      if (e?.name !== 'TimeoutError') {
        const msg = firstLine(e);
        throw new HttpError(502, msg.includes('ERR_ACCESS_DENIED') ? 'Blocked: the page redirected to a private network address' : `Could not load page: ${msg}`);
      }
    }
    await passChallenge(page);
    await settle(page);

    const info = await page.evaluate(() => {
      const de = document.documentElement;
      return {
        lang: de.lang || document.querySelector('meta[http-equiv="content-language" i]')?.content || '',
        title: document.title || '',
        height: Math.ceil(Math.max(de.scrollHeight, document.body?.scrollHeight ?? 0)),
      };
    });
    const height = Math.max(1, Math.min(info.height, MAX_HEIGHT));
    // WebP keeps text crisp at a fraction of PNG's size (matters on mobile data).
    const image = await page.screenshot({ type: 'webp', quality: 90, clip: { x: 0, y: 0, width, height }, captureBeyondViewport: true });
    return { image, ...info, height, url: page.url(), truncated: info.height > MAX_HEIGHT };
  } finally {
    page.close().catch(() => {});
  }
}

// ---- Short-lived image store (screenshots, proxied manga pages) ---------------
const store = new Map();

function putEntry(images) {
  const id = randomUUID();
  store.set(id, { images, expires: Date.now() + CACHE_TTL });
  while (store.size > 40) store.delete(store.keys().next().value);
  return id;
}

setInterval(() => {
  const now = Date.now();
  for (const [id, e] of store) if (e.expires < now) store.delete(id);
}, 60_000).unref();

/** fetch() for upstream APIs/images: blocks private hosts, retries 429/503 briefly. */
async function fetchChecked(url, accept) {
  const u = new URL(url);
  if (!ALLOW_PRIVATE && !(await hostAllowed(u.hostname))) throw new HttpError(403, 'Blocked host');
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(u, { headers: { 'user-agent': API_UA, accept }, signal: AbortSignal.timeout(20_000), redirect: 'manual' })
      .catch((e) => { throw Object.assign(new HttpError(502, `Couldn't reach ${u.hostname}: ${firstLine(e)}`), { upstream: 0 }); });
    if (r.ok) return r;
    if ((r.status === 429 || r.status === 503) && attempt < 1) {
      await timeout(Math.min(3, Number(r.headers.get('retry-after')) || 1.5) * 1000);
      continue;
    }
    throw Object.assign(new HttpError(502, `${u.hostname} returned HTTP ${r.status}`), { upstream: r.status });
  }
}

// Some sites put their API behind the same browser check as their pages. A
// headless browser that has passed the check can still call it.
async function fetchJsonViaBrowser(origin, urls) {
  return withSlot(async () => {
    const browser = await getBrowser();
    const page = await browser.newPage();
    try {
      await page.setUserAgent({ userAgent: (await browser.userAgent()).replace('HeadlessChrome', 'Chrome') });
      await page.setRequestInterception(true);
      page.on('request', (req) => {
        if (req.isInterceptResolutionHandled()) return;
        const skip = ['image', 'media', 'font'].includes(req.resourceType());
        (skip ? req.abort() : req.continue()).catch(() => {});
      });
      await page.goto(origin, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT }).catch(() => {});
      await passChallenge(page);
      for (let attempt = 0; ; attempt++) {
        try {
          return await page.evaluate((list) => Promise.all(list.map(async (u) => {
            try {
              const r = await fetch(u, { credentials: 'include' });
              return { status: r.status, body: r.ok ? await r.json() : null };
            } catch {
              return { status: 0, body: null };
            }
          })), urls);
        } catch (e) {
          if (attempt >= 3) throw e; // the page was still navigating after the check
          await timeout(1000);
        }
      }
    } finally {
      page.close().catch(() => {});
    }
  });
}

async function handlePageImage(id, n, res) {
  const entry = store.get(id);
  const img = entry?.images[n];
  if (!img) throw new HttpError(404, 'Expired — translate the page again');
  if (!img.buf) {
    img.pending ??= (async () => {
      const r = await fetchChecked(img.url, 'image/avif,image/webp,image/*');
      const type = r.headers.get('content-type') ?? '';
      if (!type.startsWith('image/')) throw new HttpError(502, 'Upstream did not return an image');
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length > 20 * 1024 * 1024) throw new HttpError(502, 'Image too large');
      Object.assign(img, { buf, type });
    })().finally(() => { img.pending = null; });
    await img.pending;
  }
  res.writeHead(200, { ...BASE_HEADERS, 'content-type': img.type, 'cache-control': 'private, max-age=900' });
  res.end(img.buf);
}

// ---- Site adapters ---------------------------------------------------------------
// MangaDex chapters: use the public API to get the original page images instead of
// screenshotting the reader (sharper text for OCR, works page by page).
const MANGADEX = /^https?:\/\/(?:www\.)?mangadex\.org\/chapter\/([0-9a-f-]{36})(?:\/(\d+))?/i;

function mangadexError(status) {
  if (status === 404) return new HttpError(404, "MangaDex doesn't have this chapter (deleted, or the link is wrong).");
  if (status === 429) return new HttpError(503, 'MangaDex is rate-limiting requests. Wait a minute and try again.');
  return new HttpError(503, `MangaDex's servers are having trouble right now (HTTP ${status || 'no response'}). Try again in a few minutes, or screenshot the page and use Image….`);
}
async function mangadexChapter(href) {
  const [, chapterId, pageNo] = href.match(MANGADEX);
  const urls = [
    `https://api.mangadex.org/chapter/${chapterId}?includes[]=manga`,
    `https://api.mangadex.org/at-home/server/${chapterId}`,
  ];
  let results;
  try {
    results = await Promise.all(urls.map(async (u) => ({ status: 200, body: await (await fetchChecked(u, 'application/json')).json() })));
  } catch (e) {
    if (e.upstream === 404) throw mangadexError(404);
    // MangaDex sometimes answers non-browser clients with 503 / a redirect to its
    // "Browser verification" page; go through the headless browser instead.
    results = await fetchJsonViaBrowser('https://mangadex.org/', urls).catch(() => [{ status: e.upstream ?? 0, body: null }]);
  }
  const failed = results.find((r) => !r.body);
  if (failed) throw mangadexError(failed.status);
  const [chapter, home] = results.map((r) => r.body);

  const a = chapter.data?.attributes ?? {};
  const manga = chapter.data?.relationships?.find((r) => r.type === 'manga')?.attributes;
  const mangaTitle = manga?.title?.en ?? Object.values(manga?.title ?? {})[0];
  const files = home.chapter?.data ?? [];
  if (!files.length) throw new HttpError(404, 'This chapter has no pages on MangaDex (it is probably hosted on an external site).');
  const id = putEntry(files.map((f) => ({ url: `${home.baseUrl}/data/${home.chapter.hash}/${f}` })));
  return {
    kind: 'pages',
    title: [mangaTitle, a.chapter && `Ch. ${a.chapter}`, a.title].filter(Boolean).join(' · ') || 'MangaDex chapter',
    url: href,
    lang: a.translatedLanguage ?? '',
    start: Math.min(files.length - 1, Math.max(0, (Number(pageNo) || 1) - 1)),
    pages: files.map((_, i) => ({ src: `/api/page/${id}/${i}`, dpr: 1 })),
  };
}
async function handleCapture(u, res) {
  const target = normalizeUrl(u.searchParams.get('url'));
  const width = Math.min(1920, Math.max(320, Number.parseInt(u.searchParams.get('width'), 10) || 1280));
  const scale = Math.min(3, Math.max(1, Number(u.searchParams.get('scale')) || 2));
  const mobile = u.searchParams.get('mobile') === '1';
  const langParam = u.searchParams.get('lang') ?? '';
  const lang = /^[a-z]{2,3}(-[a-z0-9]{2,8})*$/i.test(langParam) ? langParam : '';
  if (!ALLOW_PRIVATE) {
    const ok = await hostAllowed(target.hostname);
    if (ok === null) throw new HttpError(400, `Could not resolve ${target.hostname}`);
    if (!ok) throw new HttpError(403, 'Refusing to capture local/private network addresses (set ALLOW_PRIVATE=1 to allow)');
  }

  let manifest;
  if (MANGADEX.test(target.href)) {
    manifest = await mangadexChapter(target.href);
  } else {
    const r = await withSlot(() => capture(target.href, { width, scale, mobile, lang }));
    const id = putEntry([{ buf: r.image, type: 'image/webp' }]);
    manifest = {
      kind: 'screenshot',
      title: r.title.slice(0, 300),
      url: r.url,
      lang: r.lang.slice(0, 40),
      truncated: r.truncated,
      pages: [{ src: `/api/page/${id}/0`, width: width * scale, height: r.height * scale, dpr: scale }],
    };
  }
  res.writeHead(200, { ...BASE_HEADERS, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(manifest));
}

// ---- Static files ------------------------------------------------------------
async function serveStatic(pathname, req, res) {
  let rel;
  try { rel = decodeURIComponent(pathname); } catch { throw new HttpError(400, 'Bad path'); }
  if (rel.endsWith('/')) rel += 'index.html';
  const file = path.join(ROOT, path.normalize(rel));
  if (!file.startsWith(ROOT + path.sep)) throw new HttpError(403, 'Forbidden');
  let data;
  try { data = await readFile(file); } catch { throw new HttpError(404, 'Not found'); }
  res.writeHead(200, {
    ...BASE_HEADERS,
    'content-type': MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
    // Small files; no-store guarantees a reload never mixes old and new modules.
    'cache-control': 'no-store',
  });
  res.end(req.method === 'HEAD' ? undefined : data);
}

const server = http.createServer(async (req, res) => {
  let u;
  try { u = new URL(req.url, 'http://localhost'); } catch { res.writeHead(400).end(); return; }
  try {
    if (u.pathname === '/api/capture') {
      if (req.method !== 'GET') throw new HttpError(405, 'Method not allowed');
      await handleCapture(u, res);
      return;
    }
    const img = u.pathname.match(/^\/api\/page\/([\w-]{36})\/(\d{1,4})$/);
    if (img) {
      await handlePageImage(img[1], Number(img[2]), res);
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
    await serveStatic(u.pathname, req, res);
  } catch (e) {
    const status = e instanceof HttpError ? e.status : 500;
    if (status === 500) console.error(e);
    if (res.headersSent) return void res.destroy();
    res.writeHead(status, { ...BASE_HEADERS, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ error: e instanceof HttpError ? e.message : `Capture failed: ${firstLine(e)}` }));
  }
});

server.listen(PORT, HOST, () => {
  const shown = HOST === '0.0.0.0' || HOST === '127.0.0.1' ? 'localhost' : HOST;
  console.log(`Lens Translate running at http://${shown}:${PORT}`);
  if (HOST === '0.0.0.0') {
    for (const nets of Object.values(os.networkInterfaces())) {
      for (const n of nets ?? []) if (n.family === 'IPv4' && !n.internal) console.log(`  on your network: http://${n.address}:${PORT}`);
    }
  }
  console.log(`Renderer: ${findBrowser() ?? 'NOT FOUND - set CHROME_PATH'}`);
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    try { await (await browserPromise)?.close(); } catch {}
    process.exit(0);
  });
}
