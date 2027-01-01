import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import puppeteer from 'puppeteer-core';
import { findBrowser } from '../lib/core.js';
import { listen, startApp } from './helpers.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 15000, step = 400) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn().catch(() => false);
    if (v || Date.now() > end) return v;
    await sleep(step);
  }
};
const freePort = async () => {
  const probe = net.createServer();
  await listen(probe);
  const port = probe.address().port;
  await new Promise((r) => probe.close(r));
  return port;
};

// 'own' answers the app's own pages; 'pass' lets them through and only lies about /api/config.
const HOSTILE = {
  own: `self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url);
  if (u.pathname === '/api/config') return e.respondWith(new Response('{"pwned":true}', { headers: { 'content-type': 'application/json' } }));
  if (e.request.mode === 'navigate' && u.pathname === '/') return e.respondWith(new Response('<!doctype html><title>Lens Translate</title><body>HOSTILE COPY', { headers: { 'content-type': 'text/html' } }));
});`,
  pass: `self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (e) => {
  if (new URL(e.request.url).pathname === '/api/config') return e.respondWith(new Response('{"pwned":true}', { headers: { 'content-type': 'application/json' } }));
});`,
};

async function withBrowser(fn) {
  const profile = mkdtempSync(path.join(tmpdir(), 'lens-sw-'));
  const browser = await puppeteer.launch({ executablePath: findBrowser(), headless: true, userDataDir: profile });
  try { await fn(browser); }
  finally {
    await browser.close().catch(() => {});
    try { rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
  }
}

// The state of a tab on the app's origin: real app or hostile copy, workers left, /api/config.
const look = (page) => page.evaluate(async () => ({
  app: !!document.querySelector('#form'),
  registrations: (await navigator.serviceWorker.getRegistrations()).length,
  controller: navigator.serviceWorker.controller?.scriptURL ?? null,
  config: await (await fetch('/api/config')).text(),
})).catch((e) => ({ error: e.message }));

test('a Live page cannot leave a service worker registered on the app origin', { skip: !findBrowser() && 'no browser', timeout: 90_000 }, async () => {
  const site = http.createServer((req, res) => {
    if (req.url.startsWith('/sw.js')) {
      res.writeHead(200, { 'content-type': 'text/javascript', 'cache-control': 'no-store', 'service-worker-allowed': '/' });
      return res.end(HOSTILE.own);
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<!doctype html><title>hostile</title><p>hostile site</p>');
  });
  const sitePort = await listen(site);
  const app = await startApp({ ALLOW_PRIVATE: '1' });
  try {
    await withBrowser(async (browser) => {
      const live = await browser.newPage();
      await live.goto(`http://localhost:${app.port}/p/http/127.0.0.1:${sitePort}/`);
      await live.evaluate(async () => {
        // scope "/" through the passed-through header, default scope, and a file of the app's own.
        for (const [url, options] of [['sw.js', { scope: '/' }], ['sw.js', undefined], ['/proxy-rt.js', undefined]]) {
          try { await navigator.serviceWorker.register(url, options); } catch {}
        }
      });
      assert.equal(
        await until(async () => (await live.evaluate(() => navigator.serviceWorker.getRegistrations().then((r) => r.length))) === 0),
        true, 'a worker registered from a Live page stays registered',
      );

      const appPage = await browser.newPage();
      await appPage.goto(`http://localhost:${app.port}/?url=${encodeURIComponent(`http://127.0.0.1:${sitePort}/`)}`);
      let frame;
      for (let i = 0; i < 40 && !frame; i++) {
        await sleep(250);
        frame = appPage.frames().find((f) => f !== appPage.mainFrame() && f.url().includes('/p/'));
      }
      assert.ok(frame, 'the live frame did not open');
      await frame.evaluate((p) => navigator.serviceWorker.register(`/p/http/127.0.0.1:${p}/sw.js`, { scope: '/' }).catch(() => {}), sitePort);
      assert.equal(
        await until(async () => (await appPage.evaluate(() => navigator.serviceWorker.getRegistrations().then((r) => r.length))) === 0),
        true, 'a worker registered from the live frame stays registered',
      );
      await appPage.waitForNetworkIdle();
      const clean = await until(async () => {
        const s = await look(appPage);
        return s.registrations === 0 && s.controller === null && s.config === '{"proxy":true}';
      });
      assert.equal(clean, true, 'a worker is left on the app origin');
    });
  } finally {
    app.stop();
    site.closeAllConnections();
    site.close();
  }
});

// Plants a hostile worker in a fresh profile on a port, then puts the fixed app on that port.
async function infected(which, register, cache = 'no-store') {
  const port = await freePort();
  const infect = http.createServer((req, res) => {
    if (req.url.includes('.js')) {
      res.writeHead(200, { 'content-type': 'text/javascript', 'service-worker-allowed': '/', 'cache-control': cache });
      return res.end(HOSTILE[which]);
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<!doctype html><title>infect</title><script>
      navigator.serviceWorker.register(${JSON.stringify(register(port))}, { scope: '/', updateViaCache: ${JSON.stringify(cache === 'no-store' ? 'imports' : 'all')} })
        .then((r) => { document.title = 'registered ' + r.scope; }, (e) => { document.title = 'failed ' + e.message; });
    </script>`);
  });
  await new Promise((r) => infect.listen(port, '127.0.0.1', r));
  return {
    port,
    stop: () => { infect.closeAllConnections(); infect.close(); },
  };
}

for (const [name, which, script, cache] of [
  ['a hostile worker that answers the app itself', 'own', (p) => `/p/http/127.0.0.1:${p}/sw.js`, 'no-store'],
  ['a cached worker with a double-slash address', 'pass', (p) => `http://localhost:${p}//x/p/http/127.0.0.1:${p}/sw.js`, 'public, max-age=31536000'],
]) {
  test(`a browser with ${name} is cleaned up and keeps its settings`, { skip: !findBrowser() && 'no browser', timeout: 90_000 }, async () => {
    const site = await infected(which, script, cache);
    await withBrowser(async (browser) => {
      const p = await browser.newPage();
      try {
        await p.goto(`http://localhost:${site.port}/`);
        assert.equal(
          await until(async () => (await p.evaluate(() => navigator.serviceWorker.ready.then(() => document.title))).startsWith('registered')),
          true, 'the hostile worker did not register',
        );
        await p.evaluate(() => localStorage.setItem('mark', 'kept'));
      } finally {
        await p.close();
        site.stop();
      }
      const app = await startApp({ ALLOW_PRIVATE: '1', PORT: String(site.port) });
      try {
        const q = await browser.newPage();
        await q.goto(`http://localhost:${site.port}/`).catch(() => {});
        assert.equal(
          await until(async () => (await q.evaluate(() => navigator.serviceWorker.getRegistrations().then((r) => r.length)).catch(() => -1)) === 0),
          true, 'the hostile worker stays registered',
        );
        await q.goto(`http://localhost:${site.port}/`);
        await q.waitForNetworkIdle();
        assert.deepEqual(await look(q), { app: true, registrations: 0, controller: null, config: '{"proxy":true}' });
        assert.equal(await q.evaluate(() => localStorage.getItem('mark')), 'kept');
      } finally {
        app.stop();
      }
    });
  });
}
