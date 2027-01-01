import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, test } from 'node:test';
import puppeteer from 'puppeteer-core';
import { findBrowser } from '../lib/core.js';
import { handshake, listen, startApp } from './helpers.js';

// Cookies set through Live are stored under a Live prefix, so cookies another program on the same
// host (any other dev server on localhost) never reach a site, in requests or in page scripts.
let port;
let wsCookie = null;
const site = http.createServer((req, res) => {
  const u = new URL(req.url, `http://127.0.0.1:${port}`);
  if (u.pathname === '/api') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ cookie: req.headers.cookie ?? null }));
  }
  if (u.pathname === '/set-cookies') {
    res.writeHead(200, {
      'content-type': 'text/html',
      'set-cookie': [
        '__Host-h=1; Path=/; Secure; HttpOnly',
        '__HOST-H=2; Domain=.site.test; Path=/ignored; Partitioned',
        '__Secure-s=3; Path=/; Secure',
        'plain=4; Path=/',
      ],
    });
    return res.end('<!doctype html><html><body><h1>set</h1></body></html>');
  }
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end('<!doctype html><html><body><h1>page</h1></body></html>');
});
site.on('upgrade', (req, socket) => {
  wsCookie = req.headers.cookie ?? null;
  socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSet-Cookie: ws=1; Path=/\r\n\r\n');
  socket.end();
});

let app;
let browser;
before(async () => {
  port = await listen(site);
  app = await startApp({ ALLOW_PRIVATE: '1' });
  if (findBrowser()) browser = await puppeteer.launch({ executablePath: findBrowser(), headless: true, args: process.platform === 'linux' ? ['--no-sandbox'] : [] });
});
after(async () => {
  await browser?.close();
  app?.stop();
  site.closeAllConnections();
  site.close();
});
const url = (path) => `http://localhost:${app.port}${path}`;
const live = (path) => url(`/p/http/127.0.0.1:${port}${path}`);
const browserTest = { skip: !findBrowser() && 'no browser', timeout: 60_000 };

test('a page request carries only Live\'s cookies, under the site\'s own names', async () => {
  const r = await fetch(url(`/p/http/127.0.0.1:${port}/api`), {
    headers: { cookie: 'dev=1; lens_live_b=2; lens_live___Host-s=1; lens_live___HOST-t=3; lens_live___Secure-u=4; lens-Host-old=5' },
  });
  assert.equal((await r.json()).cookie, 'b=2; __Host-s=1; __HOST-t=3; __Secure-u=4');
});

test('cookies of other programs and from the old naming are not sent to a site', async () => {
  const r = await fetch(url(`/p/http/127.0.0.1:${port}/api`), {
    headers: { cookie: 'dev=1; sid=2; lens-Host-old=5' },
  });
  assert.equal((await r.json()).cookie, null);
});

test('a site\'s Set-Cookie is stored under the Live prefix', async () => {
  const r = await fetch(url(`/p/http/127.0.0.1:${port}/set-cookies`));
  await r.text();
  const scope = `Path=/p/http/127.0.0.1:${port}/`;
  assert.deepEqual(r.headers.getSetCookie(), [
    `lens_live___Host-h=1; Secure; HttpOnly; ${scope}`,
    `lens_live___HOST-H=2; ${scope}`,
    `lens_live___Secure-s=3; Secure; ${scope}`,
    `lens_live_plain=4; ${scope}`,
  ]);
});

test('a WebSocket carries only Live\'s cookies, under the site\'s own names', async () => {
  const path = `/p/http/127.0.0.1:${port}/chat?__lens_origin=${encodeURIComponent('https://site.test')}`;
  const { status, headers, socket } = await handshake(app.port, path, { cookie: 'dev=1; lens_live_sid=9; lens_live___Host-xs=2; lens-Host-old=8' });
  assert.equal(status, 101);
  assert.equal(wsCookie, 'sid=9; __Host-xs=2');
  assert.deepEqual(headers['set-cookie'], [`lens_live_ws=1; Path=/p/http/127.0.0.1:${port}/`]);
  socket.destroy();
});

/** A page in a fresh browser context with another program's cookies already on localhost. */
async function openLive(context, path) {
  const page = await context.newPage();
  const cdp = await page.createCDPSession();
  await cdp.send('Network.setCookie', { name: 'dev', value: '1', domain: 'localhost', path: '/' });
  await cdp.send('Network.setCookie', { name: 'lens-Host-old', value: '5', domain: 'localhost', path: `/p/http/127.0.0.1:${port}/` });
  await page.goto(live(path));
  await page.waitForSelector('h1');
  return page;
}

