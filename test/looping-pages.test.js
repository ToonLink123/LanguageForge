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
const loads = {};
const site = http.createServer((req, res) => {
  loads[req.url] = (loads[req.url] ?? 0) + 1;
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end(`<!doctype html><title>shown</title><p>text</p>${PAGES[req.url] ?? ''}`);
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
