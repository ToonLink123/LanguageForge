// Server-side core, shared by the local server (server.js) and the Vercel
// functions (api/*.js): renders target pages with headless Chromium and fetches
// manga chapters. Stateless on purpose: screenshots travel back inline in the
// JSON response, manga page images load straight from their CDN.
// OCR and translation happen in the visitor's browser, never here.
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dns from 'node:dns/promises';
import net from 'node:net';
import http from "node:http";
import https from "node:https";
import { once } from 'node:events';
import { pipeline } from 'node:stream';
import { lookup as dnsLookup } from "node:dns";

const HERE = path.dirname(fileURLToPath(import.meta.url));
// Vercel / AWS Lambda: bundled Chromium, tighter time and response budgets.
export const SERVERLESS = !!(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME);

const ALLOW_PRIVATE = process.env.ALLOW_PRIVATE === '1';
const MAX_HEIGHT = Number(process.env.MAX_PAGE_HEIGHT) || (SERVERLESS ? 20000 : 30000); // CSS px
const CHUNK = 4000; // CSS px per image: under WebP's 16383 px limit at 2x, decodes lazily
// Raw image bytes per capture. Vercel caps responses at 4.5 MB and base64 adds a third.
const RESPONSE_BUDGET = Number(process.env.MAX_RESPONSE_BYTES) || (SERVERLESS ? 3_000_000 : 80_000_000);
// JPEG encodes several times faster than WebP but comes out larger, so it is for the
// local server only: on Vercel it would hit the response budget and cut pages short.
// At 85 the OCR reads it as well as WebP 90, small comic lettering included.
const SHOT = SERVERLESS ? { type: 'webp', quality: 82 } : { type: 'jpeg', quality: 85 };
// Serverless runs one capture at a time per instance: its Chromium can't make
// private profiles, so sessions are isolated by wiping cookies/storage between captures.
const MAX_CONCURRENT = Number(process.env.MAX_CONCURRENT) || (SERVERLESS ? 1 : 2);
const KEEP_OVERLAYS = process.env.KEEP_OVERLAYS === '1';
const API_UA = 'LensTranslate/1.0 (on-device page translator)';
const NAV_TIMEOUT = SERVERLESS ? 20_000 : 30_000;
// Whole-capture time budget. Vercel kills a function at its maxDuration (60 s,
// vercel.json) with a 504; every wait below shrinks to fit, so a slow site comes
// back shorter instead of not at all.
const CAPTURE_BUDGET = Number(process.env.CAPTURE_BUDGET_MS) || (SERVERLESS ? 48_000 : 150_000);
const OVERTIME = SERVERLESS ? 6000 : 15_000; // after the budget, a capture that still hangs is given up

// COOP + COEP(credentialless) make the page cross-origin isolated so WASM
// models can use threads. (vercel.json sets the same headers in production.)
export const BASE_HEADERS = {
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-embedder-policy': 'credentialless',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
};

export class HttpError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    if (code) this.code = code; // machine-readable kind, e.g. 'bot-check'
  }
}

export const firstLine = (e) => String(e?.message ?? e).split('\n')[0];

/** Status + JSON body for an error thrown by captureManifest/proxyImage. */
export function errorResponse(e) {
  const status = e instanceof HttpError ? e.status : 500;
  if (status === 500) console.error(e);
  const body = { error: e instanceof HttpError ? e.message : `Capture failed: ${firstLine(e)}` };
  if (e instanceof HttpError && e.code) body.code = e.code;
  return { status, body };
}

// ---- Browser -----------------------------------------------------------------
export function findBrowser() {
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

// The serverless Chromium ships Latin/Greek/Cyrillic fonts only. The build step
// (scripts/fetch-fonts.mjs) bundles CJK, Thai, Arabic and Devanagari fonts; they
// go into /tmp/fonts, next to the fonts.conf that @sparticuz/chromium unpacks there.
// Order matters: it skips unpacking if /tmp/fonts already exists, and without
// fonts.conf the renderer crashes on the first character that needs a fallback
// font ("SkFontMgr_FontConfigInterface: Not implemented") - i.e. on CJK pages.
async function installFonts() {
  const src = path.join(HERE, '..', 'fonts');
  const dst = '/tmp/fonts';
  if (!existsSync(src) || existsSync(path.join(dst, '.ready'))) return;
  await mkdir(dst, { recursive: true });
  for (const f of await readdir(src)) await copyFile(path.join(src, f), path.join(dst, f));
  await writeFile(path.join(dst, '.ready'), '');
}

async function launchOptions() {
  // Without these, bot checks (Cloudflare, MangaDex, ...) see navigator.webdriver and never let us through.
  const stealth = ['--hide-scrollbars', '--mute-audio', '--disable-blink-features=AutomationControlled'];
  const guard = ALLOW_PRIVATE ? [] : [
    `--proxy-server=socks5://127.0.0.1:${await guardPort()}`,
    '--proxy-bypass-list=<-loopback>', // Chrome would connect to localhost directly otherwise
    '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
  ];
  if (SERVERLESS) {
    const { default: chromium } = await import('@sparticuz/chromium');
    const executablePath = await chromium.executablePath(); // unpacks Chromium + fonts.conf first
    await installFonts();
    return {
      executablePath,
      headless: 'shell',
      args: [...chromium.args, ...stealth, ...guard],
      ignoreDefaultArgs: ['--enable-automation'],
    };
  }
  const executablePath = findBrowser();
  if (!executablePath) throw new HttpError(500, 'No Chrome/Edge/Chromium found. Set CHROME_PATH to a Chromium-based browser executable.');
  return {
    executablePath,
    headless: true,
    ignoreDefaultArgs: ['--enable-automation'],
    args: [...stealth, ...guard, ...(process.platform === 'linux' ? ['--no-sandbox'] : [])],
  };
}

let browserPromise;
function getBrowser() {
  // Loaded here, not at the top: /api/img and /api/config share this file and never open a browser.
  if (!browserPromise) {
    const p = Promise.all([import('puppeteer-core'), launchOptions()])
      .then(([{ default: puppeteer }, opts]) => puppeteer.launch(opts))
      .then((b) => {
        b.on('disconnected', () => { if (browserPromise === p) browserPromise = undefined; });
        return b;
      })
      .catch((e) => {
        if (browserPromise === p) browserPromise = undefined;
        throw e;
      });
    browserPromise = p;
  }
  return browserPromise;
}

export async function closeBrowser() {
  try { await (await browserPromise)?.close(); } catch {}
}

const browserPages = new Map(); // browser -> pages opened on it
function notePage(browser, page) {
  let set = browserPages.get(browser);
  if (!set) browserPages.set(browser, set = new Set());
  set.add(page);
  page.once?.('close', () => set.delete(page));
  return page;
}

/** Closes a less-than-healthy browser and lets the next capture start a fresh one. */
async function retireBrowser(dead, ownPages = null) {
  if (!dead || !browserPromise) return;
  const busy = [...(browserPages.get(dead) ?? [])].some((p) => !ownPages?.has(p) && !p.isClosed());
  if (busy) return; // another capture (or a MangaDex lookup) has a page open
  const current = browserPromise;
  try { if (await Promise.race([current.catch(() => null), timeout(1000)]) === dead) browserPromise = undefined; } catch {}
  browserPages.delete(dead);
  await Promise.race([dead.close().catch(() => {}), timeout(2000)]);
  dead.process()?.kill('SIGKILL');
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
    const g = ipv6Groups(ip);
    if (!g) return true;
    const v4 = (hi, lo) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
    // IPv4-mapped (::ffff:a.b.c.d, also written ::ffff:7f00:1): judged as the IPv4 address it carries.
    if (g.slice(0, 5).every((n) => n === 0) && g[5] === 0xffff) return isPrivateIp(v4(g[6], g[7]));
    // Everything that is not global unicast (2000::/3) is refused: loopback, unspecified, unique-local,
    // link-local, multicast, ::a.b.c.d, NAT64 64:ff9b::/96 and the rest of the reserved space.
    if ((g[0] & 0xe000) !== 0x2000) return true;
    if (g[0] === 0x2001 && g[1] === 0) return true; // Teredo: embeds an IPv4 address in a way we do not decode
    if (g[0] === 0x2002) return isPrivateIp(v4(g[1], g[2])); // 6to4: the embedded IPv4 address decides
    return false;
  }
  return true;
}

