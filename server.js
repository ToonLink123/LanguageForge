// Local server: serves the app and the two API routes from lib/core.js (the same
// code Vercel runs as functions). Rendering uses your installed Chrome/Edge.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

// The bookmarklet and the engine page it embeds load on other sites, some of which
// send Cross-Origin-Embedder-Policy: require-corp. (Keep in sync with vercel.json.)
const CROSS_ORIGIN_FILES = new Set([
  '/engine.html', '/engine.js', '/bookmarklet.js', '/bookmarklet-link.js',
  '/ocr.js', '/translator.js', '/languages.js', '/bubbles.js', '/paint.js',
  '/paddle-worker.js', '/bubble-worker.js', '/translate-worker.js',
]);
import { BASE_HEADERS, HttpError, captureManifest, closeBrowser, errorResponse, findBrowser, proxyImage } from './lib/core.js';
import { createLiveServer, originsFor, startLive } from './lib/live-server.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');
// Served for any service worker script request on this origin (see the request handler). It only
// works as an update of an existing worker: with no old worker to replace it throws, so a page
// can never get a new registration (and a script it cached cannot use one to install itself).
const WORKER_CLEANUP = `if (!self.registration.active && !self.registration.waiting) throw new Error('No service workers here');
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.registration.unregister()));`;
const PORT = Number(process.env.PORT) || 5050;
const HOST = process.env.HOST || '127.0.0.1';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
};

/** False for a request another origin's page sent, the Live origin included. */
function fromApp({ headers }) {
  const site = headers['sec-fetch-site']; // missing on plain http over the network
  if (site && site !== 'same-origin' && site !== 'none') return false;
  try { return !headers.origin || new URL(headers.origin).host === headers.host; } catch { return false; }
}

function sendJson(res, status, body) {
  res.writeHead(status, { ...BASE_HEADERS, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

/** JSON request body (interactive sessions POST cookies + steps), or null. */
async function readJson(req) {
  if (req.method !== 'POST') return null;
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > 1_000_000) throw new HttpError(413, 'Request too large');
    chunks.push(c);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null'); } catch { throw new HttpError(400, 'Bad JSON body'); }
}

async function serveStatic(pathname, req, res, extra = {}) {
  let rel;
  try { rel = decodeURIComponent(pathname); } catch { throw new HttpError(400, 'Bad path'); }
  if (rel.endsWith('/')) rel += 'index.html';
  const file = path.join(ROOT, path.normalize(rel));
  if (!file.startsWith(ROOT + path.sep)) throw new HttpError(403, 'Forbidden');
  // Made for other websites (the bookmark); from Live, on our own host, it would share our storage.
  if (rel === '/engine.html' && req.headers['sec-fetch-site'] === 'same-site') throw new HttpError(403, 'Forbidden');
  let data;
  try { data = await readFile(file); } catch { throw new HttpError(404, 'Not found'); }
  res.writeHead(200, {
    ...BASE_HEADERS,
    'content-type': MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
    // Small files; no-store guarantees a reload never mixes old and new modules.
      'cache-control': 'no-store',
      ...(CROSS_ORIGIN_FILES.has(rel) && { 'cross-origin-resource-policy': 'cross-origin' }),
      ...(rel === '/index.html' && { 'content-security-policy': "frame-ancestors 'none'" }),
      ...extra,
    });
  res.end(req.method === 'HEAD' ? undefined : data);
}

// Live pages share the app's host name, and cookies ignore the port: one could plant so many that
// Node's usual limit (16 KB of headers) turns the app away. Browsers keep up to about 740 KB per host.
const server = http.createServer({ maxHeaderSize: 1 << 20 }, async (req, res) => {
  let u;
  try { u = new URL(req.url, 'http://localhost'); } catch { res.writeHead(400).end(); return; }
  try {
    // Live pages used to be served here, and a worker registered from one could answer for the
    // whole app. The app has none of its own: every worker script request gets one that
    // unregisters itself. Answering 403 would leave a hostile worker from an earlier version in
    // place, because a failed update check keeps it.
    if (req.headers['service-worker'] === 'script') {
      res.writeHead(200, {
        'content-type': 'text/javascript; charset=utf-8',
        'cache-control': 'no-store',
        'service-worker-allowed': '/',
      });
      return void res.end(WORKER_CLEANUP);
    }
    if (u.pathname.startsWith('/api/') && !fromApp(req)) throw new HttpError(403, 'Only the app itself can use this');
    if (u.pathname === '/api/config') {
      const origins = originsFor(req.headers.host);
      return void sendJson(res, 200, { proxy: !!origins.live, ...origins });
    }
    const isCapturePost = req.method === 'POST' && u.pathname === '/api/capture';
    if (req.method !== 'GET' && req.method !== 'HEAD' && !isCapturePost) throw new HttpError(405, 'Method not allowed');
    if (u.pathname === '/api/capture') {
      // The visitor pressed Stop, closed the tab or left the page: stop the capture.
      const ac = new AbortController();
      const gone = () => { if (!res.writableEnded) ac.abort(); };
      res.on('close', gone);
      try {
        const manifest = await captureManifest(u.searchParams, await readJson(req), ac.signal);
        if (!res.destroyed) sendJson(res, 200, manifest);
      } finally {
        res.off('close', gone);
      }
      return;
    }
    if (u.pathname === '/api/img') {
        const { type, buf, headers } = await proxyImage(u.searchParams, req);
        res.writeHead(200, { ...BASE_HEADERS, 'content-type': type, 'cache-control': 'public, max-age=86400', ...headers });
      return void res.end(buf);
    }
    await serveStatic(u.pathname, req, res);
  } catch (e) {
    if (res.headersSent) return void res.destroy();
    const { status, body } = errorResponse(e);
    sendJson(res, status, body);
  }
});

const liveServer = createLiveServer(serveStatic);

server.listen(PORT, HOST, async () => {
  const livePort = await startLive(liveServer, { port: PORT, host: HOST });
  const shown = HOST === '0.0.0.0' || HOST === '127.0.0.1' ? 'localhost' : HOST;
  console.log(`Lens Translate running at http://${shown}:${PORT}`);
  if (HOST === '0.0.0.0') {
    for (const nets of Object.values(os.networkInterfaces())) {
      for (const n of nets ?? []) if (n.family === 'IPv4' && !n.internal) console.log(`  on your network: http://${n.address}:${PORT}`);
    }
  }
  console.log(livePort ? `Live mode on port ${livePort}` : 'Live mode is off: no free port for it. Set LIVE_PORT.');
  console.log(`Renderer: ${findBrowser() ?? 'NOT FOUND - set CHROME_PATH'}`);
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    await closeBrowser();
    process.exit(0);
  });
}
