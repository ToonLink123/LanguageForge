import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { after, before, test } from 'node:test';
import { findBrowser } from '../lib/core.js';
import { listen, startApp } from './helpers.js';

// A browser that hangs while opening the first page of a capture must not keep the
// slot: Stop and the capture time limit end the capture, a late page is closed, and
// the next capture gets a working browser.
const FAULT = String.raw`
import { pathToFileURL } from 'node:url';
import { readFileSync } from 'node:fs';
const dir = process.cwd().replace(/\\/g, '/') + '/node_modules/puppeteer-core/';
const exp = JSON.parse(readFileSync(dir + 'package.json', 'utf8')).exports['.'];
const entry = typeof exp === 'string' ? exp : typeof exp.import === 'string' ? exp.import : (exp.import?.default ?? exp.default);
const { default: puppeteer } = await import(pathToFileURL(dir + entry).href);
const launch = puppeteer.launch.bind(puppeteer);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let launches = 0;
puppeteer.launch = async (o) => {
  const browser = await launch(o);
  const n = ++launches;
  let opens = 0;
  const create = browser.createBrowserContext.bind(browser);
  browser.createBrowserContext = async (...a) => {
    const c = await create(...a);
    const k = ++opens;
    const newPage = c.newPage.bind(c);
    c.newPage = async () => {
      const mode = process.env.HANG_OPEN_MODE;
      const hangs = mode === 'wedged' ? (n === 1 && k > 1)
        : mode === 'late' ? k === 3
        : mode === 'first' ? (n === 1 && k === 1)
        : k === 2;
      if (hangs) {
        console.log('HUNG_OPEN');
        await sleep(mode === 'late' ? 4000 : 60000);
      }
      const page = await newPage();
      if (hangs) console.log('LATE_OPENED');
      const close = page.close.bind(page);
      page.close = async (...x) => { if (hangs) console.log('LATE_CLOSED'); return close(...x); };
      return page;
    };
    return c;
  };
  return browser;
};
`;

let hits = [];
const site = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  hits.push(u.pathname);
  const send = (title) => {
    if (res.destroyed) return;
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<!doctype html><title>${title}</title><p>${title}</p>`);
  };
  if (u.pathname === '/slow') return void setTimeout(() => send('slow'), 6000).unref();
  send(u.pathname.slice(1) || 'home');
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (check, ms = 15_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return true;
    await sleep(50);
  }
  return !!(await check());
};

let sitePort;
let tmpDir;
let preload;

before(async () => {
  sitePort = await listen(site);
  tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lens-hang-open-'));
  const file = path.join(tmpDir, 'hang-open.mjs');
  await writeFile(file, FAULT);
  preload = ['--import', pathToFileURL(file).href];
});

after(async () => {
  site.closeAllConnections();
  site.close();
  await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
});

const options = { skip: !findBrowser() && 'no browser', timeout: 90_000 };
const appEnv = (mode, extra = {}) => ({ ALLOW_PRIVATE: '1', HANG_OPEN_MODE: mode, ...extra });
const captureUrl = (port, p) => `http://localhost:${port}/api/capture?width=400&scale=1&url=${encodeURIComponent(`http://127.0.0.1:${sitePort}${p}`)}`;
const capture = (port, p, ms = 8000) => fetch(captureUrl(port, p), { signal: AbortSignal.timeout(ms) })
  .then(async (r) => ({ status: r.status, body: await r.json() }), () => null);
const hung = (app) => waitFor(() => app.out.includes('HUNG_OPEN'));

test('Stop frees the slot while the first page is opening, and a wedged browser is replaced', options, async () => {
  const app = await startApp(appEnv('wedged', { MAX_CONCURRENT: '1' }), preload);
  try {
    assert.equal((await capture(app.port, '/quick')).status, 200);
    const ac = new AbortController();
    const stopped = fetch(captureUrl(app.port, '/quick'), { signal: ac.signal }).catch(() => null);
    assert.ok(await hung(app), 'the capture hung while opening its first page');
    await sleep(200);
    const at = Date.now();
    ac.abort();
    await stopped;
    const next = await capture(app.port, '/quick');
    assert.ok(next, 'the next capture finished after Stop');
    assert.equal(next.status, 200);
    assert.equal(next.body.title, 'quick');
    const elapsed = Date.now() - at;
    assert.ok(elapsed < 6000, `the slot stayed taken for ${elapsed} ms`);
  } finally {
    app.stop();
  }
});

test('the time limit ends a hung first page open and frees the slot', options, async () => {
  const app = await startApp(appEnv('first', { MAX_CONCURRENT: '1', CAPTURE_BUDGET_MS: '500' }), preload);
  try {
    const at = Date.now();
    const pending = capture(app.port, '/quick', 30_000);
    assert.ok(await hung(app), 'the capture hung while opening its first page');
    const r = await pending;
    assert.ok(r, 'the hung capture ended at its time limit');
    assert.equal(r.status, 504);
    const ended = Date.now() - at;
    assert.ok(ended < 24_000, `the capture took ${ended} ms to give up`);
    const next = await capture(app.port, '/quick');
    assert.ok(next, 'the next capture finished after the time limit');
    assert.equal(next.status, 200);
    assert.equal(next.body.title, 'quick');
  } finally {
    app.stop();
  }
});

test('a first page that opens late is closed without touching another visitor', options, async () => {
  const app = await startApp(appEnv('late', { MAX_CONCURRENT: '2' }), preload);
  try {
    assert.equal((await capture(app.port, '/quick')).status, 200);
    hits = [];
    const other = capture(app.port, '/slow', 20_000);
    await sleep(500);
    const ac = new AbortController();
    const stopped = fetch(captureUrl(app.port, '/quick'), { signal: ac.signal }).catch(() => null);
    assert.ok(await hung(app), 'the capture hung while opening its first page');
    await sleep(200);
    const at = Date.now();
    ac.abort();
    await stopped;
    const next = await capture(app.port, '/quick');
    assert.ok(next, 'another capture ran after Stop');
    assert.equal(next.status, 200);
    assert.equal(next.body.title, 'quick');
    assert.ok(Date.now() - at < 8000, 'the slot was freed while the other visitor kept capturing');
    assert.ok(await waitFor(() => app.out.includes('LATE_CLOSED'), 10_000), 'the late page was closed');
    const b = await other;
    assert.equal(b.status, 200);
    assert.equal(b.body.title, 'slow');
    assert.equal(hits.filter((h) => h === '/quick').length, 1, `a late page reached the site: ${hits}`);
  } finally {
    app.stop();
  }
});