/** The eight 16-bit groups of an IPv6 address (any valid notation), or null. */
function ipv6Groups(ip) {
  let s = ip.toLowerCase().split('%')[0];
  const dotted = s.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) {
    const p = dotted[1].split('.').map(Number);
    if (p.some((n) => !(n >= 0 && n <= 255))) return null;
    s = `${s.slice(0, -dotted[1].length)}${((p[0] << 8) | p[1]).toString(16)}:${((p[2] << 8) | p[3]).toString(16)}`;
  }
  const [head, tail, extra] = s.split('::');
  if (extra !== undefined) return null;
  const part = (t) => (t ? t.split(':').map((h) => parseInt(h, 16)) : []);
  const a = part(head);
  const b = tail === undefined ? [] : part(tail);
  const fill = tail === undefined ? 0 : 8 - a.length - b.length;
  const out = [...a, ...Array(Math.max(0, fill)).fill(0), ...b];
  return out.length === 8 && out.every((n) => Number.isInteger(n) && n >= 0 && n <= 0xffff) ? out : null;
}

// An early look at a host name, for a clear error message. What enforces the rule is
// guardedLookup / guardPort, which see the address a connection really goes to.
const HOST_CACHE_MS = 60_000;
const hostCache = new Map(); // host -> { at, p }
export function hostAllowed(hostname) {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const known = hostCache.get(host);
  let p = known && Date.now() - known.at < HOST_CACHE_MS ? known.p : null;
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
    hostCache.delete(host); // a renewed entry moves to the end
    hostCache.set(host, { at: Date.now(), p });
    if (hostCache.size > 1000) hostCache.delete(hostCache.keys().next().value);
    p.then((ok) => { if (ok === null) hostCache.delete(host); }); // a DNS hiccup must not stick
  }
  return p;
}

/** dns.lookup for outgoing connections: checked at connect time, so a host can't answer differently after hostAllowed looked. */
export function guardedLookup(host, opts, cb) {
  dnsLookup(host, opts, (err, addr, family) => {
    if (err) return cb(err);
    const list = Array.isArray(addr) ? addr : [{ address: addr }];
    if (!ALLOW_PRIVATE && list.some((a) => isPrivateIp(a.address))) return cb(Object.assign(new Error('private network address'), { code: 'EPRIVATE' }));
    cb(null, addr, family);
  });
}

// Everything the capture browser connects to goes through this loopback SOCKS5 proxy, which
// refuses private addresses. Request interception (guardRequests) can't do that alone: it
// never sees WebSockets, or the first request of a popup.
let guardServer;
export function guardPort() {
  guardServer ??= new Promise((resolve, reject) => {
    const server = net.createServer((client) => { socks(client).catch(() => client.destroy()); });
    server.on('error', (e) => { guardServer = undefined; reject(e); });
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
    server.unref();
  });
  return guardServer;
}

