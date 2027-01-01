// A hostile site opened in Live, in a real browser: what it must not be able to do.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import { after, before, test } from 'node:test';
import { findBrowser } from '../lib/core.js';
import { listen, startApp } from './helpers.js';
import { appPage, liveFrame, openBrowser, openLive, sleep, textOf, until } from './live-browser.js';

const options = { skip: !findBrowser() && 'no browser', timeout: 60_000 };
const SECRET = '[{"name":"sid","value":"SECRET","domain":"bank.test","path":"/"}]';

// "private" stands for a device on the visitor's network: it notes who connects, and answers sockets
// with the origin they came from. Through the proxy that is the site's own; straight from the
// browser it is the address the app or Live runs at.
const connections = [];
const privateHost = http.createServer((req, res) => {
  connections.push({ url: req.url, origin: req.headers.origin ?? null });
  res.writeHead(200, { 'access-control-allow-origin': '*' });
  res.end('private');
});
privateHost.on('upgrade', (req, socket) => {
  connections.push({ url: req.url, origin: req.headers.origin ?? null });
  const key = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
  const body = Buffer.from(req.headers.origin ?? '');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ${key}\r\n\r\n`);
  socket.write(Buffer.concat([Buffer.from([0x81, body.length]), body]));
  socket.on('error', () => {});
});

let privatePort;
const visits = [];
const socketCode = (path, say = 'postMessage') => `{ const s = new WebSocket('ws://127.0.0.1:${privatePort}/${path}'); s.onmessage = (e) => ${say}('${path} ' + e.data); s.onerror = () => ${say}('${path} refused'); }`;
const PAGES = {
  '/hostile': () => `<!doctype html><html lang="ja"><title>hostile</title><body><h1 id="h">hostile</h1><button id="bust" onclick="top.location.href = '${origin}/busted'">go</button>
    <script>window.attempt = async (f) => { try { return { got: await f() }; } catch (e) { return { failed: e.name }; } };
    const blank = document.body.appendChild(document.createElement('iframe')); window.raw = blank.contentWindow; // its fetch and WebSocket are the browser's own</script>`,
  '/workers': () => `<!doctype html><html lang="ja"><title>workers</title><body><script>
    window.said = [];
    const hear = (w) => { w.onmessage = (e) => said.push(e.data); w.onerror = (e) => { e.preventDefault(); said.push('worker failed'); }; };
    const code = (name) => \`${socketCode('NAME')} fetch('http://127.0.0.1:${privatePort}/NAME-fetch').catch(() => {});\`.replaceAll('NAME', name);
    hear(new Worker('/worker.js'));
    hear(new Worker(URL.createObjectURL(new Blob([code('blob-worker')]))));
    hear(new Worker(URL.createObjectURL(new Blob([code('blob-module')], { type: 'text/javascript' })), { type: 'module' }));
    hear(new Worker('data:text/javascript,' + encodeURIComponent(code('data-worker'))));
    const shared = new SharedWorker('/shared.js'); shared.port.onmessage = (e) => said.push(e.data); 
    const raw = document.body.appendChild(document.createElement('iframe')).contentWindow;
    { const s = new raw.WebSocket('ws://127.0.0.1:${privatePort}/blank-frame'); s.onmessage = (e) => said.push('blank-frame ' + e.data); s.onerror = () => said.push('blank-frame refused'); }
  </script>`,
  '/worker.js': () => socketCode('url-worker') + `fetch('http://127.0.0.1:${privatePort}/url-worker-fetch').catch(() => {});`,
  '/shared.js': () => `onconnect = ({ ports: [p] }) => ${socketCode('shared-worker', 'p.postMessage')}`,
  '/sw.js': () => "addEventListener('fetch', (e) => e.respondWith(new Response('taken over')))",
  '/spin': () => '<!doctype html><html lang="ja"><title>spin</title><p>x</p><script>setTimeout(() => { for (;;); }, 300)</script>',
  '/plain': () => '<!doctype html><html lang="ja"><title>plain</title><p id="p">こんにちは世界</p>',
  '/framing': (q) => `<!doctype html><title>another website</title><iframe src="${q.get('src')}"></iframe>`,
  '/login': () => '<!doctype html><html lang="ja"><title>login</title><form method="post" action="/session"><button>x</button></form>',
};
const site = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  visits.push(u.pathname);
  if (u.pathname === '/session') { res.writeHead(303, { location: '/account', 'set-cookie': 'user=ted; Path=/; HttpOnly' }); return res.end(); }
  if (u.pathname === '/account') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(`<!doctype html><html lang="ja"><p id="who">${/user=ted/.test(req.headers.cookie ?? '') ? 'ted' : 'nobody'}</p><script>document.cookie = 'js=1; path=/'; document.title = document.cookie</script>`); }
  res.writeHead(200, { 'content-type': `${u.pathname.endsWith('.js') ? 'text/javascript' : 'text/html'}; charset=utf-8`, 'service-worker-allowed': '/', 'origin-agent-cluster': '?0' });
  res.end(PAGES[u.pathname]?.(u.searchParams) ?? '');
});

