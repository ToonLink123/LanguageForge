import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp, rm } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { findBrowser } from '../lib/core.js';
import { listen, startApp } from './helpers.js';

// Interact: pressing Stop while a tap is loading must leave the page tappable again
// (the server request is cancelled and `capturing` is cleared in the browser).
let sitePort;
const requests = [];
const html = (title, body) => `<!doctype html><html lang="en"><title>${title}</title><body style="margin:0">${body}</body></html>`;
const site = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  requests.push(u.pathname + u.search);
  const send = (title, body) => {
    if (res.destroyed) return;
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(html(title, body));
  };
  if (u.pathname === '/links') {
    return send('links', '<a href="/next?ms=4000" style="position:absolute;left:0;top:0;width:360px;height:200px;display:block;background:#cde">Next</a><p style="margin-top:300px">hello</p>');
  }
  setTimeout(() => send('next', '<p>next</p>'), Number(u.searchParams.get('ms') ?? 0)).unref();
});

const waitFor = async (fn, ms = 15_000, step = 50) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, step));
  }
  return !!(await fn());
};

let app;
let browser;
let profile;

before(async () => {
  sitePort = await listen(site);
  app = await startApp({ ALLOW_PRIVATE: '1', MAX_CONCURRENT: '2' });
});

after(async () => {
  try { await browser?.close(); } catch {}
  app?.stop();
  site.closeAllConnections();
  site.close();
  if (profile) await rm(profile, { recursive: true, force: true }).catch(() => {});
});

test('after Stop in Interact, tapping the page works again', { skip: !findBrowser() && 'no browser', timeout: 90_000 }, async () => {
  const puppeteer = (await import('puppeteer-core')).default;
  profile = await mkdtemp(path.join(os.tmpdir(), 'lens-ui-'));
  browser = await puppeteer.launch({ executablePath: findBrowser(), headless: true, userDataDir: profile });
  const page = await browser.newPage();
  await page.setViewport({ width: 420, height: 800 });
  await page.goto(`http://localhost:${app.port}/`);
  await page.click('#interact');
  const target = `http://127.0.0.1:${sitePort}/links`;
  await page.evaluate((u) => {
    const input = document.querySelector('#url');
    input.value = u;
    input.form.requestSubmit();
  }, target);
  const state = () => page.evaluate(() => ({
    status: document.querySelector('#status').textContent,
    button: document.querySelector('#go').textContent,
    title: document.title,
  }));
  assert.ok(await waitFor(async () => {
    const s = await state();
    return s.button === 'Translate' && s.title.includes('links');
  }), 'the page was captured');

  const tap = async () => {
    const box = await (await page.$('.frame')).boundingBox();
    await page.mouse.click(box.x + 60, box.y + 60);
  };
  await tap();
  assert.ok(await waitFor(() => requests.some((r) => r.startsWith('/next'))), 'the tap started a capture');
  assert.equal((await state()).button, 'Stop');

  await page.click('#go'); // Stop
  assert.equal((await state()).button, 'Translate');

  const before = requests.filter((r) => r.startsWith('/next')).length;
  await tap();
  const tapped = await waitFor(() => requests.filter((r) => r.startsWith('/next')).length > before, 10_000);
  assert.ok(tapped, `the page is still tappable after Stop (status: ${(await state()).status})`);
});
