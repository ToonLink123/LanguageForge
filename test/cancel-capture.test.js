import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, test } from 'node:test';
import { findBrowser } from '../lib/core.js';
import { listen, startApp } from './helpers.js';

// /slow holds its answer for a while so a capture of it runs long enough to be stopped.
let slowHits = 0;
let slowAbortedAt = 0;
const site = http.createServer((req, res) => {
  if (req.url === '/slow') {
    slowHits++;
    res.on('close', () => { if (!res.writableEnded) slowAbortedAt = Date.now(); });
    setTimeout(() => {
      if (res.destroyed) return;
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<!doctype html><title>slow</title><p>slow</p>');
    }, 8000).unref();
    return;
  }
  if (req.url === '/medium') {
    setTimeout(() => {
      if (res.destroyed) return;
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<!doctype html><title>medium</title><p>medium</p>');
    }, 1200).unref();
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end('<!doctype html><title>quick</title><p>quick</p>');
});

const waitFor = async (check, ms) => {
  const end = Date.now() + ms;
  while (!check() && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
  return check();
};
const api = (port, appPort, path) =>
  `http://localhost:${appPort}/api/capture?width=400&scale=1&url=${encodeURIComponent(`http://127.0.0.1:${port}${path}`)}`;

let port;
before(async () => { port = await listen(site); });
after(() => {
  site.closeAllConnections();
  site.close();
});

const options = { skip: !findBrowser() && 'no browser', timeout: 60_000 };

test('a stopped capture closes its page and frees its slot right away', options, async () => {
  const app = await startApp({ ALLOW_PRIVATE: '1', MAX_CONCURRENT: '1' });
  try {
    const ac = new AbortController();
    const stopped = fetch(api(port, app.port, '/slow'), { signal: ac.signal }).catch(() => null);
    assert.ok(await waitFor(() => slowHits > 0, 10_000), 'the slow page was opened');
    await new Promise((r) => setTimeout(r, 300)); // the page is being loaded, not done
    const at = Date.now();
    ac.abort();
    // Pressing Stop closes the server's browser page: the site sees the request dropped.
    assert.ok(await waitFor(() => slowAbortedAt > at, 5000), 'the capture was stopped promptly');
    // The only slot is free, so the next capture finishes without waiting for /slow.
    const started = Date.now();
    const r = await fetch(api(port, app.port, '/quick'));
    const body = await r.json();
    assert.equal(r.status, 200);
    assert.equal(body.title, 'quick');
    assert.ok(Date.now() - started < 3000, `next capture took ${Date.now() - started} ms`);
    await stopped;
  } finally {
    app.stop();
  }
});

test('stopping one capture leaves another visitor’s capture running', options, async () => {
  const app = await startApp({ ALLOW_PRIVATE: '1', MAX_CONCURRENT: '2' });
  try {
    const other = fetch(api(port, app.port, '/medium')).then(async (r) => ({ status: r.status, body: await r.json() }));
    const ac = new AbortController();
    const stopped = fetch(api(port, app.port, '/slow'), { signal: ac.signal }).catch(() => null);
    assert.ok(await waitFor(() => slowHits > 1, 10_000), 'both captures were opened');
    await new Promise((r) => setTimeout(r, 300));
    const at = Date.now();
    ac.abort();
    assert.ok(await waitFor(() => slowAbortedAt > at, 5000), 'the stopped capture ended promptly');
    const result = await other;
    assert.equal(result.status, 200);
    assert.equal(result.body.title, 'medium');
    const after = await fetch(api(port, app.port, '/quick'));
    assert.equal(after.status, 200);
    assert.equal((await after.json()).title, 'quick');
    await stopped;
  } finally {
    app.stop();
  }
});