test('scripts on a live page see only the site\'s own cookies, without the Live prefix', browserTest, async () => {
  const context = await browser.createBrowserContext();
  try {
    const page = await openLive(context, '/page');
    const r = await page.evaluate(async () => {
      const before = document.cookie;
      document.cookie = '__Host-dc=1; Path=/; Secure';
      document.cookie = '__HOST-up=2; Path=/';
      document.cookie = '__Secure-sec=3; Path=/; Secure';
      document.cookie = 'plain=4; Path=/';
      const after = document.cookie;
      const seen = await (await fetch('/api')).json();
      return { before, after, seen };
    });
    assert.equal(r.before, '');
    assert.ok(!r.after.includes('lens_live_') && !r.after.includes('lens-Host-old'), r.after);
    assert.ok(!r.after.includes('dev=1'), r.after);
    for (const c of ['__Host-dc=1', '__HOST-up=2', '__Secure-sec=3', 'plain=4']) assert.ok(r.after.split('; ').includes(c), `${c} in ${r.after}`);
    const sent = r.seen.cookie.split('; ');
    assert.deepEqual(sent, ['__Host-dc=1', '__HOST-up=2', '__Secure-sec=3', 'plain=4']);
  } finally {
    await context.close();
  }
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('the Cookie Store API hides the Live prefix and other programs\' cookies', browserTest, async () => {
  const context = await browser.createBrowserContext();
  try {
    const page = await openLive(context, '/page');
    await page.evaluate(() => {
      document.cookie = '__Host-dc=1; Path=/; Secure';
      document.cookie = 'plain=4; Path=/';
      window.changes = [];
      window.onchanges = [];
      window.removedCalls = [];
      window.change = (e) => {
        e.preventDefault();
        window.changes.push({
          names: [...e.changed.map((c) => c.name), ...e.deleted.map((c) => c.name)],
          type: e.type,
          targetOk: e.target === cookieStore,
          trusted: e.isTrusted,
          stamp: typeof e.timeStamp,
          bubbles: typeof e.bubbles,
        });
      };
      cookieStore.addEventListener('change', window.change);
      cookieStore.onchange = (e) => window.onchanges.push(e.changed.map((c) => c.name));
      window.removed = () => window.removedCalls.push(1);
      cookieStore.addEventListener('change', window.removed);
      cookieStore.removeEventListener('change', window.removed);
    });
    await sleep(400); // Chrome has to be watching before the first change
    const cdp = await page.createCDPSession();
    await cdp.send('Network.setCookie', { name: 'dev2', value: '1', domain: 'localhost', path: '/' });
    await sleep(300);
    assert.deepEqual(await page.evaluate(() => window.changes), []);

    const events = await page.evaluate(async () => {
      document.cookie = 'evt=7';
      await new Promise((r) => setTimeout(r, 100));
      const onchanges = window.onchanges.slice();
      document.cookie = 'evt=; Max-Age=0';
      await new Promise((r) => setTimeout(r, 100));
      return { changes: window.changes.slice(), onchanges, removed: window.removedCalls.length };
    });
    assert.deepEqual(events.changes.map((c) => c.names), [['evt'], ['evt']]);
    for (const c of events.changes) {
      assert.equal(c.type, 'change');
      assert.equal(c.targetOk, true);
      assert.equal(c.trusted, true);
      assert.equal(c.stamp, 'number');
      assert.equal(c.bubbles, 'boolean');
    }
    assert.deepEqual(events.onchanges, [['evt']]);
    assert.equal(events.removed, 0);

    const r = await page.evaluate(async () => {
      const names = (await cookieStore.getAll()).map((c) => c.name).sort();
      const host = (await cookieStore.get('__Host-dc'))?.value;
      await cookieStore.set({ name: 'cs', value: '6' });
      const withCs = await (await fetch('/api')).json();
      await cookieStore.delete({ name: 'cs' });
      const without = await (await fetch('/api')).json();
      return { names, host, withCs: withCs.cookie, without: without.cookie };
    });
    assert.deepEqual(r.names, ['__Host-dc', 'plain']);
    assert.equal(r.host, '1');
    assert.deepEqual(r.withCs.split('; ').sort(), ['__Host-dc=1', 'cs=6', 'plain=4']);
    assert.deepEqual(r.without.split('; ').sort(), ['__Host-dc=1', 'plain=4']);
  } finally {
    await context.close();
  }
});

test('the Cookie Store API accepts string and options call forms', browserTest, async () => {
  const context = await browser.createBrowserContext();
  try {
    const page = await openLive(context, '/page');
    const r = await page.evaluate(async () => {
      const rec = (c) => (c ? `${c.name}=${c.value}` : null);
      await cookieStore.set('s1', '1');
      await cookieStore.set({ name: 's2', value: '2' });
      const out = {
        setStr: rec(await cookieStore.get('s1')),
        setOpts: rec(await cookieStore.get({ name: 's2' })),
        getStr: rec(await cookieStore.get('s1')),
        getOpts: rec(await cookieStore.get({ name: 's2' })),
        getAllStr: (await cookieStore.getAll('s1')).map(rec),
        getAllOpts: (await cookieStore.getAll({ name: 's2' })).map(rec),
        all: (await cookieStore.getAll()).map(rec).sort(),
      };
      await cookieStore.delete('s1');
      out.delStr = rec(await cookieStore.get('s1'));
      await cookieStore.delete({ name: 's2' });
      out.delOpts = rec(await cookieStore.get('s2'));
      document.cookie = 'dc=3';
      await cookieStore.delete('dc');
      out.delDoc = rec(await cookieStore.get('dc'));
      out.sent = (await (await fetch('/api')).json()).cookie;
      return out;
    });
    assert.equal(r.getStr, 's1=1');
    assert.equal(r.setOpts, 's2=2');
    assert.equal(r.getOpts, 's2=2');
    assert.deepEqual(r.getAllStr, ['s1=1']);
    assert.deepEqual(r.getAllOpts, ['s2=2']);
    assert.deepEqual(r.all, ['s1=1', 's2=2']);
    assert.equal(r.delStr, null);
    assert.equal(r.delOpts, null);
    assert.equal(r.delDoc, null);
    assert.equal(r.sent, null);
  } finally {
    await context.close();
  }
});

test('empty cookie assignments are ignored and nameless cookies still work', browserTest, async () => {
  {
    const context = await browser.createBrowserContext();
    try {
      const page = await openLive(context, '/page');
      const r = await page.evaluate(async () => {
        document.cookie = 'a=1';
        document.cookie = '';
        return { doc: document.cookie, head: (await (await fetch('/api')).json()).cookie };
      });
      assert.equal(r.doc, 'a=1');
      assert.equal(r.head, 'a=1');
    } finally {
      await context.close();
    }
  }
  for (const [value, expected] of [['v', 'v'], ['=w', 'w']]) {
    const context = await browser.createBrowserContext();
    try {
      const page = await openLive(context, '/page');
      const r = await page.evaluate(async (v) => {
        document.cookie = v;
        return { doc: document.cookie, head: (await (await fetch('/api')).json()).cookie };
      }, value);
      assert.equal(r.doc, expected);
      assert.equal(r.head, expected);
    } finally {
      await context.close();
    }
  }
});

test('cookies a site sets with Set-Cookie round-trip under their own names', browserTest, async () => {
  const context = await browser.createBrowserContext();
  try {
    const page = await openLive(context, '/set-cookies');
    const r = await page.evaluate(async () => ({
      visible: document.cookie,
      names: (await cookieStore.getAll()).map((c) => c.name).sort(),
      sent: (await (await fetch('/api')).json()).cookie,
    }));
    assert.ok(!r.visible.includes('lens_live_') && !r.visible.includes('dev=1'), r.visible);
    assert.ok(r.visible.split('; ').includes('__HOST-H=2'), r.visible);
    assert.ok(r.visible.split('; ').includes('__Secure-s=3'), r.visible);
    assert.ok(r.visible.split('; ').includes('plain=4'), r.visible);
    assert.deepEqual(r.names, ['__HOST-H', '__Secure-s', 'plain']); // HttpOnly stays hidden from scripts
    assert.deepEqual(r.sent.split('; ').sort(), ['__HOST-H=2', '__Host-h=1', '__Secure-s=3', 'plain=4']);
    const afterDelete = await page.evaluate(async () => {
      await cookieStore.delete('plain');
      return (await (await fetch('/api')).json()).cookie;
    });
    assert.deepEqual(afterDelete.split('; ').sort(), ['__HOST-H=2', '__Host-h=1', '__Secure-s=3']);
  } finally {
    await context.close();
  }
});
