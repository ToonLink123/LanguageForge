import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, test } from 'node:test';
import { rewriteHtml } from '../lib/proxy.js';
import { listen, startApp } from './helpers.js';

const PAGE = 'https://site.test/a/b';
const part = (html) => rewriteHtml(html, PAGE, false);

test('inline scripts, comments and nested markup are left alone', () => {
  for (const html of [
    String.raw`<script>var s = "<a href=\"/x\">y</a>";</script>`,
    String.raw`<script type="application/json">{"html":"<img src=\"/i.png\">"}</script>`,
    '<!-- <a href="/x"> -->',
    `<div data-tip="<a href='/x'>t</a>">`,
  ]) assert.equal(part(html), html);
});

test('addresses are rewritten whatever the markup around them', () => {
  const cases = {
    '<img alt="a > b" src="/i.png">': '<img alt="a > b" src="/p/https/site.test/i.png">',
    '<a href="/p/some-post">': '<a href="/p/https/site.test/p/some-post">',
    '<i style="font:&quot;F&quot;;background:url(&quot;/i.png&quot;)">': '<i style="font:&quot;F&quot;;background:url(&quot;/p/https/site.test/i.png&quot;)">',
    '<img srcset="/w_1,h_2/a.jpg 1x, /w_3,h_4/a.jpg 2x">': '<img srcset="/p/https/site.test/w_1,h_2/a.jpg 1x, /p/https/site.test/w_3,h_4/a.jpg 2x">',
    [`<meta http-equiv="refresh" content="0; url='/next'">`]: '<meta http-equiv="refresh" content="0; url=/p/https/site.test/next">',
  };
  for (const [html, want] of Object.entries(cases)) assert.equal(part(html), want);
});

const site = http.createServer(async (req, res) => {
  const body = [];
  for await (const c of req) body.push(c);
  if (req.url === '/json') {
    res.writeHead(200, { 'content-type': 'text/html' });
    return res.end('{"html":"<a href=\\"/x\\">"}');
  }
  res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': '__Host-s=1; Path=/; Secure' });
  res.end(JSON.stringify({ url: req.url, headers: req.headers, body: Buffer.concat(body).toString() }));
});
let port;
let app;
before(async () => {
  port = await listen(site);
  app = await startApp({ ALLOW_PRIVATE: '1' });
});
after(() => {
  app.stop();
  site.closeAllConnections();
  site.close();
});
const url = (path) => `http://localhost:${app.port}${path}`;

test('a live page\'s requests arrive as the site expects them', async () => {
  const r = await fetch(url(`/p/http/127.0.0.1:${port}/api`), {
    method: 'POST',
    body: 'a=1',
    headers: { authorization: 'Bearer t', 'x-csrf-token': 'c', cookie: 'a=1; lens_live_b=2; lens_live___Host-s=1; lens-Host-old=3', 'cf-connecting-ip': '192.0.2.1', origin: url(''), referer: url('/p/https/www.site.test/page') },
  });
  const { headers, body } = await r.json();
  assert.equal(body, 'a=1');
  assert.equal(headers['content-length'], '3');
  assert.equal(headers.authorization, 'Bearer t');
  assert.equal(headers['x-csrf-token'], 'c');
  assert.equal(headers.cookie, 'b=2; __Host-s=1');
  assert.equal(headers.origin, 'https://www.site.test');
  assert.equal(headers.referer, 'https://www.site.test/page');
  assert.equal(headers['cf-connecting-ip'], undefined);
  assert.deepEqual(r.headers.getSetCookie(), [`lens_live___Host-s=1; Secure; Path=/p/http/127.0.0.1:${port}/`]);
});

test('JSON sent as text/html stays as it is', async () => {
  const r = await fetch(url(`/p/http/127.0.0.1:${port}/json`));
  assert.deepEqual(await r.json(), { html: '<a href="/x">' });
});

test('root-relative requests of a live page go to its site, even where the app has a page of its own', async () => {
  const referer = url('/p/https/site.test/page');
  const to = async (path, headers = { referer }) => (await fetch(url(path), { redirect: 'manual', headers })).headers.get('location');
  assert.equal(await to('/'), '/p/https/site.test/');
  assert.equal(await to('/api/config?x=1'), '/p/https/site.test/api/config?x=1');
  assert.equal(await to('/p/some-post'), '/p/https/site.test/p/some-post');
  assert.equal(await to('/proxy-rt.js'), null);
  assert.equal(await to('/', {}), null);
});
