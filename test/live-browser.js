import { readFile } from 'node:fs/promises';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import puppeteer from 'puppeteer-core';
import { findBrowser } from '../lib/core.js';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Polls until check() gives something truthy; throws with `what` when it never does. */
export async function until(check, what, ms = 15_000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await check();
    if (v) return v;
    if (Date.now() > end) throw new Error(`Timed out: ${what}`);
    await sleep(100);
  }
}

export async function openBrowser(args = []) {
  const profile = await mkdtemp(path.join(os.tmpdir(), 'lens-live-'));
  const browser = await puppeteer.launch({ executablePath: findBrowser(), headless: true, userDataDir: profile, args: ['--no-first-run', '--mute-audio', ...(process.platform === 'linux' ? ['--no-sandbox'] : []), ...args] });
  return { browser, async close() { await browser.close(); await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => {}); } };
}

// No models in tests: Chrome's translator is replaced by one that answers "EN(<text>)", and the
// OCR engine by one that reads the same line in every picture.
const LINE = { text: '漫画の文字', confidence: 95, vertical: false, bbox: { x0: 60, y0: 60, x1: 360, y1: 110 }, words: [{ text: '漫画の文字', confidence: 95, bbox: { x0: 60, y0: 60, x1: 360, y1: 110 } }] };
export async function appPage(browser, app, prefs = {}) {
  const page = await browser.newPage();
  await page.evaluateOnNewDocument((p) => {
    if (window !== top) return;
    localStorage.setItem('lens-translate', JSON.stringify({ src: 'ja', tgt: 'en', model: 'chrome', mode: 'live', ...p }));
    window.Translator = { availability: async () => 'available', create: async ({ targetLanguage: l }) => ({ translate: async (t) => `${l.toUpperCase()}(${t})` }) };
    delete window.LanguageDetector;
  }, prefs);
  const ocr = (await readFile(new URL('../public/ocr.js', import.meta.url), 'utf8')).replace('export async function getOcr(', 'async function unusedGetOcr(')
    + `\nexport async function getOcr() { return { async recognize() { return [${JSON.stringify(LINE)}]; } }; }`;
  await page.setRequestInterception(true);
  page.on('request', (r) => (r.url() === `${app.url}/ocr.js` ? r.respond({ contentType: 'text/javascript', body: ocr }) : r.continue()).catch(() => {}));
  return page;
}

/** Opens `url` in Live and resolves the frame that shows it. */
export async function openLive(page, app, url) {
  await page.goto(`${app.url}/?url=${encodeURIComponent(url)}`);
  return liveFrame(page, url);
}
export const liveFrame = (page, url, ms) => {
  const u = new URL(url);
  const at = `/p/${u.protocol.slice(0, -1)}/${u.host}${u.pathname}`;
  return until(() => page.frames().find((f) => { try { return new URL(f.url()).pathname === at; } catch { return false; } }), `${at} shown in Live`, ms);
};
export const textOf = (frame, selector) => frame.evaluate((s) => document.querySelector(s)?.textContent ?? null, selector).catch(() => null);
