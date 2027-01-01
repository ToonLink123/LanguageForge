// Before Live had its own origin, a hostile page could leave a service worker that answers for the
// app. The app's own scripts never run under one, so the server has to get rid of it.
import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { findBrowser } from '../lib/core.js';
import { listen, startApp } from './helpers.js';
import { openBrowser, until } from './live-browser.js';

test('a service worker left on the app\'s address by an old version is removed', { skip: !findBrowser() && 'no browser', timeout: 60_000 }, async () => {
  const old = http.createServer((req, res) => {
    const js = req.url.endsWith('sw.js');
    res.writeHead(200, { 'content-type': js ? 'text/javascript' : 'text/html', 'service-worker-allowed': '/' });
    res.end(js ? `addEventListener('install', () => skipWaiting()); addEventListener('activate', (e) => e.waitUntil(clients.claim()));
      addEventListener('fetch', (e) => { if (e.request.mode === 'navigate') e.respondWith(new Response('<title>taken over</title>', { headers: { 'content-type': 'text/html' } })); });` : '<title>old</title>');
  });
  const port = await listen(old);
  const { browser, close } = await openBrowser();
  let app;
  try {
    const page = await browser.newPage();
    await page.goto(`http://localhost:${port}/p/http/evil.test/`);
    await page.evaluate(async () => { await navigator.serviceWorker.register('/p/http/evil.test/sw.js', { scope: '/' }); await navigator.serviceWorker.ready; });
    await until(async () => { await page.goto(`http://localhost:${port}/`); return (await page.title()) === 'taken over'; }, 'the worker in control');
    old.closeAllConnections();
    await new Promise((r) => old.close(r));
    app = await startApp({ PORT: String(port) });
    await page.goto(`http://localhost:${port}/`);
    // The browser asks for the worker's script about a second after a visit; the server answers with
    // one that removes the worker. That does not navigate the open tab, so one reload is needed.
    await until(async () => (await page.evaluate(() => navigator.serviceWorker.getRegistrations().then((r) => r.length)).catch(() => -1)) === 0, 'the worker gone', 20_000);
    await page.reload();
    await until(async () => (await page.title().catch(() => '')) === 'Lens Translate', 'the app back', 20_000);
  } finally { await close(); app?.stop(); old.close(); }
});
