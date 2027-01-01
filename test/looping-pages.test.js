import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, test } from 'node:test';
import { findBrowser } from '../lib/core.js';
import { listen, startApp } from './helpers.js';

const PAGES = {
  '/alert': '<script>alert(1)</script>',
  '/busy': '<script>while (true) {}</script>',
  '/reload': '<script>location.reload()</script>',
};
const TABS = {
  '/alert-tab': '<script>window.open("/alert")</script>',
  '/busy-tab': '<script>window.open("/busy-late")</script>',
  '/busy-late': '<script>setTimeout(() => { while (true); }, 300)</script>',
  '/plain-tab': '<script>window.open("/normal")</script>',
};
const loads = {};
const site = http.createServer((req, res) => {
  loads[req.url] = (loads[req.url] ?? 0) + 1;
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end(`<!doctype html><title>shown</title><p>text</p>${PAGES[req.url] ?? TABS[req.url] ?? ''}`);
});
let app;
let port;
before(async () => {
  port = await listen(site);
  app = await startApp({ ALLOW_PRIVATE: '1', MAX_CONCURRENT: '3' });
});
after(() => {
  app.stop();
  site.closeAllConnections();
  site.close();
});

test('pages whose scripts never stop are captured all the same', { skip: !findBrowser() && 'no browser', timeout: 90_000 }, async () => {
  const captures = await Promise.all(Object.keys(PAGES).map(async (path) => {
    const url = encodeURIComponent(`http://127.0.0.1:${port}${path}`);
    const r = await fetch(`http://localhost:${app.port}/api/capture?width=400&scale=1&url=${url}`);
    return [path, r.status, (await r.json()).title];
  }));
  assert.deepEqual(captures, Object.keys(PAGES).map((path) => [path, 200, 'shown']));
  assert.ok(loads['/reload'] < 15, `${loads['/reload']} loads`);
});

test('a tab the page opens that alerts, loops or is an ordinary background tab does not hold the capture', { skip: !findBrowser() && 'no browser', timeout: 60_000 }, async () => {
  const app = await startApp({ ALLOW_PRIVATE: '1', MAX_CONCURRENT: '1', CAPTURE_BUDGET_MS: '10000' });
  try {
    for (const path of Object.keys(TABS)) {
      const at = Date.now();
      const url = encodeURIComponent(`http://127.0.0.1:${port}${path}`);
      const r = await fetch(`http://localhost:${app.port}/api/capture?width=400&scale=1&url=${url}`);
      const body = await r.json();
      assert.equal(r.status, 200, `${path}: ${body.error}`);
      assert.equal(body.title, 'shown');
      assert.ok(Date.now() - at < 15_000, `${path} took ${Date.now() - at} ms`);
      const next = await fetch(`http://localhost:${app.port}/api/capture?width=400&scale=1&url=${encodeURIComponent(`http://127.0.0.1:${port}/after`)}`);
      assert.equal(next.status, 200);
    }
  } finally {
    app.stop();
  }
});
