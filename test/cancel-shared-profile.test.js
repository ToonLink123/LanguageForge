import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import { findBrowser } from '../lib/core.js';
import { listen } from './helpers.js';

// On the serverless path all captures share one browser profile. A capture stopped
// while a tap's new tab is opening must close that tab and wipe the sites it
// visited, or its login cookie / localStorage survives into the next visitor's capture.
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

let shopPort;
let otherPort;
const hits = [];
const html = (title, body = '') => `<!doctype html><title>${title}</title>${body}`;
const send = (res, title, body = '') => {
  if (res.destroyed) return;
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end(html(title, body));
};
const button = (href) => `<button style="position:absolute;left:0;top:0;width:300px;height:200px" onclick="window.open('${href}')">open</button>`;
const shop = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  hits.push(u.pathname);
  if (u.pathname === '/home') return send(res, 'home', button('/account'));
  if (u.pathname === '/account') {
    return send(res, 'account', '<script>setInterval(() => { document.cookie = "login=visitor-A; path=/; max-age=3600"; }, 50)</script>account');
  }
  if (u.pathname === '/login') return send(res, 'login', button(`http://127.0.0.1:${otherPort}/idp`));
  if (u.pathname === '/busy-tab') return send(res, 'shown', '<script>window.open("/busy")</script>');
  if (u.pathname === '/busy') return send(res, 'busy', '<script>setTimeout(() => { while (true); }, 300)</script>');
  if (u.pathname === '/plain-tab') return send(res, 'shown', '<script>window.open("/normal")</script>');
  if (u.pathname === '/alert-tab') return send(res, 'shown', '<script>window.open("http://127.0.0.1:' + otherPort + '/save-alert")</script>');
  if (u.pathname === '/b') return send(res, `sees: ${req.headers.cookie ?? 'no login'}`);
  send(res, u.pathname.slice(1));
});
const other = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  hits.push('other' + u.pathname);
  if (u.pathname === '/idp') {
    return send(res, 'idp', '<script>localStorage.setItem("token", "visitor-A")</script>signed in');
  }
  if (u.pathname === '/peek') {
    return send(res, 'peek', '<script>document.title = "token: " + (localStorage.getItem("token") ?? "none")</script>peek');
  }
  if (u.pathname === '/save-alert') {
    return send(res, 'saved', '<script>localStorage.setItem("token", "visitor-A"); alert(1)</script>saved');
  }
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
  shopPort = await listen(shop);
  otherPort = await listen(other);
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
  shop.closeAllConnections(); shop.close();
  other.closeAllConnections(); other.close();
});

const postCapture = (url, signal, body) => fetch(`${fnUrl}/api/capture`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ width: 400, scale: 1, raw: true, ...body }),
  signal,
}).then(async (r) => ({ status: r.status, body: await r.json() }), () => null);
const getCapture = (url) => fetch(`${fnUrl}/api/capture?width=400&scale=1&url=${encodeURIComponent(url)}`)
  .then(async (r) => ({ status: r.status, body: await r.json() }));

test('a stopped capture wipes its tab cookie in the shared Vercel profile', { skip: !findBrowser() && 'no browser', timeout: 90_000 }, async () => {
  const target = `http://127.0.0.1:${shopPort}/home`;
  const ac = new AbortController();
  const stopped = postCapture(target, ac.signal, { url: target, actions: [{ type: 'click', x: 50, y: 50 }] });
  assert.ok(await waitFor(() => hits.includes('/account'), 15_000), `the popup opened: ${err}`);
  await new Promise((r) => setTimeout(r, 700));
  const at = Date.now();
  ac.abort();
  await stopped;
  await new Promise((r) => setTimeout(r, 300));

  const next = await getCapture(`http://127.0.0.1:${shopPort}/b`);
  const elapsed = Date.now() - at;
  assert.equal(next.status, 200);
  assert.equal(next.body.title, 'sees: no login');
  assert.ok(!JSON.stringify(next.body.cookies ?? []).includes('visitor-A'), `visitor A's cookie leaked: ${JSON.stringify(next.body.cookies)}`);
  assert.ok(elapsed < 5000, `the next capture did not wait for the stopped one (${elapsed} ms)`);
});

test('a stopped capture wipes localStorage of a tab on another site in the shared Vercel profile', { skip: !findBrowser() && 'no browser', timeout: 90_000 }, async () => {
  const target = `http://127.0.0.1:${shopPort}/login`;
  const ac = new AbortController();
  const stopped = postCapture(target, ac.signal, { url: target, actions: [{ type: 'click', x: 50, y: 50 }] });
  assert.ok(await waitFor(() => hits.includes('other/idp'), 15_000), `the cross-site tab opened: ${err}`);
  await new Promise((r) => setTimeout(r, 600));
  ac.abort();
  await stopped;
  await new Promise((r) => setTimeout(r, 300));

  const next = await fetch(`${fnUrl}/api/capture?width=400&scale=1&raw=1&url=${encodeURIComponent(`http://127.0.0.1:${otherPort}/peek`)}`)
    .then(async (r) => ({ status: r.status, body: await r.json() }));
  assert.equal(next.status, 200);
  assert.equal(next.body.title, 'token: none');
});

test('a tab opened on the shared Vercel profile that alerts or loops does not hold the capture', { skip: !findBrowser() && 'no browser', timeout: 90_000 }, async () => {
  for (const path of ['/alert-tab', '/busy-tab', '/plain-tab']) {
    const at = Date.now();
    const r = await getCapture(`http://127.0.0.1:${shopPort}${path}`);
    assert.equal(r.status, 200, `${path}: ${r.body.error}`);
    assert.equal(r.body.title, 'shown');
    assert.ok(Date.now() - at < 15_000, `${path} took ${Date.now() - at} ms`);
  }
  const next = await getCapture(`http://127.0.0.1:${shopPort}/b`);
  assert.equal(next.status, 200);
  assert.equal(next.body.title, 'sees: no login');
});

test('a stuck background tab does not leave its storage for the next visitor', { skip: !findBrowser() && 'no browser', timeout: 90_000 }, async () => {
  const a = await getCapture(`http://127.0.0.1:${shopPort}/alert-tab`);
  assert.equal(a.status, 200, a.body.error);
  assert.equal(a.body.title, 'shown');
  const b = await getCapture(`http://127.0.0.1:${otherPort}/peek`);
  assert.equal(b.status, 200);
  assert.equal(b.body.title, 'token: none');
});
