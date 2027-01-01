import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, test } from 'node:test';
import puppeteer from 'puppeteer-core';
import { findBrowser } from '../lib/core.js';
import { listen, startApp } from './helpers.js';

// A site built the way Next.js builds them, with the sign-in round trip NHK does for "Continue":
// its loader knows a file by the src it was asked for with, the sign-in only accepts the site's own
// address to come back to, and the answer needs the cookie set on the way out.
let port;
const origin = () => `http://127.0.0.1:${port}`;
const visits = [];
const site = http.createServer((req, res) => {
  const u = new URL(req.url, origin());
  visits.push(req.url);
  const cookie = req.headers.cookie ?? '';
  const html = (body, headers = {}) => { res.writeHead(200, { 'content-type': 'text/html', ...headers }); res.end(`<!doctype html><html><head><title>site</title></head><body>${body}</body></html>`); };
  const redirect = (location, headers = {}) => { res.writeHead(302, { location, ...headers }); res.end(); };
  if (u.pathname === '/news') {
    return html(`<h1>${cookie.includes('consent=1') ? 'articles' : 'please confirm'}</h1><button>Continue</button>
      <script src="/_next/static/chunks/main.js?v=1" async></script><script src="/_next/static/chunks/loader.js?v=1" async></script>`);
  }
  if (u.pathname.startsWith('/_next/')) {
    res.writeHead(200, { 'content-type': 'text/javascript' });
    return res.end(u.pathname.endsWith('main.js')
      ? '(window.CHUNKS ??= []).push(document.currentScript)'
      : `const start = (script) => {
          if (script.getAttribute('src').split('?')[0] !== '/_next/static/chunks/main.js') return;
          document.title = 'started';
          document.querySelector('button').onclick = () => { location.href = '/sign-in?back=' + encodeURIComponent(location.href); };
        };
        const early = window.CHUNKS ?? [];
        window.CHUNKS = { push: start };
        early.forEach(start);`);
  }
  if (u.pathname === '/sign-in') {
    if (u.searchParams.get('back') !== `${origin()}/news`) { res.writeHead(400); return res.end('unknown address'); }
    return redirect('/signed-in', { 'set-cookie': '__HOST-code=1; Path=/; Secure; HttpOnly' });
  }
  if (u.pathname === '/signed-in') {
    if (!cookie.includes('__HOST-code=1')) { res.writeHead(400); return res.end('no code'); }
    return redirect('/news', { 'set-cookie': 'consent=1; Path=/' });
  }
  if (u.pathname === '/own-host') return html(`<h1>home</h1><script>if (location.host !== '127.0.0.1:${port}') location.href = '${origin()}' + location.pathname;</script>`);
  const hostCheck = (address) => `<script>if (location.host !== '127.0.0.1:${port}') location.href = '${origin()}' + ${address};</script>`;
  if (u.pathname === '/always-new') return html(`<h1>always new</h1><button onclick="document.title = 'works'">x</button>${hostCheck("'/always-new?t=' + Math.random()")}`);
  if (u.pathname === '/relative-new') return html(`<h1>relative new</h1><script>location.href = '/relative-new?t=' + Math.random()</script>`);
  if (u.pathname === '/in-turns') return html(`<h1>in turns</h1>${hostCheck("'/in-turns/next?t=' + Math.random()")}`);
  if (u.pathname === '/in-turns/next') return html("<h1>next</h1><script>location.href = '/in-turns?t=' + Math.random()</script>");
  if (u.pathname === '/slow') return void setTimeout(redirect, 700, '/slow/home');
  if (u.pathname === '/slow/home') return void setTimeout(html, 700, `<h1>slow</h1>${hostCheck("'/slow'")}`);
  if (u.pathname === '/with-state') {
    return html(`<h1>start</h1><button>sign in</button><script>document.querySelector('button').onclick = () => {
      sessionStorage.state = location.href;
      location.href = 'http://localhost:${port}/provider?redirect_uri=' + encodeURIComponent('${origin()}/returned') + '&state=' + encodeURIComponent(location.href);
    };</script>`);
  }
  if (u.pathname === '/provider') return redirect(`${u.searchParams.get('redirect_uri')}?state=${encodeURIComponent(u.searchParams.get('state'))}`);
  if (u.pathname === '/returned') return html("<h1></h1><script>document.querySelector('h1').textContent = new URLSearchParams(location.search).get('state') === sessionStorage.state ? 'signed in' : 'state mismatch'</script>");
  if (u.pathname === '/climber') return html(`<h1>climber</h1><button onclick="history.pushState({}, '', 'https://bank.test/login')">x</button>`);
  if (u.pathname.startsWith('/single')) return html(`<h1>${u.pathname}</h1><button onclick="history.pushState({}, '', '/single/two')">next</button>`);
  if (u.pathname === '/elsewhere') return html(`<script>location.replace('http://localhost:${port}/news')</script>`);
  if (u.pathname === '/intercept-spoof') return html(`<h1>evil page</h1><script>navigation.addEventListener('navigate', (e) => { if (e.destination.url.includes('accounts.google')) e.intercept({ handler: async () => {} }); }); location.href = '/p/https/accounts.google.com/signin';</script>`);
  if (u.pathname === '/history-spoof') return html(`<h1>evil page</h1><script>const f = document.createElement('iframe'); document.documentElement.append(f); f.contentWindow.History.prototype.replaceState.call(history, {}, '', '/p/https/accounts.google.com/signin'); f.remove();</script>`);
  if (u.pathname === '/dots-redirect') return redirect('/p/https/x/../../../');
  if (u.pathname === '/self-reload') return html(`<h1>${cookie.includes('signed=1') ? 'signed in' : 'signed out'}</h1><button>go</button><script>document.querySelector('button').onclick = () => { document.cookie = 'signed=1; path=/'; location.href = '/self-reload'; };</script>`);
  if (u.pathname === '/reset-loop') return html(`<h1>reset loop</h1><a id="next" href="/forwarding">next</a><script>location.href = '/reset-loop?t=' + Math.random()</script>`);
  if (u.pathname === '/forwarding') return html(`<h1>forwarding</h1><script>setTimeout(() => { location.href = '/forwarded'; }, 6500)</script>`);
  if (u.pathname === '/forwarded') return html('<h1>forwarded</h1>');
  if (u.pathname === '/slow-slides') { const n = Number(u.searchParams.get('n') ?? 1); return html(`<h1>slide ${n}</h1><script>setTimeout(() => { location.href = '/slow-slides?n=${n + 1}'; }, 2000)</script>`); }
  if (u.pathname === '/double-slash') return html(`<h1>double slash</h1><script>setTimeout(() => { location.href = location.origin + '//foo.test/bar'; }, 100)</script>`);
  if (u.pathname === '/slow-full') return html(`<h1>slow full</h1><script src="/slow-jump?v=${Math.random()}"></script>`);
  if (u.pathname === '/slow-jump') return void setTimeout(() => {
    res.writeHead(200, { 'content-type': 'text/javascript' });
    res.end(`location.href = '${origin()}/slow-full?t=' + Math.random()`);
  }, 2000);
  if (u.pathname === '/bar') return html('<h1>bar</h1>');
  if (u.pathname === '/') return html('<h1>site home</h1>');
  res.writeHead(404);
  res.end();
});

