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
// slot: Stop and the capture time limit end the capture, and the next capture gets a
// working browser, also with the default number of slots and an immediate retry.
const FAULT = String.raw`
import { pathToFileURL } from 'node:url';
import { readFileSync } from 'node:fs';
const dir = process.cwd().replace(/\\/g, '/') + '/node_modules/puppeteer-core/';
const exp = JSON.parse(readFileSync(dir + 'package.json', 'utf8')).exports['.'];
const entry = typeof exp === 'string' ? exp : typeof exp.import === 'string' ? exp.import : (exp.import?.default ?? exp.default);
const { default: puppeteer } = await import(pathToFileURL(dir + entry).href);
const launch = puppeteer.launch.bind(puppeteer);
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
      const hangs = mode === 'wedged' ? (n === 1 && k > 1) : (n === 1 && k === 1);
      if (hangs) {
        console.log('HUNG_OPEN');
        // A hung Chrome rejects the pending open when the browser is closed.
        await new Promise((_, reject) => browser.once('disconnected', () => reject(new Error('Protocol error (Target.createTarget): Target closed'))));
      }
      return newPage();
    };
    return c;
  };
  return browser;
};
`;

const site = http.createServer((req, res) => {
  if (res.destroyed) return;
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end('<!doctype html><title>quick</title><p>quick</p>');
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
const capture = (port, p, ms = 12_000) => fetch(captureUrl(port, p), { signal: AbortSignal.timeout(ms) })
  .then(async (r) => ({ status: r.status, body: await r.json() }), () => null);
const hung = (app) => waitFor(() => app.out.includes('HUNG_OPEN'));

test('Stop during the first page open frees the slot for an immediate retry, replacing a wedged browser', options, async () => {
  const app = await startApp(appEnv('wedged'), preload);
  try {
    assert.equal((await capture(app.port, '/quick')).status, 200);
    const ac = new AbortController();
    const stopped = fetch(captureUrl(app.port, '/quick'), { signal: ac.signal }).catch(() => null);
    assert.ok(await hung(app), 'the capture hung while opening its first page');
    await sleep(200);
    const at = Date.now();
    ac.abort();
    // The retry comes in at once, while the stopped capture is still cleaning up.
    const next = await capture(app.port, '/quick');
    assert.ok(next, 'the next capture finished after Stop');
    assert.equal(next.status, 200);
    assert.equal(next.body.title, 'quick');
    const elapsed = Date.now() - at;
    assert.ok(elapsed < 8000, `the slot stayed taken for ${elapsed} ms`);
    await stopped;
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
