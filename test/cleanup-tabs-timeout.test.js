import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import { findBrowser } from '../lib/core.js';
import { listen } from './helpers.js';

// Shared Vercel profile: when closing leftover tabs takes longer than the 5 s
// cleanup limit, the browser must be replaced before the slot is reused, so a
// leftover tab cannot keep writing the first visitor's login into later captures.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..').replace(/\\/g, '/');

const RUNNER = `
import { registerHooks } from 'node:module';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
registerHooks({ resolve(spec, ctx, next) {
  if (spec === '@sparticuz/chromium') {
    return { url: 'data:text/javascript,' + encodeURIComponent('export default { args: [], executablePath: async () => ' + JSON.stringify(process.env.STUB_CHROME) + ' }'), shortCircuit: true };
  }
  return next(spec, ctx);
} });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const dir = process.env.FN_ROOT + '/node_modules/puppeteer-core/';
const exp = JSON.parse(readFileSync(dir + 'package.json', 'utf8')).exports['.'];
const entry = typeof exp === 'string' ? exp : typeof exp.import === 'string' ? exp.import : exp.import?.default ?? exp.default;
const { default: puppeteer } = await import(pathToFileURL(dir + entry).href);
let launched;
const launch = puppeteer.launch.bind(puppeteer);
puppeteer.launch = async (o) => {
  const b = await launch(o);
  launched = b;
  const bt = b.target.bind(b);
  b.target = () => {
    const t = bt();
    const cs = t.createCDPSession.bind(t);
    t.createCDPSession = async () => {
      const s = await cs();
      const send = s.send.bind(s);
      s.send = async (m, params) => {
        if (m === 'Target.closeTarget' && process.env.CLOSE_MS) await sleep(Number(process.env.CLOSE_MS));
        return send(m, params);
      };
      return s;
    };
    return t;
  };
  return b;
};
const { default: handler } = await import(pathToFileURL(process.env.FN_ROOT + '/api/capture.js').href);
const { closeBrowser } = await import(pathToFileURL(process.env.FN_ROOT + '/lib/core.js').href);
const server = http.createServer(async (req, res) => {
  if (req.url.startsWith('/__tabs')) {
    const u = new URL(req.url, 'http://x');
    const urls = u.searchParams.getAll('url');
    for (let i = 0; i < 200 && !launched; i++) await sleep(50);
    const cdp = await launched.target().createCDPSession();
    for (const url of urls) await cdp.send('Target.createTarget', { url });
    await cdp.detach();
    res.writeHead(200).end('ok');
    return;
  }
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

let sitePort;
let otherPort;
const hitsA = [];
const hitsB = [];
const html = (title, body = '') => `<!doctype html><title>${title}</title>${body}`;
const send = (res, title, body = '') => {
  if (res.destroyed) return;
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end(html(title, body));
};
const siteA = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  hitsA.push(u.pathname);
  if (u.pathname === '/slow') return void setTimeout(() => send(res, 'slow'), 30_000).unref();
  send(res, u.pathname.slice(1));
});
const siteB = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  hitsB.push(u.pathname);
  if (u.pathname === '/keep') {
    return send(res, 'keep', '<script>const w = () => { document.cookie = "login=visitor-A; path=/; max-age=3600"; localStorage.setItem("token", "visitor-A") }; w(); setInterval(w, 100)</script>keep');
  }
  if (u.pathname === '/save') {
    return send(res, 'save', '<script>localStorage.setItem("token", "visitor-A")</script>save');
  }
  if (u.pathname === '/peek') {
    return send(res, 'peek', '<script>document.title = "cookie: " + (document.cookie || "none") + " | token: " + (localStorage.getItem("token") ?? "none")</script>peek');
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
  sitePort = await listen(siteA);
  otherPort = await listen(siteB);
  const probe = net.createServer();
  fnPort = await listen(probe);
  await new Promise((r) => probe.close(r));
  fnUrl = `http://127.0.0.1:${fnPort}`;
  fnChild = spawn(process.execPath, ['--input-type=module', '-e', RUNNER], {
    cwd: ROOT,
    env: { ...process.env, ALLOW_PRIVATE: '1', VERCEL: '1', STUB_CHROME: findBrowser(), FN_ROOT: ROOT, PORT: String(fnPort), CLOSE_MS: '2500' },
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
  siteA.closeAllConnections(); siteA.close();
  siteB.closeAllConnections(); siteB.close();
});