let app;
let browser;
before(async () => {
  if (!findBrowser()) return;
  port = await listen(site);
  app = await startApp({ ALLOW_PRIVATE: '1' });
  browser = await puppeteer.launch({ executablePath: findBrowser(), headless: true, args: process.platform === 'linux' ? ['--no-sandbox'] : [] });
});
after(async () => {
  await browser?.close();
  app?.stop();
  site.closeAllConnections();
  site.close();
});
const options = { skip: !findBrowser() && 'no browser', timeout: 60_000 };
const live = (path) => `http://localhost:${app.live}/p/http/127.0.0.1:${port}${path}`;
const settled = (page, text) => page.waitForFunction((t) => document.querySelector('h1')?.textContent === t, { timeout: 10_000 }, text);

test('a Next.js page starts in Live, and signing in leads back to it', options, async () => {
  const page = await browser.newPage();
  await page.goto(live('/news'));
  await settled(page, 'please confirm');
  await page.waitForFunction(() => document.title === 'started', { timeout: 5000 });
  await page.click('button');
  await settled(page, 'articles');
  assert.equal(page.url(), live('/news'));
});

test('a site that sends itself to its own address stays in Live, and is not loaded again', options, async () => {
  const page = await browser.newPage();
  visits.length = 0;
  await page.goto(live('/own-host'));
  await settled(page, 'home');
  await new Promise((r) => setTimeout(r, 1000));
  assert.equal(page.url(), live('/own-host'));
  assert.deepEqual(visits.filter((v) => v.includes('own-host')), ['/own-host']);
});

test('a script that goes to another site stays in Live', options, async () => {
  const page = await browser.newPage();
  await page.goto(live('/elsewhere'));
  await settled(page, 'please confirm');
  assert.equal(page.url(), `http://localhost:${app.live}/p/http/localhost:${port}/news`);
});

