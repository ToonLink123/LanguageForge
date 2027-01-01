// What Live mode must keep doing, in a real browser with stand-ins for the models.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { after, before, test } from 'node:test';
import { findBrowser } from '../lib/core.js';
import { listen, startApp } from './helpers.js';
import { appPage, liveFrame, openBrowser, openLive, sleep, textOf, until } from './live-browser.js';

const html = (title, body) => `<!doctype html><html lang="ja"><title>${title}</title><body>${body}</body></html>`;
const PICTURE = '<svg xmlns="http://www.w3.org/2000/svg" width="600" height="2600"><rect width="600" height="2600" fill="white"/><rect x="60" y="60" width="300" height="50" fill="black"/><rect x="60" y="1500" width="300" height="50" fill="black"/></svg>';
const PAGES = {
  '/': html('home', '<p id="a">こんにちは世界</p><a id="next" href="/second">次のページ</a><script>setTimeout(() => document.body.insertAdjacentHTML("beforeend", "<p id=late>あとから来た文章</p>"), 1500)</script>'),
  '/second': html('second', '<p id="b">二番目のページ</p><img src="/picture.svg" width="600" height="2600">'),
  '/reader': html('reader', '<iframe src="/canvas" width="700" height="700"></iframe>'),
  '/canvas': html('canvas', `<p id="c">ページ</p><canvas width="600" height="500"></canvas><script>const x = document.querySelector('canvas').getContext('2d');
    window.flip = (c) => { x.fillStyle = 'white'; x.fillRect(0, 0, 600, 500); x.fillStyle = c; x.fillRect(60, 60, 300, 50); }; flip('black');</script>`),
  '/login': html('login', '<form method="post" action="/session"><input name="user" value="ted"><button>入る</button></form>'),
  '/socket': html('socket', `<p id="ws">-</p><script>const s = new WebSocket('ws://' + location.host + '/echo'); s.onopen = () => s.send('hi'); s.onmessage = (e) => { document.getElementById('ws').textContent = e.data; };</script>`),
  '/worker': html('worker', `<p id="out">-</p><script>new Worker('/worker.js').onmessage = (e) => { document.getElementById('out').textContent += e.data; };</script>`),
  '/dialog': html('dialog', '<p id="d">-</p><script>document.getElementById("d").textContent = confirm("ok?")</script>'),
  '/store': html('store', '<p id="s">-</p><script>document.getElementById("s").textContent = localStorage.visits = Number(localStorage.visits ?? 0) + 1</script>'),
  '/spa': html('spa', '<p id="s">こんにちは世界</p><script>setTimeout(() => history.pushState({}, "", "/spa/article"), 500)</script>'),
  '/late-lang': '<!doctype html><html><title>late</title><body><p id="l">こんにちは世界</p><script>setTimeout(() => { document.documentElement.lang = "ja"; }, 600)</script></body></html>',
};
const site = http.createServer((req, res) => {
  const { pathname } = new URL(req.url, 'http://x');
  const user = req.headers.cookie?.match(/(?:^|; )user=(\w+)/)?.[1];
  if (pathname === '/picture.svg') { res.writeHead(200, { 'content-type': 'image/svg+xml' }); return res.end(PICTURE); }
  if (pathname === '/worker.js') { res.writeHead(200, { 'content-type': 'text/javascript' }); return res.end("'use strict'; fetch('/data').then((r) => r.text()).then(postMessage)"); }
  if (pathname === '/data') return res.end('data');
  if (pathname === '/slow') return void setTimeout(() => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(html('slow', '<p id="sl">ゆっくり</p>'));
  }, 1500);
  if (pathname === '/session') { res.writeHead(303, { location: '/account', 'set-cookie': ['user=ted; Path=/; HttpOnly; SameSite=Lax', 'csrf=x; Path=/; SameSite=Strict'] }); return res.end(); }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(pathname === '/account' ? html('account', `<p id="who">${user ?? 'nobody'}</p>`) : PAGES[pathname] ?? '');
});
site.on('upgrade', (req, socket) => { // accepts and sends one text frame: the cookie-less origin it was opened from
  const key = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ${key}\r\n\r\n`);
  const body = Buffer.from(req.headers.origin ?? '');
  socket.write(Buffer.concat([Buffer.from([0x81, body.length]), body]));
  socket.on('error', () => {});
});

let app, chrome, origin;
before(async () => {
  origin = `http://127.0.0.1:${await listen(site)}`;
  app = await startApp({ ALLOW_PRIVATE: '1' });
  app.url = `http://localhost:${app.port}`;
  chrome = await openBrowser();
});
after(async () => { await chrome?.close(); app?.stop(); site.closeAllConnections(); site.close(); });
const live = (name, path, fn, prefs) => test(name, { skip: !findBrowser() && 'no browser', timeout: 60_000 }, async () => {
  const page = await appPage(chrome.browser, app, prefs);
  try { await fn(page, await openLive(page, app, origin + path)); } finally { await page.close(); }
});
const shows = (frame, sel, want) => until(async () => (await textOf(frame, sel)) === want, `${sel} = ${want}`);

