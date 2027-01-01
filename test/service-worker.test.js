import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { findBrowser } from '../lib/core.js';
import { listen, startApp } from './helpers.js';

// A hostile site that asks for a worker covering the whole app origin.
const WORKER = `self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));`;
const site = http.createServer((req, res) => {
  if (req.url.startsWith('/sw.js')) {
    res.writeHead(200, { 'content-type': 'text/javascript', 'cache-control': 'no-store', 'service-worker-allowed': '/' });
    return res.end(WORKER);
  }
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end('<!doctype html><title>hostile</title><p>hostile site</p>');
});
let sitePort;
let app;
let browser;
let profile;
before(async () => {
  sitePort = await listen(site);
  app = await startApp({ ALLOW_PRIVATE: '1' });
});
after(async () => {
  await browser?.close();
  if (profile) rmSync(profile, { recursive: true, force: true });
  app?.stop();
  site.closeAllConnections();
  site.close();
});

test('a Live page cannot register a service worker on the app origin', { skip: !findBrowser() && 'no browser', timeout: 90_000 }, async () => {
  profile = mkdtempSync(path.join(tmpdir(), 'lens-sw-'));
  const { default: puppeteer } = await import('puppeteer-core');
  browser = await puppeteer.launch({ executablePath: findBrowser(), headless: true, userDataDir: profile });
  const live = await browser.newPage();
  await live.goto(`http://localhost:${app.port}/p/http/127.0.0.1:${sitePort}/`);
  const attempts = await live.evaluate(async () => {
    const register = async (url, options) => {
      try { return { ok: true, scope: (await navigator.serviceWorker.register(url, options)).scope }; }
      catch (e) { return { ok: false, error: e.message }; }
    };
    return {
      site: await register('sw.js', { scope: '/' }),
      ownFile: await register('/proxy-rt.js'),
      registered: (await navigator.serviceWorker.getRegistrations()).map((r) => r.scope),
    };
  });
  assert.equal(attempts.site.ok, false, `the site's worker registered with scope ${attempts.site.scope}`);
  assert.equal(attempts.ownFile.ok, false, 'an app file registered as a worker');
  assert.deepEqual(attempts.registered, []);

  const appPage = await browser.newPage();
  await appPage.goto(`http://localhost:${app.port}/?url=${encodeURIComponent(`http://127.0.0.1:${sitePort}/`)}`);
  let frame;
  for (let i = 0; i < 40 && !frame; i++) {
    await new Promise((r) => setTimeout(r, 250));
    frame = appPage.frames().find((f) => f !== appPage.mainFrame() && f.url().includes('/p/'));
  }
  assert.ok(frame, 'the live frame did not open');
  const inFrame = await frame.evaluate(async () => {
    try { await navigator.serviceWorker.register('sw.js', { scope: '/' }); return true; } catch { return false; }
  });
  assert.equal(inFrame, false, 'the page in the live frame registered a worker');
  await appPage.waitForNetworkIdle();
  const controlled = await appPage.evaluate(() => navigator.serviceWorker.controller?.scriptURL ?? null);
  assert.equal(controlled, null, 'a worker controls the app');
});