const getCap = (url) => fetch(`${fnUrl}/api/capture?width=400&scale=1&url=${encodeURIComponent(url)}`)
  .then(async (r) => ({ status: r.status, body: await r.json() }));

test('leftover tabs that keep writing are gone after slow cleanup, over two later captures', { skip: !findBrowser() && 'no browser', timeout: 120_000 }, async () => {
  assert.equal((await getCap(`http://127.0.0.1:${sitePort}/warm`)).status, 200);
  const ac = new AbortController();
  const stopped = fetch(`${fnUrl}/api/capture?width=400&scale=1&url=${encodeURIComponent(`http://127.0.0.1:${sitePort}/slow`)}`, { signal: ac.signal }).catch(() => null);
  assert.ok(await waitFor(() => hitsA.includes('/slow'), 15_000), `the capture started: ${err}`);
  const tabs = `http://127.0.0.1:${otherPort}/keep`;
  const created = await fetch(`${fnUrl}/__tabs?url=${encodeURIComponent(tabs)}&url=${encodeURIComponent(tabs)}&url=${encodeURIComponent(tabs)}`);
  assert.equal(created.status, 200);
  assert.ok(await waitFor(() => hitsB.filter((p) => p === '/keep').length >= 3, 15_000), `the tabs loaded: ${err}`);
  await new Promise((r) => setTimeout(r, 300));
  ac.abort();
  await stopped;

  const peek = `http://127.0.0.1:${otherPort}/peek`;
  const first = await getCap(peek);
  assert.equal(first.status, 200);
  assert.ok(!first.body.title.includes('visitor-A'), `first later capture read A's login: ${first.body.title}`);
  await new Promise((r) => setTimeout(r, 800));
  const second = await getCap(peek);
  assert.equal(second.status, 200);
  assert.ok(!second.body.title.includes('visitor-A'), `second later capture read A's login: ${second.body.title}`);
});

test('tabs on several sites are remembered before slow closes leave some unfetched', { skip: !findBrowser() && 'no browser', timeout: 120_000 }, async () => {
  assert.equal((await getCap(`http://127.0.0.1:${sitePort}/warm`)).status, 200);
  const ac = new AbortController();
  const stopped = fetch(`${fnUrl}/api/capture?width=400&scale=1&url=${encodeURIComponent(`http://127.0.0.1:${sitePort}/slow`)}`, { signal: ac.signal }).catch(() => null);
  assert.ok(await waitFor(() => hitsA.filter((p) => p === '/slow').length >= 2, 15_000), `the capture started: ${err}`);
  const saved = [0, 1, 2, 3, 4].map((i) => `http://t${i}.localhost:${otherPort}/save`);
  const query = saved.map((u) => `url=${encodeURIComponent(u)}`).join('&');
  assert.equal((await fetch(`${fnUrl}/__tabs?${query}`)).status, 200);
  assert.ok(await waitFor(() => hitsB.filter((p) => p === '/save').length >= 5, 15_000), `the tabs loaded: ${err}`);
  await new Promise((r) => setTimeout(r, 300));
  ac.abort();
  await stopped;

  for (const i of [0, 1, 2, 3, 4]) {
    const peek = await getCap(`http://t${i}.localhost:${otherPort}/peek`);
    assert.equal(peek.status, 200);
    assert.equal(peek.body.title.replace('cookie: none | ', ''), 'token: none', `site t${i} still had A's token`);
  }
});
