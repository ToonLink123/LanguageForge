import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { after, before, test } from 'node:test';
import { findBrowser } from '../lib/core.js';
import { listen, startApp } from './helpers.js';

// A capture owns its page from the moment the browser creates it. Stopping while that
// page is still being set up must not restart a healthy browser (local) and must not
// let the stopped visitor's cookie reach the next visitor (shared Vercel profile).
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..').replace(/\\/g, '/');

const FAULT = String.raw`
import { pathToFileURL } from 'node:url';
import { readFileSync } from 'node:fs';
const dir = (process.env.FN_ROOT ?? process.cwd().replace(/\\/g, '/')) + '/node_modules/puppeteer-core/';
const exp = JSON.parse(readFileSync(dir + 'package.json', 'utf8')).exports['.'];
const entry = typeof exp === 'string' ? exp : typeof exp.import === 'string' ? exp.import : (exp.import?.default ?? exp.default);
const { default: puppeteer } = await import(pathToFileURL(dir + entry).href);
const launch = puppeteer.launch.bind(puppeteer);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let launches = 0, opens = 0, wrappedCookie = false;
puppeteer.launch = async (o) => {
  const browser = await launch(o);
  console.log('LAUNCH ' + ++launches);
  const wrap = (owner) => {
    const newPage = owner.newPage.bind(owner);
    owner.newPage = async (...a) => {
      opens++;
      if (process.env.SLOW_OPEN_MS && opens === 2) await sleep(Number(process.env.SLOW_OPEN_MS));
      const page = await newPage(...a);
      if (process.env.SLOW_COOKIE && !wrappedCookie) {
        wrappedCookie = true;
        const ctx = page.browserContext();
        const setCookie = ctx.setCookie.bind(ctx);
        ctx.setCookie = async (...x) => {
          console.log('COOKIE_WAIT');
          await sleep(Number(process.env.SLOW_COOKIE));
          console.log('COOKIE_SET');
          return setCookie(...x);
        };
      }
      return page;
    };
  };
  wrap(browser);
  const createContext = browser.createBrowserContext.bind(browser);
  browser.createBrowserContext = async (...a) => {
    const c = await createContext(...a);
    wrap(c);
    return c;
  };
  return browser;
};
`;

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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (check, ms = 20_000, step = 50) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return true;
    await sleep(step);
  }
  return !!(await check());
};

let tmpDir;
let preload;

before(async () => {
  tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lens-hang-own-'));
  const file = path.join(tmpDir, 'fault.mjs');
  await writeFile(file, FAULT);
  preload = pathToFileURL(file).href;
});

after(async () => {
  await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
});

test('Stop while a healthy page is still opening keeps the browser', { skip: !findBrowser() && 'no browser', timeout: 60_000 }, async () => {
  const site = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<!doctype html><title>quick</title><p>quick</p>');
  });
  const sitePort = await listen(site);
  const app = await startApp({ ALLOW_PRIVATE: '1', SLOW_OPEN_MS: '400' }, ['--import', preload]);
  try {
    const url = (p) => `http://localhost:${app.port}/api/capture?width=400&scale=1&url=${encodeURIComponent(`http://127.0.0.1:${sitePort}${p}`)}`;
    const warm = await fetch(url('/quick'));
    assert.equal(warm.status, 200);
    assert.equal(app.out.match(/LAUNCH/g)?.length, 1);
    const ac = new AbortController();
    const stopped = fetch(url('/quick'), { signal: ac.signal }).catch(() => null);
    await sleep(50);
    ac.abort();
    await stopped;
    await sleep(600); // the stopped capture's cleanup finishes
    const next = await fetch(url('/quick'));
    assert.equal(next.status, 200);
    await sleep(100);
    assert.equal(app.out.match(/LAUNCH/g)?.length, 1, 'a healthy browser was replaced after a quick Stop');
  } finally {
    app.stop();
    site.closeAllConnections();
    site.close();
  }
});

test('a page still being set up after Stop does not leak its cookie on the shared Vercel profile', { skip: !findBrowser() && 'no browser', timeout: 90_000 }, async () => {
  const hits = [];
  const site = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    hits.push(u.pathname);
    const send = () => {
      if (res.destroyed) return;
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<!doctype html><html lang="en"><title>${req.headers.cookie ?? 'none'}</title><body><script>setTimeout(() => { document.title += ' | ' + (document.cookie || 'none'); }, 50)</script></body></html>`);
    };
    if (u.pathname === '/slow') return void setTimeout(send, 1500).unref();
    send();
  });
  const sitePort = await listen(site);
  const probe = net.createServer();
  const fnPort = await listen(probe);
  await new Promise((r) => probe.close(r));
  const child = spawn(process.execPath, ['--import', preload, '--input-type=module', '-e', RUNNER], {
    cwd: ROOT,
    env: { ...process.env, ALLOW_PRIVATE: '1', VERCEL: '1', STUB_CHROME: findBrowser(), FN_ROOT: ROOT, PORT: String(fnPort), SLOW_COOKIE: '3000' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  try {
    assert.ok(await waitFor(() => out.includes('ready'), 15_000), `the function started: ${err}`);
    const fnUrl = `http://127.0.0.1:${fnPort}/api/capture`;
    const get = (p) => fetch(`${fnUrl}?width=400&scale=1&raw=1&url=${encodeURIComponent(`http://127.0.0.1:${sitePort}${p}`)}`)
      .then(async (r) => ({ status: r.status, body: await r.json() }));
    const post = (p, signal, body) => fetch(fnUrl, {
      method: 'POST', headers: { 'content-type': 'application/json' }, signal,
      body: JSON.stringify({ url: `http://127.0.0.1:${sitePort}${p}`, width: 400, scale: 1, raw: true, ...body }),
    }).then(async (r) => ({ status: r.status, body: await r.json() }), () => null);

    assert.equal((await get('/warm')).status, 200);
    const ac = new AbortController();
    const stopped = post('/a', ac.signal, { cookies: [{ name: 'login', value: 'visitor-A', domain: '127.0.0.1', path: '/' }] });
    assert.ok(await waitFor(() => out.includes('COOKIE_WAIT'), 15_000), `visitor A reached cookie setup: ${err}`);
    await sleep(100);
    ac.abort();
    const next = await get('/slow');
    assert.equal(next.status, 200);
    assert.ok(!next.body.title.includes('visitor-A'), `visitor A's cookie reached the next capture: ${next.body.title}`);
    assert.ok(!JSON.stringify(next.body.cookies ?? []).includes('visitor-A'));
    await stopped;
  } finally {
    try { await fetch(`http://127.0.0.1:${fnPort}/__shutdown`); } catch {}
    await waitFor(() => child.exitCode !== null, 3000);
    try { child.kill(); } catch {}
    site.closeAllConnections();
    site.close();
  }
});