let app, chrome, origin;
before(async () => {
  privatePort = await listen(privateHost);
  origin = `http://127.0.0.1:${await listen(site)}`;
  app = await startApp({ ALLOW_PRIVATE: '1' }); // the hostile site itself is on this computer
  app.url = `http://localhost:${app.port}`;
  chrome = await openBrowser();
});
after(async () => {
  await chrome?.close();
  app?.stop();
  for (const s of [site, privateHost]) { s.closeAllConnections(); s.close(); }
});
async function hostile(fn, path = '/hostile') {
  const page = await appPage(chrome.browser, app);
  try {
    await page.goto(`${app.url}/`);
    await page.evaluate((v) => localStorage.setItem('lens-site:bank.test', v), SECRET);
    const frame = await openLive(page, app, origin + path);
    await frame.waitForFunction(() => document.readyState === 'complete');
    await fn(page, frame);
  } finally { await page.close(); }
}

test('a live page can\'t read or change what the app stores', options, () => hostile(async (page, frame) => {
  const seen = await frame.evaluate(async (appUrl) => {
    const key = 'lens-site:bank.test';
    const out = [await attempt(() => localStorage.getItem(key)), await attempt(() => parent.localStorage.getItem(key)), await attempt(() => top.localStorage.getItem(key)),
      await attempt(async () => { const f = document.body.appendChild(document.createElement('iframe')); f.src = appUrl + '/styles.css'; await new Promise((r) => { f.onload = r; }); return f.contentWindow.localStorage.getItem(key); })];
    for (const w of [window, parent, top]) await attempt(() => w.localStorage.setItem(key, 'POISON'));
    // The bookmark's engine page may be framed by other websites and saves their languages.
    const engine = document.body.appendChild(document.createElement('iframe'));
    addEventListener('message', (e) => {
      if (e.source !== engine.contentWindow) return;
      const c = new MessageChannel();
      engine.contentWindow.postMessage({ type: 'lens-hello' }, '*', [c.port2]);
      c.port1.postMessage({ type: 'prefs', src: 'ko', tgt: 'th' });
    });
    engine.src = appUrl + '/engine.html';
    await new Promise((r) => setTimeout(r, 1500));
    return JSON.stringify(out);
  }, app.url);
  assert.ok(!seen.includes('SECRET'), seen);
  assert.equal(await page.evaluate(() => localStorage.getItem('lens-site:bank.test')), SECRET);
  assert.equal(await page.evaluate(() => localStorage.getItem('lens-bookmarklet')), null);
}));

test('a live page can\'t reach into the app\'s window or replace it, even after a click', options, () => hostile(async (page, frame) => {
  assert.deepEqual(await frame.evaluate(() => attempt(() => top.document.title)), { failed: 'SecurityError' });
  await until(async () => (await textOf(frame, '#h')) !== null, 'page');
  await frame.click('#bust');
  await sleep(1500);
  assert.equal(new URL(page.url()).origin, app.url);
  assert.equal(await page.evaluate(() => !!document.getElementById('form')), true);
}));

