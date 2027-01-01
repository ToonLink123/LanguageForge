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
  if (u.pathname.startsWith('/single')) return html(`<h1>${u.pathname}</h1><button onclick="history.pushState({}, '', '/single/two')">next</button>`);
  if (u.pathname === '/elsewhere') return html(`<script>location.replace('http://localhost:${port}/news')</script>`);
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
const live = (path) => `http://localhost:${app.port}/p/http/127.0.0.1:${port}${path}`;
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
  assert.equal(page.url(), `http://localhost:${app.port}/p/http/localhost:${port}/news`);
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
