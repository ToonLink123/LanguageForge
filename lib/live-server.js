// Live mode's own origin. The sites shown in Live are served from here and never from the app's
// address, so their scripts can't read what the app stores, reach its window or use its API.
// Same host name as the app, another port: cookies stay first-party, so logins in Live work.
import http from 'node:http';
import { HttpError, errorResponse } from './core.js';
import { PREFIX, leakRedirect, proxyRequest, proxyUpgrade } from './proxy.js';

// 5050 -> 15050: not the app's next port, which a second copy of the app may want.
const AWAY = 10_000;
const TRIES = 10;
const publicUrl = (name) => { try { return new URL(process.env[name]); } catch { return null; } };
const PUBLIC_APP = publicUrl('PUBLIC_URL');
const PUBLIC_LIVE = publicUrl('PUBLIC_LIVE_URL');

// The page that holds the site, and what it imports. Nothing else of the app is served here.
const FILES = new Set(['/live.html', '/live-page.js', '/live-text.js', '/languages.js', '/paint.js', '/bubbles.js', '/overlay.css', '/proxy-rt.js']);

const hostUrl = (host) => { try { return new URL(`http://${host}`); } catch { return null; } };
let appPort = 0;
let livePort = 0;

/**
 * { app, live } origins for a visitor who reached the app at this Host header. live is null, with a
 * reason, when no port was free for Live ('port') or only one address leads to us ('address').
 */
export function originsFor(host) {
  if (PUBLIC_APP && PUBLIC_LIVE && host === PUBLIC_APP.host) return { app: PUBLIC_APP.origin, live: PUBLIC_LIVE.origin };
  const u = hostUrl(host);
  const direct = u && livePort && Number(u.port || 80) === appPort;
  if (direct) return { app: u.origin, live: `http://${u.hostname}:${livePort}` };
  return { app: u?.origin ?? null, live: null, reason: livePort ? 'address' : 'port' };
}

/** What every answer from this origin carries, for a request with this Host header. */
function guardHeaders(host) {
  const isPublic = !!PUBLIC_LIVE && host === PUBLIC_LIVE.host;
  const u = hostUrl(host);
  const app = isPublic ? PUBLIC_APP?.origin : u && `http://${u.hostname}:${appPort}`;
  return {
    // connect-src: browsers enforce it in workers and blank frames too, where proxy-rt.js can be got round.
    'content-security-policy': `connect-src 'self' ws://${host} wss://${host} data: blob:; frame-ancestors 'self' ${app ?? ''}`,
    'cross-origin-embedder-policy': 'credentialless',
    'cross-origin-resource-policy': isPublic ? 'cross-origin' : 'same-site',
    'origin-agent-cluster': '?1', // a process of its own in Chrome: an endless script stops the site, not the app
  };
}

export function createLiveServer(serveStatic) {
  const server = http.createServer(async (req, res) => {
    let u;
    try { u = new URL(req.url, 'http://localhost'); } catch { res.writeHead(400).end(); return; }
    for (const [k, v] of Object.entries(guardHeaders(req.headers.host))) res.setHeader(k, v);
    try {
      if (req.headers['service-worker']) throw new HttpError(403, 'No service workers in Live mode'); // one could answer for every site here
      const to = leakRedirect(req, u);
      if (to) { res.writeHead(307, { location: to }); return void res.end(); }
      if (u.pathname.startsWith(PREFIX)) return void (await proxyRequest(req, res, u, { partitioned: !!PUBLIC_LIVE && req.headers.host === PUBLIC_LIVE.host }));
      if (!FILES.has(u.pathname) || !/^(GET|HEAD)$/.test(req.method)) throw new HttpError(404, 'Not found');
      // Chrome counts an IP address as another site, so an app at 127.0.0.1 could not frame the page
      // under a same-site policy. frame-ancestors still lets only the app frame it.
      await serveStatic(u.pathname, req, res, {
        'cross-origin-opener-policy': 'unsafe-none',
        ...(u.pathname === '/live.html' && { 'cross-origin-resource-policy': 'cross-origin' }),
      });
    } catch (e) {
      if (res.headersSent) return void res.destroy();
      const { status, body } = errorResponse(e);
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(body));
    }
  });
  server.on('upgrade', (req, socket, head) => {
    let u = null;
    try { u = new URL(req.url, 'http://localhost'); } catch {}
    if (!u?.pathname.startsWith(PREFIX)) return void socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    proxyUpgrade(req, socket, head, u).catch((e) => { console.error(e); socket.destroy(); });
  });
  return server;
}

const listen = (server, port, host) => new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(port, host, () => { server.off('error', reject); resolve(server.address().port); });
});

/** Starts the Live origin next to the app. Resolves its port, or 0 when none is free: the app then runs without Live. */
export async function startLive(server, { port, host }) {
  appPort = port;
  const fixed = Number(process.env.LIVE_PORT);
  const first = port + AWAY + TRIES <= 65_535 ? port + AWAY : port - AWAY;
  for (const p of fixed ? [fixed] : Array.from({ length: TRIES }, (_, i) => first + i)) {
    try { return (livePort = await listen(server, p, host)); } catch (e) {
      if (!['EADDRINUSE', 'EACCES'].includes(e.code)) throw e; // EACCES: a range Windows keeps for itself
    }
  }
  return 0;
}