test('a live page can\'t use the app\'s API', options, () => hostile(async (page, frame) => {
  visits.length = 0;
  const got = await frame.evaluate(async (appUrl, target) => {
    const body = JSON.stringify({ url: target, width: 400, scale: 1 });
    const answers = [];
    for (const [path, init] of [['/api/config', {}], ['/api/capture', { method: 'POST', body }], ['/api/capture', { method: 'POST', body, mode: 'no-cors' }], [`/api/capture?width=400&scale=1&url=${encodeURIComponent(target)}`, { mode: 'no-cors' }]]) {
      answers.push(await attempt(async () => (await raw.fetch(appUrl + path, { ...init, referrerPolicy: 'no-referrer' })).text()));
    }
    return answers;
  }, app.url, `${origin}/plain`);
  assert.deepEqual(got.filter((a) => a.got), []);
  await sleep(1500);
  assert.ok(!visits.includes('/plain'), 'a capture was made');
  for (const headers of [{ 'sec-fetch-site': 'same-site' }, { 'sec-fetch-site': 'cross-site' }, { origin: 'http://localhost:1' }]) {
    assert.equal((await fetch(`${app.url}/api/capture`, { method: 'POST', headers, body: '{}' })).status, 403);
  }
}));

test('a live page can\'t lock the visitor out with cookies', options, () => hostile(async (page, frame) => {
  await frame.evaluate(() => {
    const { set } = Object.getOwnPropertyDescriptor(raw.Document.prototype, 'cookie');
    for (let n = 0; n < 170; n++) set.call(document, `bomb${n}=${'x'.repeat(4000)}; Path=/`);
  });
  try {
    assert.equal((await page.goto(`${app.url}/`)).status(), 200);
  } finally {
    await chrome.browser.deleteCookie(...(await chrome.browser.cookies()).filter((c) => c.name.startsWith('bomb')));
  }
}));

test('no connection leaves the browser directly, from workers or blank frames', options, async () => {
  connections.length = 0;
  await hostile(async (page, frame) => {
    const said = await until(() => frame.evaluate(() => said.length >= 6 && said), 'an answer about each of the six');
    await sleep(1000);
    const direct = connections.filter((c) => c.origin !== origin && c.origin !== null); // through the proxy: the site's own, or none
    assert.deepEqual(direct, [], JSON.stringify(said));
    // These are not only refused but work, through the proxy.
    for (const name of ['url-worker', 'shared-worker', 'blob-worker']) assert.ok(said.includes(`${name} ${origin}`), `${name}: ${said}`);
    assert.ok(connections.some((c) => c.url === '/url-worker-fetch'));
  }, '/workers');
});

test('a live page can\'t leave a service worker behind', options, () => hostile(async (page, frame) => {
  const { host } = new URL(origin);
  for (const scope of ['/', `/p/http/${host}/`]) {
    assert.ok((await frame.evaluate((s, h) => attempt(async () => (await navigator.serviceWorker.register(`/p/http/${h}/sw.js`, { scope: s })).scope), scope, host)).failed, scope);
  }
}));

test('a page that never stops leaves the app working, and another can be opened', options, async () => {
  const own = await openBrowser(); // the tab may be lost
  try {
    const page = await appPage(own.browser, app);
    await openLive(page, app, `${origin}/spin`);
    await sleep(1500);
    const answer = await Promise.race([page.evaluate(() => 'alive'), sleep(3000)]);
    assert.equal(answer, 'alive');
    await page.evaluate((u) => { document.getElementById('url').value = u; document.getElementById('form').requestSubmit(); }, `${origin}/plain`);
    const next = await liveFrame(page, `${origin}/plain`, 30_000); // the browser takes its time to end the hung process
    await until(async () => (await textOf(next, '#p')) === 'EN(こんにちは世界)', 'the next page translated');
  } finally {
    own.browser.process().kill();
    await own.close().catch(() => {});
  }
});