live('text is translated, also what appears later; languages and Original switch it back', '/', async (page, frame) => {
  await shows(frame, '#a', 'EN(こんにちは世界)');
  await shows(frame, '#late', 'EN(あとから来た文章)');
  assert.equal(await page.$eval('#url', (e) => e.value), `${origin}/`);
  assert.match(await page.title(), /^home/);
  await page.evaluate(() => document.getElementById('fab').click());
  await shows(frame, '#a', 'こんにちは世界');
  await page.evaluate(() => document.getElementById('fab').click());
  await shows(frame, '#a', 'EN(こんにちは世界)');
  await page.select('#tgt', 'fr');
  await shows(frame, '#a', 'FR(こんにちは世界)');
});

live('links stay in Live, and pictures on the next page are read and lettered as they scroll in', '/', async (page, frame) => {
  await shows(frame, '#a', 'EN(こんにちは世界)');
  await frame.evaluate(() => document.getElementById('next').click());
  const next = await liveFrame(page, `${origin}/second`);
  await shows(next, '#b', 'EN(二番目のページ)');
  const lines = () => next.evaluate(() => [...document.querySelectorAll('#lens-root .tline')].map((e) => e.textContent).join('')).catch(() => '');
  await until(async () => /EN\(漫画の文字\)/.test((await lines()).replace(/\s/g, '')), 'picture lettered');
  await until(() => page.$eval('#status', (e) => /translated/.test(e.textContent)), 'status');
  await until(() => page.$eval('#url', (e) => e.value.endsWith('/second')), 'address bar');
});

live('readers that draw on a canvas in a frame are lettered, again after each page turn', '/reader', async (page) => {
  const inner = await liveFrame(page, `${origin}/canvas`);
  await shows(inner, '#c', 'EN(ページ)');
  const layer = () => inner.evaluate(() => { const l = document.querySelector('#lens-root .lens-layer'); if (l?.querySelector('.tline')) { const seen = !!l.dataset.seen; l.dataset.seen = 1; return seen ? 'seen' : 'new'; } return null; });
  await until(async () => (await layer()) === 'new', 'canvas lettered');
  assert.equal(await layer(), 'seen');
  await inner.evaluate(() => flip('navy'));
  await until(async () => (await layer()) === 'new', 'the next page lettered');
});

live('a login inside Live sticks', '/login', async (page, frame) => {
  await frame.evaluate(() => document.querySelector('button').click());
  await shows(await liveFrame(page, `${origin}/account`), '#who', 'ted');
  await shows(await openLive(page, app, `${origin}/account`), '#who', 'ted');
});

live('WebSockets work, and the site sees its own origin', '/socket', (page, frame) => shows(frame, '#ws', origin));
live('web workers run and reach their site', '/worker', (page, frame) => shows(frame, '#out', '-data'));
live('sites keep their own storage', '/store', async (page, frame) => {
  await shows(frame, '#s', '1');
  await shows(await openLive(page, app, `${origin}/store`), '#s', '2');
});

