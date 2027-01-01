import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, test } from 'node:test';
import { findBrowser } from '../lib/core.js';
import { listen, startApp } from './helpers.js';

// A consent or age-check bar fixed to the bottom of the window, over a page of links.
const consent = (accept) => `<!doctype html><title>start</title>
<style>body { margin: 0 } a { display: block; height: 3000px } #bar { position: fixed; left: 0; right: 0; bottom: 0; height: 200px } button { width: 100%; height: 100% }</style>
<a href="/article">article</a>
<div id="bar"><button>Continue</button></div>
<script>
  const seen = document.cookie.includes('ok=1');
  if (seen) { document.getElementById('bar').remove(); document.title = 'remembered'; }
  ${accept}
</script>`;
const onClick = (code) => `document.querySelector('button').onclick = () => { ${code} };`;
const PAGES = {
  '/in-page': consent(onClick("document.cookie = 'ok=1'; document.getElementById('bar').remove(); document.title = 'accepted'")),
  '/reload': consent(onClick("document.cookie = 'ok=1'; setTimeout(() => { location.href = '/reload'; }, 1500)")),
  // Drawn at once, but its scripts need a while before the button does anything.
  '/slow-start': consent(`let n = 0;
    const work = () => { const t = Date.now(); while (Date.now() - t < 300); if (++n < 12) setTimeout(work); else ${onClick("document.title = 'accepted'")} };
    setTimeout(work);`),
  '/smooth': `<!doctype html><title>start</title><style>html { scroll-behavior: smooth } body { margin: 0 }</style>
    <div style="height:3000px"></div><button style="display:block;width:100%;height:300px" onclick="document.title = 'clicked'">x</button><div style="height:3000px"></div>`,
  '/article': '<!doctype html><title>article</title>',
};
const site = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end(PAGES[req.url] ?? '');
});
let app;
let port;
before(async () => {
  port = await listen(site);
  app = await startApp({ ALLOW_PRIVATE: '1', MAX_CONCURRENT: '4' });
});
after(() => {
  app.stop();
  site.closeAllConnections();
  site.close();
});

async function capture(path, actions, cookies = []) {
  const r = await fetch(`http://localhost:${app.port}/api/capture`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: `http://127.0.0.1:${port}${path}`, width: 600, scale: 1, raw: true, actions, cookies }),
  });
  return r.json();
}
const options = { skip: !findBrowser() && 'no browser', timeout: 90_000, concurrency: true };
const BAR = { type: 'click', x: 300, y: 800 }; // the window is 900 px high

test('Interact', options, async (t) => {
  await Promise.all([
    ...['/in-page', '/reload'].map((path) => t.test(`${path}: the button is clicked, not the link behind it, and only until it is gone`, async () => {
      const first = await capture(path, [BAR]);
      assert.equal(first.title, path === '/reload' ? 'remembered' : 'accepted');
      assert.ok(first.cookies.some((c) => c.name === 'ok'));
      const again = await capture(path, [{ ...BAR, on: first.hits[0] }], first.cookies);
      assert.equal(again.title, 'remembered');
      const next = await capture(path, [{ ...BAR, on: first.hits[0] }, { type: 'click', x: 300, y: 100 }], first.cookies);
      assert.equal(next.title, 'article');
    })),
    t.test('a page is clicked once its scripts have started', async () => {
      assert.equal((await capture('/slow-start', [BAR])).title, 'accepted');
    }),
    t.test('a click further down works on a page with smooth scrolling', async () => {
      assert.equal((await capture('/smooth', [{ type: 'click', x: 300, y: 3150 }])).title, 'clicked');
    }),
  ]);
});
