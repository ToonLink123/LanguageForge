// Live mode: a Wayback-Machine-style rewriting proxy. Pages are served from
//   /p/<scheme>/<host>/<path>?<query>
// on our own origin, with every link, image, script and stylesheet address
// rewritten to go through it, and a small runtime (public/proxy-rt.js) that does
// the same for addresses scripts build later. Because the proxied page is then
// same-origin with the app, the app can show it in an iframe, let the visitor use
// it normally (scroll, click, log in) and read its images' pixels for OCR.
//
// Self-hosted only: Vercel's fair-use policy lists proxies as never allowed, so
// the Vercel deployment doesn't include this route (see api/config.js).
import http from 'node:http';
import https from 'node:https';
import zlib from 'node:zlib';
import { pipeline } from 'node:stream';
import { HttpError, guardedLookup, hostAllowed, isBotCheckHeader, isBotCheckPage } from './core.js';

export const PREFIX = '/p/';
const ALLOW_PRIVATE = process.env.ALLOW_PRIVATE === '1';

/** https://example.com/a/b?c -> /p/https/example.com/a/b?c */
export function toProxy(url) {
  const u = url instanceof URL ? url : new URL(url);
  return `${PREFIX}${u.protocol.slice(0, -1)}/${u.host}${u.pathname}${u.search}${u.hash}`;
}

/** /p/https/example.com/a/b + ?c -> URL https://example.com/a/b?c (or null). */
export function fromProxy(pathname, search = '') {
  const m = pathname.match(/^\/p\/(https?)\/([^/]+)(\/.*)?$/);
  if (!m) return null;
  try { return new URL(`${m[1]}://${m[2]}${m[3] ?? '/'}${search}`); } catch { return null; }
}