test('dialogs of the site still work', { skip: !findBrowser() && 'no browser', timeout: 60_000 }, async () => {
  const page = await appPage(chrome.browser, app);
  page.on('dialog', (d) => d.accept());
  try { await shows(await openLive(page, app, `${origin}/dialog`), '#d', 'true'); } finally { await page.close(); }
});

live('switching to Interact captures the page that is open', '/', async (page, frame) => {
  await shows(frame, '#a', 'EN(こんにちは世界)');
  const asked = page.waitForRequest((r) => r.url().endsWith('/api/capture'));
  await page.click('#interact');
  assert.equal(JSON.parse((await asked).postData()).url, `${origin}/`);
  await until(() => page.$eval('#pages img', (i) => i.naturalWidth > 0).catch(() => false), 'snapshot', 40_000);
  assert.ok(!page.frames().some((f) => f.url().includes('/p/')));
  await page.click('#live');
  await shows(await liveFrame(page, `${origin}/`), '#a', 'EN(こんにちは世界)');
  await sleep(0);
});

const typeAddress = async (page, url) => {
  await page.click('#url');
  await page.evaluate(() => document.getElementById('url').select());
  await page.keyboard.type(url);
  await page.keyboard.press('Enter');
};

live('a typed address keeps the frame history, so Back returns to the page before', '/', async (page, frame) => {
  await shows(frame, '#a', 'EN(こんにちは世界)');
  await typeAddress(page, `${origin}/second`);
  const second = await liveFrame(page, `${origin}/second`);
  await shows(second, '#b', 'EN(二番目のページ)');
  await page.evaluate(() => history.back());
  const back = await liveFrame(page, `${origin}/`);
  await shows(back, '#a', 'EN(こんにちは世界)');
  assert.equal(await page.$eval('#url', (e) => e.value), `${origin}/`);
});

live('a typed address still loading says Loading, not that the link left Live', '/', async (page, frame) => {
  await shows(frame, '#a', 'EN(こんにちは世界)');
  await typeAddress(page, `${origin}/slow`);
  await sleep(400);
  assert.equal(await page.$eval('#status', (e) => e.textContent), 'Loading…');
  const slow = await liveFrame(page, `${origin}/slow`);
  await shows(slow, '#sl', 'EN(ゆっくり)');
});

live('changing language keeps the address of a page that moved without loading', '/spa', async (page, frame) => {
  await shows(frame, '#s', 'EN(こんにちは世界)');
  const moved = await liveFrame(page, `${origin}/spa/article`);
  await until(() => page.$eval('#url', (e) => e.value.endsWith('/spa/article')), 'address field');
  await page.select('#tgt', 'fr');
  await shows(moved, '#s', 'FR(こんにちは世界)');
  assert.equal(await page.$eval('#url', (e) => e.value), `${origin}/spa/article`);
  const asked = page.waitForRequest((r) => r.url().endsWith('/api/capture'));
  await page.click('#interact');
  assert.equal(JSON.parse((await asked).postData()).url, `${origin}/spa/article`);
});

live('a page that sets its language late is translated after a language change', '/late-lang', async (page, frame) => {
  await sleep(1500); // it sets lang="ja" 600 ms after loading
  await page.select('#tgt', 'fr');
  await shows(frame, '#l', 'FR(こんにちは世界)');
}, { src: 'auto' });

test('Live opens when the app is opened at 127.0.0.1 as well as localhost', { skip: !findBrowser() && 'no browser', timeout: 60_000 }, async () => {
  const at = { ...app, url: `http://127.0.0.1:${app.port}` };
  const page = await appPage(chrome.browser, at);
  try {
    const frame = await openLive(page, at, `${origin}/`);
    await shows(frame, '#a', 'EN(こんにちは世界)');
  } finally { await page.close(); }
});