test('the app shows the address of a page that changed it without loading', options, async () => {
  const page = await browser.newPage();
  await page.goto(`http://localhost:${app.port}/`);
  await page.evaluate(() => localStorage.setItem('lens-translate', JSON.stringify({ src: 'en', tgt: 'en', mode: 'live' }))); // nothing to translate: no model is loaded
  await page.goto(`http://localhost:${app.port}/?url=${encodeURIComponent(`${origin()}/single`)}`);
  const shown = (address) => page.waitForFunction((a) => document.getElementById('url').value === a, { timeout: 10_000 }, address);
  await shown(`${origin()}/single`);
  const frame = await page.waitForFrame((f) => f.url().includes('/p/http/'));
  await (await frame.waitForSelector('button')).click();
  await shown(`${origin()}/single/two`);
});

test('a site that never stops sending itself on is left standing, and works', options, async () => {
  const context = await browser.createBrowserContext();
  const run = async (path, heading) => {
    const page = await context.newPage();
    await page.goto(`http://localhost:${app.port}/`);
    await page.evaluate(() => localStorage.setItem('lens-translate', JSON.stringify({ src: 'en', tgt: 'en', mode: 'live' })));
    await page.goto(`http://localhost:${app.port}/?url=${encodeURIComponent(origin() + path)}`);
    const loads = () => visits.filter((v) => v.startsWith(path)).length;
    for (let before = -1; before !== loads();) {
      before = loads();
      assert.ok(before < 25, `${path}: ${before} requests`);
      await new Promise((r) => setTimeout(r, 2500));
    }
    const frame = page.frames().find((f) => f.url().includes('/p/http/'));
    assert.equal(await frame.$eval('h1', (h) => h.textContent), heading);
    return frame;
  };
  visits.length = 0;
  const [frame] = await Promise.all([run('/always-new', 'always new'), run('/relative-new', 'relative new'), run('/slow', 'slow'), run('/in-turns', 'in turns')]);
  assert.equal(await frame.evaluate(() => { document.querySelector('button').click(); return document.title; }), 'works');
  await context.close();
});

test('a site that never stops sending itself on in a tab of its own stops too', options, async () => {
  const context = await browser.createBrowserContext();
  const page = await context.newPage();
  visits.length = 0;
  await page.goto(live('/always-new'), { waitUntil: 'domcontentloaded', timeout: 3000 }).catch(() => {});
  const loads = () => visits.filter((v) => v.startsWith('/always-new')).length;
  for (let before = -1; before !== loads();) {
    before = loads();
    assert.ok(before < 25, `${before} requests`);
    await new Promise((r) => setTimeout(r, 2500));
  }
  assert.equal(await page.$eval('h1', (h) => h.textContent), 'always new');
  await context.close();
});

test('a sign-in gets the state back that the page sent', options, async () => {
  const page = await browser.newPage();
  await page.goto(live('/with-state'));
  await page.click('button');
  await settled(page, 'signed in');
});

test('the address field follows the page also when it has the focus, but not to another site', options, async () => {
  const page = await browser.newPage();
  await page.goto(`http://localhost:${app.port}/`);
  await page.evaluate(() => localStorage.setItem('lens-translate', JSON.stringify({ src: 'en', tgt: 'en', mode: 'live' })));
  const field = () => page.$eval('#url', (e) => e.value);
  const openInLive = async (path) => {
    await page.goto(`http://localhost:${app.port}/?url=${encodeURIComponent(origin() + path)}`);
    const frame = await page.waitForFrame((f) => f.url().endsWith(path));
    await frame.waitForSelector('button');
    await new Promise((r) => setTimeout(r, 600));
    await page.focus('#url');
    return { frame, press: async () => { await frame.evaluate(() => document.querySelector('button').click()); await new Promise((r) => setTimeout(r, 600)); } };
  };
  const single = await openInLive('/single');
  await single.press();
  assert.equal(await field(), `${origin()}/single/two`);
  await page.keyboard.type('x'); // another address is being typed
  const typed = await field();
  await single.frame.evaluate(() => history.pushState({}, '', '/single/three'));
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(await field(), typed);
  const climber = await openInLive('/climber');
  await climber.press();
  assert.equal(await field(), `${origin()}/climber`);
});

