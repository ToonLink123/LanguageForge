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
import { Readable } from 'node:stream';
import { HttpError, hostAllowed, isBotCheckHeader, isBotCheckPage } from './core.js';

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
  'content-encoding', 'content-length', 'transfer-encoding', 'connection', 'keep-alive', 'alt-svc',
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

/** Handles one /p/... request (Node http req/res). */
export async function proxyRequest(req, res, reqUrl) {
  const target = fromProxy(reqUrl.pathname, reqUrl.search);
  if (!target) throw new HttpError(400, 'Bad proxied address');
  if (isBlocked(target)) return void sendBlocked(req, res);
  if (!ALLOW_PRIVATE && !(await hostAllowed(target.hostname))) throw new HttpError(403, 'Refusing to open local/private network addresses');

  const headers = {};
  for (const h of FORWARD_REQUEST) if (req.headers[h]) headers[h] = req.headers[h];
  // Referer / Origin point back at the real site, not at us.
  const ref = req.headers.referer && fromProxy(new URL(req.headers.referer).pathname, new URL(req.headers.referer).search);
  if (ref) headers.referer = ref.href;
  if (req.headers.origin) headers.origin = target.origin;

  const hasBody = !['GET', 'HEAD'].includes(req.method);
  let upstream;
  try {
    upstream = await fetch(target, {
      method: req.method,
      headers,
      body: hasBody ? Readable.toWeb(req) : undefined,
      duplex: hasBody ? 'half' : undefined,
      redirect: 'manual',
      signal: AbortSignal.timeout(30_000),
    });
  } catch (e) {
    throw new HttpError(502, `Couldn't reach ${target.hostname}: ${String(e?.cause?.message ?? e?.message ?? e)}`);
  }

  const out = {};
  upstream.headers.forEach((v, k) => { if (!DROP_RESPONSE.has(k)) out[k] = v; });
  const cookies = upstream.headers.getSetCookie?.() ?? [];
  if (cookies.length) out['set-cookie'] = cookies.map((c) => rewriteSetCookie(c, target));
  const location = upstream.headers.get('location');
  if (location) out.location = rewriteUrl(location, target.href);
  const type = upstream.headers.get('content-type') ?? '';
  out['cross-origin-embedder-policy'] = 'credentialless'; // the app page is cross-origin isolated
  out['referrer-policy'] = 'same-origin'; // lets stray root-relative requests find their site (see leakRedirect)
  // A page navigation that got a bot check: say so, don't show a check that can't work here.
  const isNav = ['iframe', 'document'].includes(req.headers['sec-fetch-dest']);
  if (isNav && isBotCheckHeader(upstream.headers.get('cf-mitigated'))) {
    upstream.body?.cancel().catch(() => {});
    return void sendBotCheck(res);
  }

  if (/text\/html|application\/xhtml/i.test(type) && req.method !== 'HEAD') {
    const html = decode(Buffer.from(await upstream.arrayBuffer()), type);
    if (isNav && isBotCheckPage(upstream.status, html)) return void sendBotCheck(res);
    out['content-type'] = 'text/html; charset=utf-8';
    out['cache-control'] = 'no-store';
    res.writeHead(upstream.status, out);
    return void res.end(rewriteHtml(html, target.href));
  }
  if (/text\/css/i.test(type) && req.method !== 'HEAD') {
    const css = decode(Buffer.from(await upstream.arrayBuffer()), type);
    out['content-type'] = 'text/css; charset=utf-8';
    res.writeHead(upstream.status, out);
    return void res.end(rewriteCss(css, target.href));
  }
  res.writeHead(upstream.status, out);
  if (!upstream.body || req.method === 'HEAD') return void res.end();
  Readable.fromWeb(upstream.body).on('error', () => res.destroy()).pipe(res);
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