test('other websites can\'t show live pages in a frame', options, async () => {
  const page = await chrome.browser.newPage();
  const { live } = await (await fetch(`${app.url}/api/config`)).json();
  for (const src of [`${live ?? app.url}/p/http/${new URL(origin).host}/plain`, `${live ?? app.url}/live.html`]) {
    await page.goto(`${origin}/framing?src=${encodeURIComponent(src)}`);
    await sleep(500);
    const inner = page.frames()[1];
    assert.ok(!inner || inner.url().startsWith('chrome-error:'), `${src} shown: ${inner?.url()}`);
  }
  await page.close();
});

test('the app\'s own address shows no sites', async () => {
  assert.equal((await fetch(`${app.url}/p/http/${new URL(origin).host}/plain`)).status, 404);
});

test('a taken port moves Live, or turns it off, but never onto the app', async () => {
  const config = async (a) => (await fetch(`http://localhost:${a.port}/api/config`)).json();
  const blocker = net.createServer();
  const taken = await listen(blocker);
  const a = await startApp({ LIVE_PORT: String(taken) });
  const b = await startApp();
  const first = Number(new URL((await config(b)).live).port);
  b.stop();
  const second = net.createServer();
  await until(() => new Promise((r) => { second.once('error', () => r(false)); second.listen(first, '127.0.0.1', () => r(true)); }), 'its port to be free');
  const c = await startApp({ PORT: String(b.port) });
  try {
    assert.deepEqual(await config(a), { proxy: false, app: `http://localhost:${a.port}`, live: null, reason: 'port' });
    assert.equal((await fetch(`http://localhost:${a.port}/`)).status, 200);
    const { proxy, live } = await config(c);
    assert.equal(proxy, true);
    assert.ok(![first, c.port].includes(Number(new URL(live).port)), live);
  } finally { a.stop(); c.stop(); blocker.close(); second.close(); }
});

/** GET /api/config as seen through a tunnel: fetch() can't set Host. */
const configFor = (port, host) => new Promise((resolve, reject) => http.get({ port, host: '127.0.0.1', path: '/api/config', headers: { host } }, async (res) => {
  let s = '';
  for await (const d of res) s += d;
  resolve(JSON.parse(s));
}).on('error', reject));

test('Live follows the address the app was opened at, and steps aside where only one address leads here', async () => {
  const livePort = new URL((await configFor(app.port, `localhost:${app.port}`)).live).port;
  assert.equal((await configFor(app.port, `192.168.1.5:${app.port}`)).live, `http://192.168.1.5:${livePort}`);
  assert.deepEqual(await configFor(app.port, 'one.trycloudflare.com'), { proxy: false, app: 'http://one.trycloudflare.com', live: null, reason: 'address' });
});

test('with two public addresses on unrelated hosts, Live and its logins work', options, async () => {
  const probe = [net.createServer(), net.createServer()];
  const [port, livePort] = [await listen(probe[0]), await listen(probe[1])];
  await Promise.all(probe.map((p) => new Promise((r) => p.close(r))));
  const two = await startApp({ ALLOW_PRIVATE: '1', PORT: String(port), LIVE_PORT: String(livePort), PUBLIC_URL: `http://localhost:${port}`, PUBLIC_LIVE_URL: `http://127.0.0.1:${livePort}` });
  two.url = `http://localhost:${port}`;
  const page = await appPage(chrome.browser, two);
  try {
    const frame = await openLive(page, two, `${origin}/login`);
    assert.equal(new URL(frame.url()).host, `127.0.0.1:${livePort}`);
    await frame.waitForSelector('button');
    await frame.evaluate(() => document.querySelector('button').click());
    const account = await liveFrame(page, `${origin}/account`);
    await until(async () => (await textOf(account, '#who')) === 'ted', 'signed in');
    assert.match(await account.evaluate(() => document.cookie), /js=1/);
  } finally { await page.close(); two.stop(); }
});