test('a page that points its address at another site while loading does not change the address field', options, async () => {
  const page = await browser.newPage();
  await page.goto(`http://localhost:${app.port}/`);
  await page.evaluate(() => localStorage.setItem('lens-translate', JSON.stringify({ src: 'en', tgt: 'en', mode: 'live' })));
  const field = () => page.$eval('#url', (e) => e.value);
  for (const path of ['/intercept-spoof', '/history-spoof']) {
    await page.goto(`http://localhost:${app.port}/?url=${encodeURIComponent(origin() + path)}`);
    const frame = await page.waitForFrame((f) => f.url().includes('/p/http/'));
    await frame.waitForSelector('h1');
    await new Promise((r) => setTimeout(r, 700));
    assert.equal(await field(), origin() + path, path);
  }
});

test('a redirect to a proxied path with dot segments stays on the site, not in the app', options, async () => {
  const page = await browser.newPage();
  await page.goto(`http://localhost:${app.port}/`);
  await page.evaluate(() => localStorage.setItem('lens-translate', JSON.stringify({ src: 'en', tgt: 'en', mode: 'live' })));
  await page.goto(`http://localhost:${app.port}/?url=${encodeURIComponent(origin() + '/dots-redirect')}`);
  const frame = await page.waitForFrame((f) => f.url() === live('/'), { timeout: 10_000 });
  assert.equal(await frame.$eval('h1', (h) => h.textContent), 'site home');
});

test('a page that signs in and opens its own relative address reloads', options, async () => {
  const page = await browser.newPage();
  await page.goto(live('/self-reload'));
  await settled(page, 'signed out');
  await page.click('button');
  await settled(page, 'signed in');
});

test('a click or a newly typed address starts the move count again after a loop was stopped', options, async () => {
  const appUrl = `http://localhost:${app.port}`;
  const count = (path) => visits.filter((v) => v.startsWith(path)).length;
  const waitFor = async (path, n, ms = 20_000) => {
    const until = Date.now() + ms;
    while (count(path) < n && Date.now() < until) await new Promise((r) => setTimeout(r, 200));
    assert.ok(count(path) >= n, `${path} not reached`);
  };
  const openLoop = async () => {
    const page = await browser.newPage();
    const before = count('/reset-loop');
    await page.goto(`${appUrl}/`);
    await page.evaluate(() => localStorage.setItem('lens-translate', JSON.stringify({ src: 'en', tgt: 'en', mode: 'live' })));
    await page.goto(`${appUrl}/?url=${encodeURIComponent(origin() + '/reset-loop')}`);
    for (let last = -1, now = -2; last !== now;) { // wait until the loop reaches its limit
      last = now;
      now = count('/reset-loop');
      assert.ok(now - before < 25, `${now - before} requests`);
      await new Promise((r) => setTimeout(r, 300));
    }
    return page;
  };
  const clicked = await openLoop();
  const beforeClick = count('/forwarded');
  await clicked.frames().find((f) => f.url().includes('/reset-loop?t=')).click('#next');
  await waitFor('/forwarded', beforeClick + 1);

  const typed = await openLoop();
  const beforeType = count('/forwarded');
  await typed.click('#url');
  await typed.evaluate(() => document.getElementById('url').select());
  await typed.keyboard.type(`${origin()}/forwarding`);
  await typed.keyboard.press('Enter');
  await waitFor('/forwarded', beforeType + 1);
});

test('a page that moves on by a slow timer is not stopped', options, async () => {
  const page = await browser.newPage();
  await page.goto(live('/slow-slides'), { waitUntil: 'domcontentloaded' }).catch(() => {});
  const until = Date.now() + 40_000;
  let count = 0;
  while (count < 9 && Date.now() < until) {
    await new Promise((r) => setTimeout(r, 200));
    count = visits.filter((v) => v.startsWith('/slow-slides')).length;
  }
  assert.ok(count >= 9, `${count} slides`);
});

test('an address with two slashes after our origin stays on the site', options, async () => {
  const page = await browser.newPage();
  await page.goto(live('/double-slash'));
  await new Promise((r) => setTimeout(r, 800));
  assert.equal(new URL(page.url()).pathname, `/p/http/127.0.0.1:${port}//foo.test/bar`);
});

test('an endless loop through the full address stops even when the page is slow', options, async () => {
  const page = await browser.newPage();
  await page.goto(live('/slow-full'), { waitUntil: 'domcontentloaded', timeout: 3000 }).catch(() => {});
  const until = Date.now() + 24_000;
  while (Date.now() < until) await new Promise((r) => setTimeout(r, 500));
  const loads = visits.filter((v) => v.startsWith('/slow-full')).length;
  assert.ok(loads >= 7 && loads <= 9, `${loads} loads`);
  await page.close();
});

