import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import { findBrowser } from '../lib/core.js';
import { listen } from './helpers.js';

// On the serverless path all captures share one browser profile. A page that keeps
// rewriting its storage (or a tab it opened) must not leave anything behind for the
// next visitor once cleanup closes it: the wipe has to happen after the pages close.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..').replace(/\\/g, '/');

const RUNNER = `
import { registerHooks } from 'node:module';
import http from 'node:http';
import { pathToFileURL } from 'node:url';
registerHooks({ resolve(spec, ctx, next) {
  if (spec === '@sparticuz/chromium') {
    return { url: 'data:text/javascript,' + encodeURIComponent('export default { args: [], executablePath: async () => ' + JSON.stringify(process.env.STUB_CHROME) + ' }'), shortCircuit: true };
  }
  return next(spec, ctx);
} });
const { default: handler } = await import(pathToFileURL(process.env.FN_ROOT + '/api/capture.js').href);
const { closeBrowser } = await import(pathToFileURL(process.env.FN_ROOT + '/lib/core.js').href);
const server = http.createServer(async (req, res) => {
  if (req.url === '/__shutdown') {
    await closeBrowser();
    res.writeHead(200).end('bye');
    setTimeout(() => process.exit(0), 50);
    return;
  }
  await handler(req, res);
});
server.listen(Number(process.env.PORT), '127.0.0.1', () => console.log('ready'));
`;

const RENEW = `<script>
function tick() {
  try { document.cookie = 'login=visitor-A; path=/; max-age=3600'; } catch {}
  try { localStorage.setItem('token', 'visitor-A'); sessionStorage.setItem('token', 'visitor-A'); } catch {}
  try {
    const r = indexedDB.open('lens', 1);
    r.onupgradeneeded = () => { try { r.result.createObjectStore('s'); } catch {} };
    r.onsuccess = () => { try { r.result.transaction('s', 'readwrite').objectStore('s').put('visitor-A', 'token'); } catch {} };
  } catch {}
  try { caches.open('lens').then((c) => c.put('/lens', new Response('visitor-A'))).catch(() => {}); } catch {}
}
tick();
setInterval(tick, 5);
</script>`;

const PEEK = `<script>
const sync = { cookie: document.cookie.includes('visitor-A'), ls: localStorage.getItem('token'), ss: sessionStorage.getItem('token') };
(async () => {
  let idb = null;
  try {
    idb = await new Promise((res) => {
      const r = indexedDB.open('lens', 1);
      r.onsuccess = () => { try { const g = r.result.transaction('s').objectStore('s').get('token'); g.onsuccess = () => res(g.result ?? null); g.onerror = () => res(null); } catch { res(null); } };
      r.onerror = () => res(null);
      setTimeout(() => res(null), 300);
    });
  } catch {}
  let cache = false;
  try { cache = await caches.has('lens'); } catch {}
  const leak = sync.cookie || sync.ls === 'visitor-A' || sync.ss === 'visitor-A' || idb === 'visitor-A' || cache;
  document.title = 'peek ' + (leak ? 'LEAK' : 'clean') + ' ' + JSON.stringify({ ...sync, idb, cache });
})();
</script>`;

let shop;
const html = (title, body = '') => `<!doctype html><html lang="en"><title>${title}</title>${body}`;
const send = (res, title, body = '') => {
  if (res.destroyed) return;
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end(html(title, body));
};
const shopServer = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/renew') return send(res, 'renew', RENEW);
  if (u.pathname === '/peek') return send(res, 'peek', PEEK);
  if (u.pathname === '/tap') return send(res, 'tap', '<button style="position:absolute;left:0;top:0;width:300px;height:200px" onclick="window.open(\'/renew\')">open</button>');
  send(res, u.pathname.slice(1));
});

const waitFor = async (fn, ms = 20_000, step = 50) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, step));
  }
  return !!(await fn());
};

let fnChild;
let fnPort;
let fnUrl;
let err = '';

before(async () => {
  shop = shopServer;
  const shopPort = await listen(shop);
  const probe = net.createServer();
  fnPort = await listen(probe);
  await new Promise((r) => probe.close(r));
  fnUrl = `http://127.0.0.1:${fnPort}`;
  fnChild = spawn(process.execPath, ['--input-type=module', '-e', RUNNER], {
    cwd: ROOT,
    env: { ...process.env, ALLOW_PRIVATE: '1', VERCEL: '1', STUB_CHROME: findBrowser(), FN_ROOT: ROOT, PORT: String(fnPort) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  fnChild.stdout.on('data', (d) => { out += d; });
  fnChild.stderr.on('data', (d) => { err += d; });
  assert.ok(await waitFor(() => out.includes('ready'), 15_000), `the function started: ${err}`);
});

after(async () => {
  try { await fetch(`${fnUrl}/__shutdown`); } catch {}
  await waitFor(() => fnChild.exitCode !== null, 3000);
  try { fnChild.kill(); } catch {}
  shop.closeAllConnections();
  shop.close();
});

const postCapture = (url, body = {}) => fetch(`${fnUrl}/api/capture`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ width: 400, scale: 1, raw: true, url, ...body }),
}).then(async (r) => ({ status: r.status, body: await r.json() }));
const getCapture = (url) => fetch(`${fnUrl}/api/capture?width=400&scale=1&raw=1&url=${encodeURIComponent(url)}`)
  .then(async (r) => ({ status: r.status, body: await r.json() }));

test('a page that keeps rewriting its storage leaves nothing for the next capture in the shared Vercel profile', { skip: !findBrowser() && 'no browser', timeout: 90_000 }, async () => {
  const site = `http://127.0.0.1:${shop.address().port}`;
  const first = await postCapture(`${site}/renew`);
  assert.equal(first.status, 200, `visitor A's capture: ${JSON.stringify(first.body)}`);
  const next = await getCapture(`${site}/peek`);
  assert.equal(next.status, 200);
  assert.match(next.body.title, /^peek clean\b/, `visitor B saw visitor A's storage: ${next.body.title}`);
  assert.ok(!JSON.stringify(next.body.cookies ?? []).includes('visitor-A'), `visitor A's cookie leaked: ${JSON.stringify(next.body.cookies)}`);
});

test('a tab that keeps rewriting its storage leaves nothing for the next capture in the shared Vercel profile', { skip: !findBrowser() && 'no browser', timeout: 90_000 }, async () => {
  const site = `http://127.0.0.1:${shop.address().port}`;
  const first = await postCapture(`${site}/tap`, { actions: [{ type: 'click', x: 50, y: 50 }] });
  assert.equal(first.status, 200, `visitor A's capture: ${JSON.stringify(first.body)}`);
  const next = await getCapture(`${site}/peek`);
  assert.equal(next.status, 200);
  assert.match(next.body.title, /^peek clean\b/, `visitor B saw visitor A's storage: ${next.body.title}`);
});
