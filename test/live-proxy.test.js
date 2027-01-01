import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, test } from 'node:test';
import { fromProxy, rewriteHtml } from '../lib/proxy.js';
import { handshake, listen, startApp } from './helpers.js';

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
    // Dot segments in a proxied-looking path resolve to the app in a browser: it is the site's own path.
    '<a href="/p/https/x/../../../">': '<a href="/p/https/site.test/">',
    '<a href="/p/https/site.test/other">': '<a href="/p/https/site.test/other">',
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
  if (req.url.startsWith('/to?')) {
    res.writeHead(302, { location: decodeURIComponent(req.url.slice(4)) });
    return res.end();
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
const url = (path) => `http://localhost:${app.live}${path}`;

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

test('a site sees its own address as the one to return to, and every other value as it was sent', async () => {
  const ours = (path) => url(`/p/https/${path}`);
  const seen = async (query, headers = { accept: 'text/html' }) => {
    const r = await fetch(url(`/p/http/127.0.0.1:${port}/authorize?${query}`), { headers });
    return (await r.json()).url.slice('/authorize?'.length);
  };
  const e = encodeURIComponent;
  const back = ours('site.test/a?b=1&c=%20#d');
  assert.equal(await seen(`x=%7e&redirect_uri=${e(back)}&y=a+b`), `x=%7e&redirect_uri=${e('https://site.test/a?b=1&c=%20#d')}&y=a+b`);
  for (const query of [
    `state=${e(back)}`,
    `note=${e(`see ${back}`)}`,
    `redirect_uri=${e(back.replace('localhost', 'elsewhere'))}`,
    `redirect_uri=${ours('site.test/a+b')}`, // a+b means "a b" there
    'redirect_uri=%E0%A4%A',
    // Read as good.test, but leads to evil.test.
    ...['/../', '/%2e%2e/', '\\..\\', '/x/../../', '/.\t./'].map((up) => `redirect_uri=${e(ours(`good.test${up}evil.test/cb`))}`),
  ]) assert.equal(await seen(query), query);
  // A script's own request may be signed.
  assert.equal(await seen(`page=${e(back)}`, { accept: '*/*' }), `page=${e(back)}`);
});

test('a site that sends the visitor back to our address ends up at its page', async () => {
  const r = await fetch(url(`/p/http/127.0.0.1:${port}/to?${encodeURIComponent(url('/p/https/site.test/page?a=1'))}`), { redirect: 'manual' });
  assert.equal(r.headers.get('location'), '/p/https/site.test/page?a=1');
});

test('a redirect to a proxied path with dot segments is sent to the site, not left for the app', async () => {
  for (const to of ['/p/https/x/../../../', '/p/https/x/../../../?url=https://evil.site/']) {
    const r = await fetch(url(`/p/http/127.0.0.1:${port}/to?${encodeURIComponent(to)}`), { redirect: 'manual' });
    assert.equal(r.headers.get('location'), `/p/http/127.0.0.1:${port}/${to.slice('/p/https/x/../../../'.length)}`);
  }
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

test('host names are accepted only when they can be one', () => {
  for (const host of ['example.com', 'example.com.', '日本語.jp', 'a_b.example.com:8080', '127.0.0.1:5050', '[::1]:5050']) {
    assert.ok(fromProxy(`/p/https/${host}/x`), host);
  }
  for (const host of [
    'good.test;.evil.test', 'good.test,.evil.test', 'good.test;', 'good%3B.evil.test', 'good%2C.evil.test',
    'good%20test', 'good%09.evil', 'good%00.evil', 'good.test%2Fevil', 'good%253B.evil',
  ]) {
    assert.equal(fromProxy(`/p/https/${host}/x`), null, host);
  }
});

test('a page request to a host with a semicolon or comma never reaches the network', async () => {
  for (const host of ['good.test;.evil.test', 'good.test,.evil.test', 'good%3B.evil.test', 'good%2C.evil.test', 'good.test%3b.evil.test']) {
    const r = await fetch(url(`/p/http/${host}/api`));
    assert.equal(r.status, 400, host);
  }
});

test('a WebSocket to a host with a semicolon is refused before the network', async () => {
  for (const host of ['good.test;.evil.test', 'good%3B.evil.test']) {
    const res = await handshake(app.port, `/p/http/${host}/socket`);
    assert.equal(res.status, 404, host);
    res.socket?.destroy();
  }
});

test('a redirect to a host with a semicolon cannot be followed to the network', async () => {
  const r = await fetch(url(`/p/http/127.0.0.1:${port}/to?${encodeURIComponent('http://good.test;.evil.test/x')}`), { redirect: 'manual' });
  assert.equal(r.status, 302);
  const location = r.headers.get('location');
  assert.equal(location, '/p/http/good.test;.evil.test/x');
  const followed = await fetch(url(location));
  assert.equal(followed.status, 400);
});