/** One SOCKS5 connection (RFC 1928): no login, CONNECT only. */
async function socks(client) {
  client.on('error', () => {});
  const take = async (n) => {
    for (;;) {
      const b = client.read(n);
      if (b?.length === n) return b;
      if (b || client.readableEnded || client.destroyed) throw new Error('connection ended');
      await once(client, 'readable');
    }
  };
  const reply = (code) => client.write(Buffer.from([5, code, 0, 1, 0, 0, 0, 0, 0, 0]));
  const [, methods] = await take(2);
  await take(methods);
  client.write(Buffer.from([5, 0]));
  const [, command, , type] = await take(4);
  let host;
  if (type === 1) host = (await take(4)).join('.');
  else if (type === 3) host = (await take((await take(1))[0])).toString('latin1');
  else if (type === 4) host = (await take(16)).toString('hex').match(/.{4}/g).join(':');
  const port = (await take(2)).readUInt16BE();
  if (command !== 1 || !host) { reply(7); return void client.end(); }
  if (net.isIP(host) && isPrivateIp(host)) { reply(2); return void client.end(); }
  const up = net.connect({ host, port, lookup: guardedLookup });
  client.on('close', () => up.destroy());
  try {
    await once(up, 'connect');
  } catch (e) {
    reply(e.code === 'EPRIVATE' ? 2 : e.code === 'ECONNREFUSED' ? 5 : 4);
    return void client.end();
  }
  up.setNoDelay(true);
  client.setNoDelay(true);
  reply(0);
  pipeline(client, up, () => {});
  pipeline(up, client, () => {});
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
const cancelled = () => new HttpError(499, 'Capture cancelled', 'cancelled');
async function withSlot(fn, signal) {
  if (signal?.aborted) throw cancelled();
  if (active >= MAX_CONCURRENT) {
    await new Promise((resolve, reject) => {
      const wake = () => { signal?.removeEventListener('abort', onAbort); resolve(); };
      const onAbort = () => { waiting.splice(waiting.indexOf(wake), 1); reject(cancelled()); };
      waiting.push(wake);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
  active++;
  try {
    return await fn();
  } finally {
    active--;
    waiting.shift()?.();
  }
}

/** Rejects as soon as the visitor is gone, so a capture stops instead of working for nobody. */
function abortRejection(signal) {
  return new Promise((_, reject) => {
    if (signal.aborted) reject(cancelled());
    else signal.addEventListener('abort', () => reject(cancelled()), { once: true });
  });
}

const timeout = (ms) => new Promise((r) => setTimeout(r, ms));

// One tracker that never answers would hold a strict network-idle wait until its time cap.
// Puppeteer's waitForNetworkIdle can let 2 requests stay open, but then it doesn't wait for
// a page's last slow image or its only content request either. So we go by age as well.
const SIDE_TRAFFIC = new Set(['ping', 'media', 'eventsource', 'websocket']); // never changes the picture
const OPEN_ALLOWED = 2; // requests that may hang for ever...
const SLOW_REQUEST = 4000; // ...once they have been given this long (ms)
const LONG_TASK = 150; // ms of waiting for a pause in the page's scripts that count as busy
const MAX_RELOADS = 8; // loads of one address before we call it a reload loop
const STUCK = 8000; // ms a page may be too busy to answer before its script is stopped

/** Keeps an eye on a page we open: its requests (see quiet) and scripts that would never let us finish. */
function watchPage(page) {
  if (page.lensOpen) return; // already watched (a tap's popup is also tracked by capture; see trackPage)
  const open = (page.lensOpen = new Map()); // unanswered requests: id -> when they started
  const loads = (page.lensLoads = new Map()); // address -> times the page itself was loaded from it
  page.on('request', (r) => {
    if (!SIDE_TRAFFIC.has(r.resourceType())) open.set(r.id, Date.now());
    if (!r.isNavigationRequest() || r.frame() !== page.mainFrame()) return;
    loads.set(r.url(), (loads.get(r.url()) ?? 0) + 1);
    if (loads.get(r.url()) === MAX_RELOADS) page.setJavaScriptEnabled(false).catch(() => {}); // shown without its scripts instead
  });
  // An answer is enough: ad-block detectors never read the body, so those never "finish".
  page.on('response', (r) => open.delete(r.request().id));
  page.on('requestfailed', (r) => open.delete(r.id));
  // Nobody is there to answer, and until then the page is frozen. OK: "are you over 18?" lets us in.
  page.on('dialog', (d) => (d.type() === 'prompt' ? d.dismiss() : d.accept()).catch(() => {}));
  stopRunaways(page).catch(() => {});
}

/** Stops a script that never ends (while (true), endless alerts): it blocks every question we ask the page. */
async function stopRunaways(page) {
  const cdp = await page.createCDPSession();
  for (let stopped = 0; cdp.connection() && !page.isClosed(); await timeout(1000)) {
    const answer = cdp.send('Runtime.evaluate', { expression: '0' }).then(() => true, () => true);
    if (await Promise.race([answer, timeout(STUCK)])) continue;
    if (++stopped > 1) await cdp.send('Emulation.setScriptExecutionDisabled', { value: true }).catch(() => {}); // it starts again every time
    await cdp.send('Runtime.terminateExecution').catch(() => {});
  }
}

/** True once the page's scripts have nothing left to do; false when it is between two pages. */
const scriptsIdle = (page) => page.evaluate(() => new Promise((r) => requestIdleCallback(() => r(), { timeout: 2000 }))).then(() => true, () => false);

/**
 * Waits until the page has loaded nothing, and run no long script, for `idle` ms; at most `max` ms.
 * Scripts count because a page that is starting up asks for nothing while they run, and until
 * they are done (several seconds on a slow server) its buttons are only drawn: a click is lost.
 */
async function quiet(page, idle, max) {
  const end = Date.now() + Math.max(500, max);
  let since = Date.now();
  while (Date.now() < end && !page.isClosed()) {
    const asked = Date.now();
    const calm = await Promise.race([scriptsIdle(page), timeout(end - asked)]);
    const now = Date.now();
    const open = [...page.lensOpen.values()];
    if (!calm || now - asked > LONG_TASK || open.length > OPEN_ALLOWED || open.some((t) => now - t < SLOW_REQUEST)) since = now;
    else if (now - since >= idle) return;
    await timeout(50);
  }
}

/** Scrolls through the page so lazy-loaded images render, then waits for fonts. Returns the height it covered. */
function scrollThrough(page, left) {
  return Promise.race([
    page.evaluate(async (max) => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const step = Math.max(200, innerHeight * 0.85);
      const end = Math.min(document.documentElement.scrollHeight, max);
      for (let y = 0; y < end; y += step) {
        scrollTo({ top: y, behavior: 'instant' }); // a site's smooth scrolling would lag behind
        await sleep(120);
      }
      scrollTo({ top: 0, behavior: 'instant' });
      await document.fonts?.ready;
      return end;
    }, MAX_HEIGHT).catch(() => {}),
    timeout(Math.max(1000, Math.min(SERVERLESS ? 12_000 : 20_000, left() - 16_000))),
  ]);
}

async function settle(page, left, raw = false) {
  const rest = () => quiet(page, 500, Math.min(SERVERLESS ? 5000 : 8000, left() - 14_000));
  const covered = await scrollThrough(page, left);
  await rest();
  // Pages built by script often get their content only now: load the images further down too.
  const height = await page.evaluate((max) => Math.min(document.documentElement.scrollHeight, max), MAX_HEIGHT).catch(() => 0);
  if (covered && height > covered * 1.5) {
    await scrollThrough(page, left);
    await rest();
  }
  // Interactive sessions keep modals: the visitor may need to click an age gate or log in.
  if (!KEEP_OVERLAYS && !raw) await clearOverlays(page);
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
  if (clicked) await quiet(page, 400, 3000);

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
export const CHALLENGE = /just a moment|checking (your|that you|if the site)|browser verification|verify(ing)? (you are|that you are) (a )?human|attention required|ddos-guard|one more step|security check|please wait while|not a bot/i;

/** An HTTP answer that is a bot check, judged from its status and HTML (Live proxy, image fallback). */
export function isBotCheckPage(status, html) {
  if (![403, 429, 503].includes(status)) return false;
  const text = html.replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ');
  return CHALLENGE.test(text.slice(0, 3000));
}

/** Cloudflare says so itself in a response header. */
export const isBotCheckHeader = (value) => String(value ?? '').toLowerCase() === 'challenge';

/** true = challenge page, false = real page, null = mid-navigation (can't tell yet). */
async function isChallenge(page) {
  return page.evaluate((re) => {
    const text = `${document.title} ${(document.body?.innerText ?? '').slice(0, 600)}`;
    return new RegExp(re, 'i').test(text) && (document.body?.innerText ?? '').length < 3000;
  }, CHALLENGE.source).catch(() => null);
}

async function passChallenge(page, left) {
  if ((await isChallenge(page)) === false) return;
  const deadline = Date.now() + Math.max(2000, Math.min(SERVERLESS ? 15_000 : 25_000, left() - 18_000));
  while (Date.now() < deadline) {
    await timeout(1000);
    if ((await isChallenge(page)) === false) {
      await quiet(page, 800, Math.min(10_000, left() - 16_000));
      return;
    }
  }
  throw new HttpError(502, "The site's bot protection didn't let the renderer through. Take a screenshot on your device and use Image… instead.", 'bot-check');
}

// If a cross-site redirect still swaps the frame out from under us, reopen the
// page directly at the address it was heading to.
async function navigate(page, url, left) {
  try {
    // Not a networkidle wait: trackers and live streams can keep the network busy for ever.
    await page.goto(url, { waitUntil: 'load', timeout: Math.max(5000, Math.min(NAV_TIMEOUT, left() - 22_000)) });
    return null;
  } catch (e) {
    const msg = firstLine(e);
    if (e?.name === 'TimeoutError') return null; // a slow page is still worth capturing
    if (/detached|Execution context was destroyed/i.test(msg)) {
      await timeout(1500);
      const landed = page.target().url();
      if (landed && landed !== 'about:blank' && landed !== url) return landed;
    }
    throw new HttpError(502, msg.includes('ERR_ACCESS_DENIED') ? 'Blocked: the page redirected to a private network address' : `Could not load page: ${msg}`);
  }
}

/** Request interception that refuses private addresses with a clear error (guardPort backs it up). */
async function guardRequests(page) {
  if (ALLOW_PRIVATE || page.lensGuarded) return;
  page.lensGuarded = true;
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

async function closePage(page) {
  const context = page.lensContext;
  await page.close().catch(() => {});
  await context?.close().catch(() => {});
}

// ---- Interactive sessions --------------------------------------------------------
// The server keeps no state: the visitor's browser sends back the site's cookies
// and the clicks/keys made since the last page load, and every request replays
// them on a fresh page. That is enough for age gates, logins and "next page".
const KEYS = new Set(['Enter', 'Tab', 'Escape', 'Backspace', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Space']);

function cleanActions(list) {
  if (!Array.isArray(list)) return [];
  if (list.length > 25) throw new HttpError(400, 'Too many steps on one page: go back or reload it.');
  return list.map((a) => {
    if (a?.type === 'click' && Number.isFinite(a.x) && Number.isFinite(a.y)) {
      return { type: 'click', x: Math.max(0, Math.min(5000, a.x)), y: Math.max(0, Math.min(MAX_HEIGHT, a.y)), on: typeof a.on === 'string' ? a.on.slice(0, 300) : '' };
    }
    if (a?.type === 'type' && typeof a.text === 'string') return { type: 'type', text: a.text.slice(0, 500) };
    if (a?.type === 'key' && KEYS.has(a.key)) return { type: 'key', key: a.key };
    throw new HttpError(400, 'Unknown page action');
  });
}

const MAX_COOKIES = 200;

function cleanCookies(list) {
  if (!Array.isArray(list)) return [];
  return list.slice(0, MAX_COOKIES).filter((c) => c && typeof c.name === 'string' && typeof c.value === 'string' && typeof c.domain === 'string')
    .map(({ name, value, domain, path: p = '/', expires, httpOnly, secure, sameSite }) => ({
      name, value, domain, path: p, httpOnly: !!httpOnly, secure: !!secure,
      ...(Number.isFinite(expires) && expires > 0 ? { expires } : {}),
      ...(['Strict', 'Lax', 'None'].includes(sameSite) ? { sameSite } : {}),
    }));
}

/** Scrolls a spot of the picture into the window. Returns where it is there (x, y) and the tags it is made of (on). */
function aim(page, { x, y }) {
  return page.evaluate(([px, py]) => {
    // The picture was taken unscrolled, so what it shows in the first window is clicked there: a bar
    // fixed to the window (cookies, age check) would stay behind if we scrolled. Anything further
    // down goes to the middle, clear of sticky headers.
    scrollTo({ left: 0, top: 0, behavior: 'instant' });
    if (px >= innerWidth || py >= innerHeight) {
      scrollTo({ left: Math.max(0, px - innerWidth / 2), top: Math.max(0, py - innerHeight / 2), behavior: 'instant' });
    }
    const spot = { x: px - scrollX, y: py - scrollY };
    const el = document.elementFromPoint(spot.x, spot.y);
    const tags = [];
    for (let e = el?.closest('a,button,input,select,textarea,label,summary,[role="button"]') ?? el; e; e = e.parentElement) tags.push(e.tagName);
    return { ...spot, on: tags.join('<').slice(0, 300) };
  }, [x, y]);
}

/** Click or key press, then follow whatever it triggered: a navigation, a popup tab, or in-page loading. */
async function act(page, a, left) {
  let navigating = false;
  page.lensLoads.clear(); // the visitor may well load the same address again
  const onRequest = (req) => { if (req.isNavigationRequest() && req.frame() === page.mainFrame()) navigating = true; };
  page.on('request', onRequest);
  const popup = new Promise((resolve) => page.once('popup', (p) => { p.lensWanted = true; resolve(p); }));
  const nav = page.waitForNavigation({ waitUntil: 'load', timeout: Math.max(3000, Math.min(10_000, left() - 20_000)) }).catch(() => null);
  if (a.type === 'click') {
    await page.mouse.click(a.x, a.y);
  } else {
    await page.keyboard.press(a.key);
  }
  let current = page;
  const opened = await Promise.race([popup, timeout(1200).then(() => null)]);
  if (opened) {
    watchPage(opened);
    await guardRequests(opened).catch(() => {});
    await opened.waitForNavigation({ waitUntil: 'load', timeout: Math.max(3000, Math.min(10_000, left() - 20_000)) }).catch(() => {});
    current = opened;
  } else {
    if (!navigating) await quiet(page, 400, Math.min(4000, left() - 18_000)); // some ask their server first
    if (navigating) await nav;
  }
  page.off('request', onRequest);
  if (opened || navigating) await quiet(current, 400, Math.min(4000, left() - 18_000));
  return current;
}

/**
 * Replays the steps. Returns the page they lead to and `hits`: what each click landed on. The visitor's
 * browser sends that back (`on`), and a click whose target is gone is left out with the typing that
 * follows it: once a site remembers a "Continue", the same click would open what was behind the button.
 */
async function runActions(page, actions, left) {
  let current = page;
  let skip = false;
  const hits = [];
  for (const a of actions) {
    if (left() < 16_000) throw new HttpError(503, 'Ran out of time replaying the steps on this page. Go back, or reload the page and try again.');
    const spot = a.type === 'click' ? await aim(current, a) : null;
    if (spot) skip = !!a.on && a.on !== spot.on;
    hits.push(spot && (a.on || spot.on));
    if (skip) continue;
    if (a.type === 'type') await current.keyboard.type(a.text, { delay: 12 });
    else current = await act(current, { ...a, ...spot }, left);
  }
  return { current, hits };
}

/** The text field that has focus after the last click, so the visitor can type into it. */
function focusedField(page) {
  return page.evaluate(() => {
    const el = document.activeElement;
    if (!el || el === document.body) return null;
    const nonText = ['button', 'submit', 'checkbox', 'radio', 'range', 'color', 'file', 'image', 'reset', 'hidden'];
    const editable = el.isContentEditable || el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && !nonText.includes(el.type));
    if (!editable) return null;
    const r = el.getBoundingClientRect();
    return {
      kind: el.type === 'password' ? 'password' : 'text',
      x: r.left + scrollX, y: r.top + scrollY, w: r.width, h: r.height,
      label: (el.getAttribute('aria-label') || el.placeholder || el.name || '').slice(0, 80),
    };
  }).catch(() => null);
}

/** example.com for www.example.com, example.co.jp for www.example.co.jp. (Keep in sync with public/session.js.) */
const siteOf = (host) => (/^[\d.]+$|:/.test(host) ? host : host.split('.').slice(/\.(co|com|ne|net|or|org|ac|ed|edu|go|gov|gob|gr|lg)\.[a-z]{2}$/.test(host) ? -3 : -2).join('.'));

/** The session's cookies for the site being browsed (sent back so the visitor's browser can keep them). */
async function siteCookies(page) {
  const site = siteOf(new URL(page.url()).hostname);
  const all = await page.browserContext().cookies().catch(() => page.cookies().catch(() => []));
  return all
    .filter((c) => { const d = c.domain.replace(/^\./, ''); return d === site || d.endsWith(`.${site}`); })
    .slice(0, MAX_COOKIES)
    .map(({ name, value, domain, path: p, expires, httpOnly, secure, sameSite }) => ({ name, value, domain, path: p, expires, httpOnly, secure, sameSite }));
}
async function openPage(browser, { width, scale, mobile, lang, cookies = [] }, owned) {
  // A throwaway profile per capture: the browser is reused between requests, and one
  // visitor's logins or age-gate answers must never show up for another. The
  // serverless (single-process) Chromium can't open pages in extra profiles, so
  // there (or when Chrome refuses one) the shared one is wiped after each capture's
  // pages have all closed (closeAllPages).
  const context = SERVERLESS ? null : await browser.createBrowserContext().catch(() => null);
  const page = await (context ?? browser).newPage();
  notePage(browser, page);
  owned?.add(page);
  page.lensBrowser = browser;
  page.lensContext = context;
  page.lensOrigins = new Set();
  watchPage(page);
  page.on('framenavigated', (f) => { try { page.lensOrigins.add(new URL(f.url()).origin); } catch {} });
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
    await guardRequests(page);
    if (!context) await page.createCDPSession().then((cdp) => cdp.send('Network.clearBrowserCookies')).catch(() => {});
    if (cookies.length) await page.browserContext().setCookie(...cookies).catch(() => {});
    return page;
  } catch (e) {
    await page.close().catch(() => {});
    await context?.close().catch(() => {});
    throw e;
  }
}

async function capture(url, opts) {
  const { width, raw = false, actions = [], deadline = Date.now() + CAPTURE_BUDGET, signal } = opts;
  const left = () => deadline - Date.now();
  let browserPromiseUsed = getBrowser();
  let browser = await browserPromiseUsed;
  let page;
  let ended = false;
  // Every page this capture opens (tabs from taps included) belongs to it: a page
  // must not outlive the capture, even when the visitor leaves mid-way.
  const pages = new Set();
  const owned = new Set();
  const opening = new Set();
  // In the shared serverless profile, remember the tabs that were already there so
  // cleanup closes only the ones this capture added.
  const known = new Set();
  const visitedOrigins = new Set(); // every site this capture opened, wiped once its tabs are closed
  let stuck = false;
  if (SERVERLESS) {
    try {
      const list = await Promise.race([
        (async () => {
          const cdp = await browser.target().createCDPSession();
          try { return (await cdp.send('Target.getTargets')).targetInfos; }
          finally { await cdp.detach().catch(() => {}); }
        })(),
        timeout(5000).then(() => null),
      ]);
      if (list) for (const t of list) known.add(t.targetId);
      else stuck = true;
    } catch { stuck = true; }
  }
  let over = false; // cleanup has begun: no new listeners
  const watchedBrowsers = new Map(); // browser -> its listeners, removed when the capture ends
  const ownTabs = new WeakSet(); // tabs opened by our tabs, also while their own page is not ready yet
  const rememberTab = (u) => { try { visitedOrigins.add(new URL(u).origin); } catch {} };
  const watchNewTabs = (b) => {
    if (!b || over || signal?.aborted || watchedBrowsers.has(b)) return;
    const onTab = async (target) => {
      const opener = target.type() === 'page' && target.opener();
      if (!opener || !(ownTabs.has(opener) || [...pages].some((p) => p.target() === opener))) return;
      ownTabs.add(target);
      rememberTab(target.url());
      // A tab frozen on an alert() never finishes opening, so its popup event and page never come.
      const opened = await Promise.race([target.page().catch(() => null), timeout(3000).then(() => null)]);
      rememberTab(target.url());
      if (opened) {
        await timeout(200); // a click's own popup is claimed by act (lensWanted); background tabs are not
        if (opened.lensWanted) return;
        pages.delete(opened);
        for (const origin of opened.lensOrigins ?? []) visitedOrigins.add(origin);
      }
      await target.close().catch(() => {});
    };
    const onChanged = (target) => { if (ownTabs.has(target)) rememberTab(target.url()); };
    watchedBrowsers.set(b, [onTab, onChanged]);
    b.on('targetcreated', onTab);
    b.on('targetchanged', onChanged);
  };
  const trackPage = (p, isPopup = false) => {
    if (pages.has(p)) return p;
    owned.add(p);
    pages.add(p);
    watchNewTabs(p.browser?.());
    if (isPopup) {
      watchPage(p);
      guardRequests(p).catch(() => {});
    }
    p.on?.('popup', (popup) => {
      popup.lensBrowser = p.lensBrowser;
      if (p.lensBrowser) notePage(p.lensBrowser, popup);
      p.lensOrigins ??= new Set();
      popup.lensContext = p.lensContext;
      popup.lensOrigins = p.lensOrigins; // its saved logins are wiped with the opener's sites
      const saw = (u) => { try { popup.lensOrigins.add(new URL(u).origin); } catch {} };
      saw(popup.url());
      popup.on?.('framenavigated', (f) => saw(f.url()));
      trackPage(popup, true);
      if (signal?.aborted) { pages.delete(popup); closePage(popup).catch(() => {}); }
    });
    return p;
  };
  const openTracked = async (browser, options) => {
    if (signal?.aborted || ended) throw cancelled();
    const p = (async () => {
      const opened = await openPage(browser, options, owned);
      if (!opened.lensContext) opened.lensOrigins = visitedOrigins;
      trackPage(opened);
      if (signal?.aborted || ended) {
        pages.delete(opened);
        await opened.close().catch(() => {});
        await opened.lensContext?.close().catch(() => {});
        throw cancelled();
      }
      return opened;
    })();
    opening.add(p);
    p.then(() => opening.delete(p), () => opening.delete(p));
    return p;
  };
  const cleanup = { stop: false };
  const closeStrayTabs = async () => {
    let cdp;
    try { cdp = await browser.target().createCDPSession(); } catch { return false; }
    try {
      for (let round = 0; round < 20 && !cleanup.stop; round++) {
        const { targetInfos } = await cdp.send('Target.getTargets');
        if (cleanup.stop) return false;
        const extra = targetInfos.filter((t) => t.type === 'page' && !known.has(t.targetId));
        if (!extra.length) {
          if (round > 0) return true;
          await timeout(40); // a tab may appear just after the popup event is expected
          continue;
        }
        // Record every stray's sites first: tabs left when the time is up still get wiped.
        for (const t of extra) {
          try { visitedOrigins.add(new URL(t.url).origin); } catch {}
        }
        for (const t of extra) {
          if (cleanup.stop) return false;
          await cdp.send('Target.closeTarget', { targetId: t.targetId }).catch(() => {});
        }
        await timeout(30);
      }
      return false;
    } finally {
      await cdp.detach().catch(() => {});
    }
  };
  const wipeSharedProfile = async () => {
    let p;
    try {
      p = await browser.newPage();
      const cdp = await p.createCDPSession();
      await cdp.send('Network.clearBrowserCookies');
      await cdp.send('Network.clearBrowserCache');
      for (const origin of visitedOrigins) {
        if (/^https?:/.test(origin)) await cdp.send('Storage.clearDataForOrigin', { origin, storageTypes: 'all' });
      }
      await cdp.detach().catch(() => {});
      return true;
    } catch { return false; } finally {
      if (p) await p.close().catch(() => {});
    }
  };
  const closeAllPages = async () => {
    over = true;
    for (const [b, [onTab, onChanged]] of watchedBrowsers) {
      b.off('targetcreated', onTab);
      b.off('targetchanged', onChanged);
    }
    watchedBrowsers.clear();
    // This capture is over: its pages no longer count as another visitor's when replacing a browser.
    for (const p of owned) browserPages.get(p.lensBrowser)?.delete(p);
    try { await closeEverything(); }
    finally { for (const p of owned) browserPages.get(p.lensBrowser)?.delete(p); }
  };
  const closeEverything = async () => {
    ended = true;
    let clean = true;
    // A page that is still opening gets a moment to arrive; if it never does, it closes
    // itself when it opens (see openTracked).
    const opened = await Promise.race([Promise.allSettled([...opening]).then(() => true), timeout(2000).then(() => false)]);
    if (!opened) clean = false;
    for (let round = 0; round < 3; round++) {
      const all = [...pages];
      pages.clear();
      if (all.length) {
        const closed = await Promise.race([Promise.all(all.map((p) => closePage(p).catch(() => {}))).then(() => true), timeout(5000).then(() => false)]);
        if (!closed) clean = false;
      }
      if (!pages.size && !opening.size) break;
    }
    if (pages.size || opening.size) clean = false;
    if (!SERVERLESS) {
      if (clean && visitedOrigins.size) {
        clean = await Promise.race([wipeSharedProfile().catch(() => false), timeout(5000).then(() => false)]);
      }
      if (!clean) await retireBrowser(browser, owned);
      return;
    }
    if (stuck) clean = false;
    if (clean) {
      cleanup.stop = false;
      const stopAt = setTimeout(() => { cleanup.stop = true; }, 5000);
      try {
        clean = await Promise.race([closeStrayTabs().catch(() => false), timeout(5000).then(() => false)]);
      } finally {
        cleanup.stop = true; // the 5 s are up: the loop must not touch the next visitor's tabs
        clearTimeout(stopAt);
      }
    }
    if (clean) {
      clean = await Promise.race([wipeSharedProfile().catch(() => false), timeout(5000).then(() => false)]);
    }
    if (!clean) await retireBrowser(browser, owned);
  };
  const run = async () => {
    try {
      page = await openTracked(browser, opts);
    } catch (e) {
      // A crashed renderer can leave the reused browser unable to open tabs: restart it once.
      if (signal?.aborted || ended || !/Target closed|Protocol error|Connection closed/i.test(String(e?.message))) throw e;
      if (browserPromise === browserPromiseUsed) await retireBrowser(browser, owned);
      if (signal?.aborted || ended) throw e;
      browserPromiseUsed = getBrowser();
      browser = await browserPromiseUsed;
      if (signal?.aborted || ended) { await retireBrowser(browser, owned); throw e; }
      page = await openTracked(browser, opts);
    }
    return render();
  };
  const render = async () => {
    const landed = await navigate(page, url, left);
    if (landed) {
      if (!ALLOW_PRIVATE && !(await hostAllowed(new URL(landed).hostname))) throw new HttpError(403, 'Blocked: the page redirected to a private network address');
      pages.delete(page);
      await closePage(page);
      page = await openTracked(browser, opts);
      if (await navigate(page, landed, left)) throw new HttpError(502, 'Could not load page: it keeps redirecting between sites');
    }
    await passChallenge(page, left);
    await settle(page, left, raw);

    let focus = null;
    let hits = [];
    if (actions.length) {
      let current;
      ({ current, hits } = await runActions(page, actions, left));
      if (current !== page) {
        // The click opened a new tab: carry on in it, keeping the same profile.
        const old = page;
        page = current;
        page.lensContext = old.lensContext;
        page.lensOrigins = old.lensOrigins;
        try { page.lensOrigins.add(new URL(page.url()).origin); } catch {}
        pages.delete(old);
        await old.close().catch(() => {});
      }
      if (actions.at(-1).type === 'click') focus = await focusedField(page);
      await settle(page, left, raw);
    }
    // Screenshots are taken in document coordinates: scroll back so sticky bars sit at the top.
    await page.evaluate(() => scrollTo({ top: 0, left: 0, behavior: 'instant' })).catch(() => {});

    const info = await page.evaluate(() => {
      const de = document.documentElement;
      return {
        lang: de.lang || document.querySelector('meta[http-equiv="content-language" i]')?.content || '',
        title: document.title || '',
        height: Math.ceil(Math.max(de.scrollHeight, document.body?.scrollHeight ?? 0)),
      };
    });
    const height = Math.max(1, Math.min(info.height, MAX_HEIGHT));
    // Long pages (webtoons) are cut into several images that the client stacks.
    const images = [];
    let bytes = 0;
    let cut = info.height > MAX_HEIGHT;
    for (let y = 0; y < height; y += CHUNK) {
      if (images.length && left() < 6000) { cut = true; break; } // out of time: return what we have
      const h = Math.min(CHUNK, height - y);
      const buf = await page.screenshot({ ...SHOT, clip: { x: 0, y, width, height: h }, captureBeyondViewport: true });
      if (images.length && bytes + buf.length > RESPONSE_BUDGET) { cut = true; break; }
      bytes += buf.length;
      images.push({ h, buf });
    }
    return { images, ...info, url: page.url(), truncated: cut, focus, hits, cookies: await siteCookies(page) };
  };
  try {
    return await Promise.race([
      run(),
      timeout(Math.max(0, left()) + OVERTIME).then(() => {
        throw new HttpError(504, 'The page took too long. Try again, or paste a screenshot of it.');
      }),
      ...(signal ? [abortRejection(signal)] : []),
    ]);
  } finally {
    await closeAllPages(); // a frozen page or a late tab must not keep the next visitor waiting
  }
}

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
async function fetchJsonViaBrowser(origin, urls, signal) {
  return withSlot(async () => {
    if (signal?.aborted) throw cancelled();
    const browser = await getBrowser();
    let page;
    try {
      page = await browser.newPage();
      notePage(browser, page);
      const work = (async () => {
        await page.setUserAgent({ userAgent: (await browser.userAgent()).replace('HeadlessChrome', 'Chrome') });
        watchPage(page);
        await page.setRequestInterception(true);
        page.on('request', (req) => {
          if (req.isInterceptResolutionHandled()) return;
          const skip = ['image', 'media', 'font'].includes(req.resourceType());
          (skip ? req.abort() : req.continue()).catch(() => {});
        });
        const deadline = Date.now() + CAPTURE_BUDGET;
        await page.goto(origin, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT }).catch(() => {});
        await passChallenge(page, () => deadline - Date.now());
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
      })();
      try {
        return await (signal ? Promise.race([work, abortRejection(signal)]) : work);
      } finally {
        await Promise.race([page.close().catch(() => {}), timeout(5000)]);
      }
    } finally {
      if (page) browserPages.get(browser)?.delete(page);
    }
  }, signal);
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

async function mangadexChapter(href, signal) {
  if (signal?.aborted) throw cancelled();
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
    results = await fetchJsonViaBrowser('https://mangadex.org/', urls, signal).catch(() => [{ status: e.upstream ?? 0, body: null }]);
  }
  const failed = results.find((r) => !r.body);
  if (failed) throw mangadexError(failed.status);
  const [chapter, home] = results.map((r) => r.body);

  const a = chapter.data?.attributes ?? {};
  const manga = chapter.data?.relationships?.find((r) => r.type === 'manga')?.attributes;
  const mangaTitle = manga?.title?.en ?? Object.values(manga?.title ?? {})[0];
  const files = home.chapter?.data ?? [];
  if (!files.length) throw new HttpError(404, 'This chapter has no pages on MangaDex (it is probably hosted on an external site).');
  return {
    kind: 'pages',
    title: [mangaTitle, a.chapter && `Ch. ${a.chapter}`, a.title].filter(Boolean).join(' · ') || 'MangaDex chapter',
    url: href,
    lang: a.translatedLanguage ?? '',
    start: Math.min(files.length - 1, Math.max(0, (Number(pageNo) || 1) - 1)),
    // Through our proxy: MangaDex@Home echoes the requesting origin in its CORS
    // header, but its CDN caches that per image, so direct loads fail at random.
    pages: files.map((f) => ({ src: `/api/img?u=${encodeURIComponent(`${home.baseUrl}/data/${home.chapter.hash}/${f}`)}`, dpr: 1 })),
  };
}

// ---- Entry points ------------------------------------------------------------
/**
 * /api/capture -> manifest of page images.
 * GET ?url=&width=&scale=&mobile=&lang=, or POST the same fields as JSON plus, for
 * interactive sessions, `raw` (keep modals), `cookies` and `actions` (see runActions).
 */
export async function captureManifest(params, body = null, signal = null) {
  const deadline = Date.now() + CAPTURE_BUDGET; // includes starting Chromium on a cold start
  const get = (k) => (body && body[k] !== undefined ? String(body[k]) : params.get(k));
  const target = normalizeUrl(get('url'));
  const width = Math.min(1920, Math.max(320, Number.parseInt(get('width'), 10) || 1280));
  // Desktop-width shots at 2x are slow to encode on a serverless CPU: 1.5x still reads fine.
  const scale = Math.min(SERVERLESS && width > 800 ? 1.5 : 3, Math.max(1, Number(get('scale')) || 2));
  const mobile = ['1', 'true'].includes(get('mobile'));
  const raw = ['1', 'true'].includes(get('raw'));
  const langParam = get('lang') ?? '';
  const lang = /^[a-z]{2,3}(-[a-z0-9]{2,8})*$/i.test(langParam) ? langParam : '';
  const actions = cleanActions(body?.actions);
  const cookies = cleanCookies(body?.cookies);
  if (!ALLOW_PRIVATE) {
    const ok = await hostAllowed(target.hostname);
    if (ok === null) throw new HttpError(400, `Could not resolve ${target.hostname}`);
    if (!ok) throw new HttpError(403, 'Refusing to capture local/private network addresses (set ALLOW_PRIVATE=1 to allow)');
  }
  if (MANGADEX.test(target.href) && !raw && !actions.length) return mangadexChapter(target.href, signal);

  const r = await withSlot(() => capture(target.href, { width, scale, mobile, lang, deadline, raw, actions, cookies, signal }), signal);
  return {
    kind: 'screenshot',
    title: r.title.slice(0, 300),
    url: r.url,
    lang: r.lang.slice(0, 40),
    truncated: r.truncated,
    continuous: r.images.length > 1,
    width, mobile,
    focus: r.focus,
    hits: r.hits,
    cookies: r.cookies,
    pages: r.images.map((im) => ({
      // Buffer.from: puppeteer returns a plain Uint8Array on newer Node versions,
      // whose toString() ignores 'base64' (it gave "82,73,70,..." on Vercel).
      src: `data:image/${SHOT.type};base64,${Buffer.from(im.buf).toString('base64')}`,
      width: width * scale,
      height: im.h * scale,
      dpr: scale,
    })),
  };
}

const IMAGE_HOSTS = /(^|\.)mangadex\.network$|^uploads\.mangadex\.org$/i;

// ---- General image fallback (bookmarklet engine) -------------------------------------
// Last resort for images a site's CDN won't let the engine read directly. It must
// never become an open proxy: only our own engine page may call it, only raster
// images come back, and every hop is checked against the private-network guard.
// IMG_FALLBACK=0 turns it off.
const IMG_FALLBACK = process.env.IMG_FALLBACK !== '0';
const MAX_IMAGE = SERVERLESS ? 4_400_000 : 20_000_000;
const MAX_REDIRECTS = 3;
const FALLBACK_HEADERS = { 'cache-control': 'private, max-age=3600', 'content-security-policy': "default-src 'none'; sandbox" };

/** Our engine sends x-lens-engine: 1, which another website can't add without a CORS preflight we never answer. */
function fromEngine(headers) {
  const site = headers['sec-fetch-site'];
  return headers['x-lens-engine'] === '1' && (!site || site === 'same-origin');
}

// Plain GET: no cookies, Referer or Origin, and an honest user agent.
function getOnce(u, signal) {
  return new Promise((resolve, reject) => {
    const lib = u.protocol === 'https:' ? https : http;
    const headers = { 'user-agent': API_UA, accept: 'image/avif,image/webp,image/*', 'accept-encoding': 'identity' };
    lib.request(u, { method: 'GET', headers, lookup: guardedLookup, agent: false, signal }, resolve)
      .on('error', reject)
      .end();
  });
}

/** Follows up to MAX_REDIRECTS by hand; returns the final response (not yet read). */
async function getImage(first, signal) {
  let u = first;
  for (let hop = 0; ; hop++) {
    if (!/^https?:$/.test(u.protocol) || u.username || u.password || u.port) throw new HttpError(403, 'Refusing this image address');
    const ok = await hostAllowed(u.hostname);
    if (ok === null) throw new HttpError(502, `Could not resolve ${u.hostname}`);
    if (!ok) throw new HttpError(403, 'Blocked host');
    let res;
    try {
      res = await getOnce(u, signal);
    } catch (e) {
      throw new HttpError(502, `Couldn't reach ${u.hostname}: ${firstLine(e.cause ?? e)}`);
    }
    const location = res.headers.location;
    if (res.statusCode < 300 || res.statusCode >= 400 || !location) return res;
    res.resume();
    if (hop >= MAX_REDIRECTS) throw new HttpError(502, 'Too many redirects');
    try { u = new URL(location, u); } catch { throw new HttpError(502, 'Bad redirect'); }
  }
}

/** The image type from its leading bytes, or null. Never SVG or HTML. */
function sniffImage(b) {
  const ascii = (from, to) => b.toString('latin1', from, to);
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp';
  if (ascii(0, 4) === 'GIF8') return 'image/gif';
  if (ascii(4, 8) === 'ftyp' && /^avi[fs]$/.test(ascii(8, 12))) return 'image/avif';
  return null;
}

/** Reads a response body, stopping (not buffering on) once it passes `max`. */
async function readBody(res, max, { cut = false, check } = {}) {
  const chunks = [];
  let size = 0;
  for await (const c of res) {
    chunks.push(c);
    size += c.length;
    if (size > max) {
      res.destroy();
      if (cut) break;
      throw new HttpError(502, 'Image too large');
    }
    if (check && size >= 12) { check(Buffer.concat(chunks)); check = null; } // refuse a non-image after the first bytes
  }
  return Buffer.concat(chunks);
}

/** The error for a non-image answer: a bot check gets its own code and is never retried. */
async function upstreamFailure(res, host) {
  const botCheck = (why) => new HttpError(502, `${host} is showing a bot check that only you can pass in your own browser (${why}).`, 'bot-check');
  if (isBotCheckHeader(res.headers['cf-mitigated'])) { res.resume(); return botCheck('cf-mitigated'); }
  if (/html/i.test(res.headers['content-type'] ?? '')) {
    const html = (await readBody(res, 65_536, { cut: true })).toString('utf8');
    if (isBotCheckPage(res.statusCode, html)) return botCheck(`HTTP ${res.statusCode}`);
  } else res.resume();
  return new HttpError(502, `${host} returned HTTP ${res.statusCode}`);
}

async function fallbackImage(u) {
  const signal = AbortSignal.timeout(12_000);
  try {
    const res = await getImage(u, signal);
    if (res.statusCode !== 200) throw await upstreamFailure(res, u.hostname);
    if (isBotCheckHeader(res.headers['cf-mitigated'])) throw await upstreamFailure(res, u.hostname);
    if (Number(res.headers['content-length']) > MAX_IMAGE) { res.destroy(); throw new HttpError(502, 'Image too large'); }
    const notImage = () => new HttpError(502, 'Upstream did not return a JPEG, PNG, WebP, GIF or AVIF image');
    const buf = await readBody(res, MAX_IMAGE, { check: (head) => { if (!sniffImage(head)) throw notImage(); } });
    const type = sniffImage(buf);
    if (!type) throw notImage();
    return { type, buf, headers: FALLBACK_HEADERS };
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(504, `Couldn't read the image: ${firstLine(e)}`);
  }
}

/**
 * GET /api/img?u= -> a page image, same-origin so its pixels can be OCR'd.
 * MangaDex hosts are open to the app; any other host only through the engine
 * fallback above (`req` supplies its headers). `headers` overrides the defaults.
 */
export async function proxyImage(params, req = null) {
  let u;
  try { u = new URL(params.get('u') ?? ''); } catch { throw new HttpError(400, 'Bad image URL'); }
  if (u.protocol !== 'https:' || !IMAGE_HOSTS.test(u.hostname)) {
    if (IMG_FALLBACK && req?.method === 'GET' && fromEngine(req.headers)) return fallbackImage(u);
    throw new HttpError(403, 'Only MangaDex page images can be proxied');
  }
  const r = await fetchChecked(u.href, 'image/avif,image/webp,image/*');
  const type = r.headers.get('content-type') ?? '';
  if (!type.startsWith('image/')) throw new HttpError(502, 'Upstream did not return an image');
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length > (SERVERLESS ? 4_400_000 : 20_000_000)) throw new HttpError(502, 'Image too large');
  return { type, buf };
}