const SKIP = /^(#|javascript:|mailto:|tel:|data:|blob:|about:|sms:)/i;

function rewriteUrl(raw, base) {
  const v = raw.trim();
  if (!v || SKIP.test(v) || v.startsWith(PREFIX)) return raw;
  try {
    const u = new URL(v, base);
    return u.protocol === 'http:' || u.protocol === 'https:' ? toProxy(u) : raw;
  } catch {
    return raw;
  }
}

const rewriteSrcset = (value, base) => value.split(',').map((part) => {
  const [url, ...rest] = part.trim().split(/\s+/);
  return url ? [rewriteUrl(url, base), ...rest].join(' ') : part;
}).join(', ');

export function rewriteCss(css, base) {
  return css
    .replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (m, q, url) => `url(${q}${rewriteUrl(url, base)}${q})`)
    .replace(/@import\s+(['"])([^'"]+)\1/gi, (m, q, url) => `@import ${q}${rewriteUrl(url, base)}${q}`);
}

const URL_ATTRS = new Set(['src', 'href', 'action', 'poster', 'formaction', 'background', 'data-src', 'data-lazy-src', 'data-original', 'data-url', 'data-lazy', 'data-full-url']);
const decodeAttr = (s) => s.replace(/&amp;/g, '&');
const encodeAttr = (s) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;');

/** Rewrites the addresses in an HTML document and injects the runtime. */
export function rewriteHtml(html, pageUrl) {
  let base = pageUrl;
  const baseTag = html.match(/<base\s[^>]*href\s*=\s*["']([^"']+)["'][^>]*>/i);
  if (baseTag) {
    try { base = new URL(decodeAttr(baseTag[1]), pageUrl).href; } catch {}
  }
  let out = html.replace(/<([a-zA-Z][\w:-]*)(\s[^<>]*?)?(\/?)>/g, (tag, name, attrs = '', selfClose) => {
    const lower = name.toLowerCase();
    if (lower === 'base') return ''; // every address below is made absolute instead
    if (lower === 'meta' && /http-equiv\s*=\s*["']?content-security-policy/i.test(attrs)) return '';
    if (!attrs) return tag;
    const isRefresh = lower === 'meta' && /http-equiv\s*=\s*["']?refresh/i.test(attrs);
    const newAttrs = attrs.replace(/(\s)([\w:-]+)(\s*=\s*)("[^"]*"|'[^']*'|[^\s"'>]+)/g, (m, sp, attr, eq, quoted) => {
      const a = attr.toLowerCase();
      const value = decodeAttr(quoted.replace(/^["']|["']$/g, ''));
      if (a === 'integrity' || a === 'nonce') return ''; // rewritten stylesheets no longer match their hashes
      let next = null;
      if (URL_ATTRS.has(a)) next = rewriteUrl(value, base);
      else if (a === 'srcset' || a === 'data-srcset' || a === 'imagesrcset') next = rewriteSrcset(value, base);
      else if (a === 'style') next = rewriteCss(value, base);
      else if (a === 'content' && isRefresh) next = value.replace(/(url\s*=\s*)(\S+)/i, (x, p, u) => p + rewriteUrl(u, base));
      else if (a === 'target' && lower === 'a' && /^_(blank|top|parent)$/i.test(value)) next = '_self'; // stay inside the live view
      return next === null ? m : `${sp}${attr}${eq}"${encodeAttr(next)}"`;
    });
    return `<${name}${newAttrs}${selfClose}>`;
  });
  out = out.replace(/(<style[^>]*>)([\s\S]*?)(<\/style>)/gi, (m, open, css, close) => open + rewriteCss(css, base) + close);
  const runtime = `<script src="/proxy-rt.js" data-real="${encodeAttr(pageUrl)}"></script>`;
  if (/<head[^>]*>/i.test(out)) return out.replace(/<head[^>]*>/i, (h) => h + runtime);
  if (/<html[^>]*>/i.test(out)) return out.replace(/<html[^>]*>/i, (h) => `${h}<head>${runtime}</head>`);
  return runtime + out;
}

function sniffCharset(buf, contentType) {
  const fromHeader = contentType.match(/charset=["']?([\w-]+)/i)?.[1];
  if (fromHeader) return fromHeader;
  const head = buf.subarray(0, 4096).toString('latin1');
  return head.match(/<meta[^>]+charset\s*=\s*["']?([\w-]+)/i)?.[1] ?? 'utf-8';
}

function decode(buf, contentType) {
  try {
    return new TextDecoder(sniffCharset(buf, contentType)).decode(buf);
  } catch {
    return new TextDecoder('utf-8').decode(buf);
  }
}

/** Set-Cookie for the site -> Set-Cookie scoped to the site's /p/<scheme>/<host>/ path on our origin. */
function rewriteSetCookie(header, target) {
  const scope = `${PREFIX}${target.protocol.slice(0, -1)}/${target.host}/`;
  const parts = header.split(';').map((s) => s.trim()).filter((p) => !/^(domain|path|partitioned)\b/i.test(p));
  return [...parts, `Path=${scope}`].join('; ');
}

const DROP_RESPONSE = new Set([
  'content-security-policy', 'content-security-policy-report-only', 'x-frame-options', 'strict-transport-security',
  'cross-origin-embedder-policy', 'cross-origin-opener-policy', 'cross-origin-resource-policy',
  'transfer-encoding', 'connection', 'keep-alive', 'trailer', 'upgrade', 'alt-svc',
  'report-to', 'nel', 'set-cookie', 'location', 'clear-site-data',
]);
const FORWARD_REQUEST = ['accept', 'accept-language', 'user-agent', 'content-type', 'range', 'if-none-match', 'if-modified-since', 'cookie', 'x-requested-with'];

// Ads, trackers and social widgets are the heaviest scripts on manga sites, and in
// Live mode they share the main thread with the translator. They get an empty 200
// rather than an error, so pages that look for ad blockers carry on.
// LIVE_BLOCK=0 turns this off.
const BLOCK = process.env.LIVE_BLOCK !== '0';
const BLOCKED_HOSTS = /(^|\.)(doubleclick\.net|googlesyndication\.com|googletagservices\.com|googletagmanager\.com|google-analytics\.com|googleadservices\.com|adservice\.google\.com|amazon-adsystem\.com|adnxs\.com|criteo\.(com|net)|taboola\.com|outbrain\.com|scorecardresearch\.com|quantserve\.com|moatads\.com|rubiconproject\.com|pubmatic\.com|openx\.net|casalemedia\.com|adsrvr\.org|popads\.net|popcash\.net|propellerads\.com|exoclick\.com|juicyads\.com|hotjar\.com|clarity\.ms|connect\.facebook\.net|platform\.twitter\.com|ads-twitter\.com)$/i;
const BLOCKED_PATHS = [/^www\.facebook\.com\/plugins\//i, /^ssl\.pstatic\.net\/tveta\/libs\/glad\//i]; // share buttons; Naver's ad SDK
const EMPTY_GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

const isBlocked = (u) => BLOCK && (BLOCKED_HOSTS.test(u.hostname) || BLOCKED_PATHS.some((re) => re.test(u.host + u.pathname)));

function sendBlocked(req, res) {
  const dest = req.headers['sec-fetch-dest'] ?? '';
  const [type, body] = dest === 'script' ? ['text/javascript', '']
    : dest === 'style' ? ['text/css', '']
      : dest === 'image' ? ['image/gif', EMPTY_GIF]
        : dest === 'iframe' || dest === 'document' ? ['text/html', '<!doctype html>']
          : ['text/plain', ''];
  res.writeHead(200, { 'content-type': type, 'cache-control': 'max-age=86400', 'cross-origin-embedder-policy': 'credentialless' });
  res.end(body);
}

const PRIVATE = 'Refusing to open local/private network addresses';
const HEADERS_TIMEOUT = 30_000; // ms for a site to start answering; what it streams after that may take longer

async function checkHost(target) {
  if (ALLOW_PRIVATE) return;
  const ok = await hostAllowed(target.hostname);
  if (ok === null) throw new HttpError(502, `Could not resolve ${target.hostname}`);
  if (!ok) throw new HttpError(403, PRIVATE);
}

const send = (target, options) => (target.protocol === 'https:' ? https : http).request(target, { ...options, lookup: guardedLookup });

const upstreamError = (target, e) => (e?.code === 'EPRIVATE'
  ? new HttpError(403, PRIVATE)
  : new HttpError(502, `Couldn't reach ${target.hostname}: ${String(e?.cause?.message ?? e?.message ?? e)}`));

/** Sends the visitor's request on; resolves with the site's response, body not read yet. */
function openUpstream(req, target, headers, signal) {
  const hasBody = 'content-length' in req.headers || 'transfer-encoding' in req.headers;
  return new Promise((resolve, reject) => {
    const up = send(target, { method: req.method, headers, signal });
    up.on('response', resolve);
    up.on('error', (e) => {
      // The site closed an idle connection just as it was used again: once more on a new one.
      if (up.reusedSocket && e.code === 'ECONNRESET' && !hasBody) resolve(openUpstream(req, target, headers, signal));
      else reject(e);
    });
    if (hasBody) req.pipe(up);
    else up.end();
  });
}

const gunzip = () => zlib.createGunzip({ finishFlush: zlib.constants.Z_SYNC_FLUSH }); // a cut-off body is still worth showing
const UNZIP = { gzip: gunzip, 'x-gzip': gunzip, deflate: zlib.createInflate, br: zlib.createBrotliDecompress };

/** A response body, decompressed. */
async function readBody(upstream) {
  const unzip = UNZIP[upstream.headers['content-encoding']?.trim().toLowerCase()];
  const chunks = [];
  for await (const c of unzip ? pipeline(upstream, unzip(), () => {}) : upstream) chunks.push(c);
  return Buffer.concat(chunks);
}

/** Handles one /p/... request (Node http req/res). */
export async function proxyRequest(req, res, reqUrl) {
  const target = fromProxy(reqUrl.pathname, reqUrl.search);
  if (!target) throw new HttpError(400, 'Bad proxied address');
  if (isBlocked(target)) return void sendBlocked(req, res);
  await checkHost(target);

  const headers = {};
  for (const h of FORWARD_REQUEST) if (req.headers[h]) headers[h] = req.headers[h];
  if (req.headers['content-length']) headers['content-length'] = req.headers['content-length'];
  headers['accept-encoding'] = ['gzip', 'br'].filter((e) => req.headers['accept-encoding']?.includes(e)).join(', ') || 'identity';
  // Referer / Origin point back at the real site, not at us.
  const ref = req.headers.referer && fromProxy(new URL(req.headers.referer).pathname, new URL(req.headers.referer).search);
  if (ref) headers.referer = ref.href;
  if (req.headers.origin) headers.origin = target.origin;

  // Ends the upstream request when the site is too slow to answer or the visitor has left.
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(new Error('it took too long to answer')), HEADERS_TIMEOUT);
  res.on('close', () => {
    clearTimeout(timer);
    if (!res.writableFinished) abort.abort();
  });
  let upstream;
  try {
    upstream = await openUpstream(req, target, headers, abort.signal);
  } catch (e) {
    throw upstreamError(target, e);
  }

  const out = {};
  for (const [k, v] of Object.entries(upstream.headers)) if (!DROP_RESPONSE.has(k)) out[k] = v;
  if (upstream.headers['set-cookie']) out['set-cookie'] = upstream.headers['set-cookie'].map((c) => rewriteSetCookie(c, target));
  const { location } = upstream.headers;
  if (location) out.location = rewriteUrl(location, target.href);
  const type = upstream.headers['content-type'] ?? '';
  out['cross-origin-embedder-policy'] = 'credentialless'; // the app page is cross-origin isolated
  out['referrer-policy'] = 'same-origin'; // lets stray root-relative requests find their site (see leakRedirect)
  // A page navigation that got a bot check: say so, don't show a check that can't work here.
  const isNav = ['iframe', 'document'].includes(req.headers['sec-fetch-dest']);
  if (isNav && isBotCheckHeader(upstream.headers['cf-mitigated'])) {
    upstream.destroy();
    return void sendBotCheck(res);
  }

  const status = upstream.statusCode;
  const isHtml = /text\/html|application\/xhtml/i.test(type);
  if ((isHtml || /text\/css/i.test(type)) && req.method !== 'HEAD') {
    let text;
    try {
      text = decode(await readBody(upstream), type);
    } catch (e) {
      throw upstreamError(target, e);
    }
    if (isNav && isHtml && isBotCheckPage(status, text)) return void sendBotCheck(res);
    delete out['content-encoding'];
    delete out['content-length'];
    out['content-type'] = `text/${isHtml ? 'html' : 'css'}; charset=utf-8`;
    if (isHtml) out['cache-control'] = 'no-store';
    res.writeHead(status, out);
    return void res.end(isHtml ? rewriteHtml(text, target.href) : rewriteCss(text, target.href));
  }
  clearTimeout(timer); // streams, downloads and long polls may go on
  res.writeHead(status, out);
  pipeline(upstream, res, () => {});
}

/**
 * Handles a WebSocket opened by a live page (server 'upgrade' event). Same addresses as
 * proxyRequest (https = wss), and the same rule: the server never connects to a private address.
 */
export async function proxyUpgrade(req, socket, head, reqUrl) {
  socket.on('error', () => {});
  const refuse = (status, why = '') => {
    if (socket.writable) socket.end(`HTTP/1.1 ${status} ${http.STATUS_CODES[status] ?? ''}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(why)}\r\n\r\n${why}`);
  };
  // Browsers let any website open a WebSocket to us; only our own pages may use this one.
  let from = null;
  try { from = new URL(req.headers.origin).host; } catch {}
  if (from !== req.headers.host) return refuse(403, 'Only pages in Live mode can use this');
  // The handshake has no Referer, so the runtime names the page's own origin.
  const search = reqUrl.search.replace(/[?&]__lens_origin=([^&]*)$/, '');
  const target = fromProxy(reqUrl.pathname, search);
  if (!target) return refuse(404);
  if (isBlocked(target)) return refuse(403);
  let origin = target.origin;
  try { origin = new URL(reqUrl.searchParams.get('__lens_origin')).origin; } catch {}

  const headers = { connection: 'Upgrade', upgrade: 'websocket', origin };
  for (const h of ['user-agent', 'accept-language', 'cookie', 'sec-websocket-key', 'sec-websocket-version', 'sec-websocket-protocol', 'sec-websocket-extensions']) {
    if (req.headers[h]) headers[h] = req.headers[h];
  }
  try {
    await checkHost(target);
  } catch (e) {
    return refuse(e.status, e.message);
  }
  if (socket.destroyed) return;
  const up = send(target, { headers, agent: false });
  const timer = setTimeout(() => up.destroy(new Error('it took too long to answer')), HEADERS_TIMEOUT);
  const gone = () => up.destroy();
  socket.on('close', gone);
  up.on('error', (e) => {
    clearTimeout(timer);
    const { status, message } = upstreamError(target, e);
    refuse(status, message);
  });
  up.on('response', (r) => { // the site said no: pass its status on
    clearTimeout(timer);
    r.resume();
    refuse(r.statusCode);
  });
  up.on('upgrade', (r, upSocket, upHead) => {
    clearTimeout(timer);
    socket.off('close', gone);
    if (socket.destroyed) return void upSocket.destroy();
    const lines = ['HTTP/1.1 101 Switching Protocols'];
    for (let i = 0; i < r.rawHeaders.length; i += 2) {
      const [k, v] = [r.rawHeaders[i], r.rawHeaders[i + 1]];
      lines.push(`${k}: ${k.toLowerCase() === 'set-cookie' ? rewriteSetCookie(v, target) : v}`);
    }
    socket.write(`${lines.join('\r\n')}\r\n\r\n`, 'latin1');
    for (const s of [socket, upSocket]) {
      s.setTimeout(0);
      s.setNoDelay(true);
      s.setKeepAlive(true, 30_000);
    }
    if (upHead.length) socket.write(upHead);
    if (head.length) upSocket.write(head);
    pipeline(socket, upSocket, () => {});
    pipeline(upSocket, socket, () => {});
  });
  up.end();
}

/**
 * A root-relative address a script built (/api/next.json) reaches our origin
 * instead of the proxy. The proxied page's address is in the Referer: redirect.
 */
export function leakRedirect(req, reqUrl) {
  const ref = req.headers.referer;
  if (!ref) return null;
  let site;
  try { site = fromProxy(new URL(ref).pathname, ''); } catch { return null; }
  if (!site) return null;
  return toProxy(new URL(reqUrl.pathname + reqUrl.search, site.origin));
}
/** Our own small page in place of an upstream bot check; the app looks for data-lens-botcheck. */
function sendBotCheck(res) {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'cross-origin-embedder-policy': 'credentialless' });
  res.end('<!doctype html><html lang="en" data-lens-botcheck><meta charset="utf-8"><title>Bot check</title><body style="font:16px system-ui;padding:2em"><p>This site is showing a bot check that only you can pass in your own browser.</p></body></html>');
}

