import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { before, after, test } from 'node:test';
import { findBrowser } from '../lib/core.js';
import { listen } from './helpers.js';

// On the serverless path all captures share one browser profile, and its HTTP cache
// is part of it: without clearing it, the next visitor is handed the pages, pictures,
// scripts and redirects the previous one loaded. If the wipe cannot run in time, the
// profile must not be reused.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..').replace(/\\/g, '/');

const RUNNER = `
import { registerHooks } from 'node:module';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { pathToFileURL } from 'node:url';
const fault = process.env.CACHE_FAULT || '';
const dir = process.env.FN_ROOT + '/node_modules/puppeteer-core/';
const exp = JSON.parse(readFileSync(dir + 'package.json', 'utf8')).exports['.'];
const entry = typeof exp === 'string' ? exp : typeof exp.import === 'string' ? exp.import : exp.import?.default ?? exp.default;
const wrapper = fault ? 'data:text/javascript,' + encodeURIComponent([
  'import puppeteer, { CDPSession } from ' + JSON.stringify(pathToFileURL(dir + entry).href) + ';',
  'const launch = puppeteer.launch.bind(puppeteer);',
  'puppeteer.launch = async (o) => {',
  '  const b = await launch(o);',
  '  const np = b.newPage.bind(b);',
  '  b.newPage = async (...a) => {',
  '    const p = await np(...a);',
  '    const cs = p.createCDPSession.bind(p);',
  '    p.createCDPSession = async () => {',
  '      const wipe = /wipeSharedProfile/.test(new Error().stack ?? "");',
  '      const s = await cs();',
  '      const send = s.send.bind(s);',
  '      s.send = (m, ...r) => {',
  '        if (wipe && m === "Network.clearBrowserCache" && process.env.CACHE_FAULT === "fail") return Promise.reject(new Error("forced cache clear failure"));',
  '        if (wipe && m === "Network.clearBrowserCookies" && process.env.CACHE_FAULT === "slow") return new Promise((res) => setTimeout(() => res(send(m, ...r)), 8000));',
  '        return send(m, ...r);',
  '      };',
  '      return s;',
  '    };',
  '    return p;',
  '  };',
  '  return b;',
  '};',
  'export default puppeteer; export { CDPSession };',
].join('\\n')) : null;
registerHooks({ resolve(spec, ctx, next) {
  if (spec === '@sparticuz/chromium') {
    return { url: 'data:text/javascript,' + encodeURIComponent('export default { args: [], executablePath: async () => ' + JSON.stringify(process.env.STUB_CHROME) + ' }'), shortCircuit: true };
  }
  if (spec === 'puppeteer-core' && wrapper) return { url: wrapper, shortCircuit: true };
  return next(spec, ctx);
} });
const { default: handler } = await import(pathToFileURL(process.env.FN_ROOT + '/api/capture.js').href);
const { closeBrowser } = await import(pathToFileURL(process.env.FN_ROOT + '/lib/core.js').href);
const server = http.createServer(async (req, res) => {
  if (req.url === '/__shutdown') {
    await closeBrowser();
    res.writeHead(200).end('bye');
    setTimeout(() => process.exit(0), 50);
    return;
  }
  await handler(req, res);
});
server.listen(Number(process.env.PORT), '127.0.0.1', () => console.log('ready'));
`;

let sitePort;
const hits = [];
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="red"/></svg>';
const CACHE = { 'cache-control': 'private, max-age=600' };
const whoOf = (req) => (/who=([\w-]+)/.exec(req.headers.cookie ?? '')?.[1] ?? 'stranger');
const site = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  hits.push({ path: u.pathname, cookie: req.headers.cookie ?? '' });
  const send = (title, body = '', head = {}) => {
    if (res.destroyed) return;
    res.writeHead(200, { 'content-type': 'text/html', ...head });
    res.end(`<!doctype html><html lang=en><title>${title}</title><body style="margin:0">${body}`);
  };
  if (u.pathname === '/personal') return send('hello ' + whoOf(req), 'personal', CACHE);
  if (u.pathname === '/imgpage') return send('imgpage', '<img src="/pic" width=40 height=40>');
  if (u.pathname === '/pic') { res.writeHead(200, { 'content-type': 'image/svg+xml', ...CACHE }); return res.end(SVG); }
  if (u.pathname === '/redir') { res.writeHead(302, { location: '/land?to=' + whoOf(req), ...CACHE }); return res.end(); }
  if (u.pathname === '/land') return send('land ' + (u.searchParams.get('to') ?? '?'));
  send(u.pathname.slice(1) || 'home');
});

const waitFor = async (fn, ms = 20_000, step = 50) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, step));
  }
  return !!(await fn());
};

const A_COOKIE = [{ name: 'who', value: 'visitor-A', domain: '127.0.0.1', path: '/' }];

let children = [];
function startFn(env = {}) {
  return new Promise(async (resolve, reject) => {
    const probe = net.createServer();
    const port = await listen(probe);
    await new Promise((r) => probe.close(r));
    const child = spawn(process.execPath, ['--input-type=module', '-e', RUNNER], {
      cwd: ROOT,
      env: { ...process.env, ALLOW_PRIVATE: '1', VERCEL: '1', STUB_CHROME: findBrowser(), FN_ROOT: ROOT, PORT: String(port), ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const fn = { url: `http://127.0.0.1:${port}`, child, err: '' };
    children.push(fn);
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { fn.err += d; });
    waitFor(() => out.includes('ready'), 15_000).then((ok) => {
      if (ok) resolve(fn);
      else reject(new Error(`the function did not start: ${fn.err}`));
    });
  });
}

const stopFn = async (fn) => {
  try { await fetch(`${fn.url}/__shutdown`); } catch {}
  await waitFor(() => fn.child.exitCode !== null, 3000);
  try { fn.child.kill(); } catch {}
};

const capture = (url, body = {}) => fetch(`${url}/api/capture`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ width: 400, scale: 1, raw: true, ...body }),
}).then(async (r) => ({ status: r.status, body: await r.json() }));

before(async () => { sitePort = await listen(site); });
after(async () => {
  for (const fn of children) await stopFn(fn);
  site.closeAllConnections();
  site.close();
});

test('the shared Vercel profile serves nothing from one visitor\'s HTTP cache to the next', { skip: !findBrowser() && 'no browser', timeout: 120_000 }, async () => {
  const fn = await startFn();
  try {
    const a = await capture(fn.url, { url: `http://127.0.0.1:${sitePort}/personal`, cookies: A_COOKIE });
    assert.equal(a.status, 200);
    assert.equal(a.body.title, 'hello visitor-A');

    hits.length = 0;
    const b = await capture(fn.url, { url: `http://127.0.0.1:${sitePort}/personal` });
    assert.equal(b.status, 200, `the next capture failed: ${fn.err}`);
    assert.ok(hits.some((h) => h.path === '/personal'), 'the next visitor got the cached page without asking the server');
    assert.equal(b.body.title, 'hello stranger', 'the next visitor was shown the previous visitor\'s cached page');

    await capture(fn.url, { url: `http://127.0.0.1:${sitePort}/imgpage`, cookies: A_COOKIE });
    hits.length = 0;
    const bi = await capture(fn.url, { url: `http://127.0.0.1:${sitePort}/imgpage` });
    assert.equal(bi.status, 200);
    assert.ok(hits.some((h) => h.path === '/pic'), 'the next visitor\'s picture came from the cache');

    const ar = await capture(fn.url, { url: `http://127.0.0.1:${sitePort}/redir`, cookies: A_COOKIE });
    assert.equal(ar.body.title, 'land visitor-A');
    const br = await capture(fn.url, { url: `http://127.0.0.1:${sitePort}/redir` });
    assert.equal(br.body.title, 'land stranger', 'the next visitor followed the previous visitor\'s cached redirect');
  } finally {
    await stopFn(fn);
  }
});

test('a shared Vercel profile whose cache clear fails is not reused', { skip: !findBrowser() && 'no browser', timeout: 120_000 }, async () => {
  const fn = await startFn({ CACHE_FAULT: 'fail' });
  try {
    const a = await capture(fn.url, { url: `http://127.0.0.1:${sitePort}/personal`, cookies: A_COOKIE });
    assert.equal(a.status, 200);
    assert.equal(a.body.title, 'hello visitor-A');

    const b = await capture(fn.url, { url: `http://127.0.0.1:${sitePort}/personal` });
    assert.equal(b.status, 200, `the next capture failed: ${fn.err}`);
    assert.equal(b.body.title, 'hello stranger', 'the next visitor was shown a cached page after the wipe failed');
  } finally {
    await stopFn(fn);
  }
});

test('a shared Vercel profile whose wipe runs out of time is replaced', { skip: !findBrowser() && 'no browser', timeout: 120_000 }, async () => {
  const fn = await startFn({ CACHE_FAULT: 'slow' });
  try {
    const a = await capture(fn.url, { url: `http://127.0.0.1:${sitePort}/personal`, cookies: A_COOKIE });
    assert.equal(a.status, 200);
    assert.equal(a.body.title, 'hello visitor-A');

    const b = await capture(fn.url, { url: `http://127.0.0.1:${sitePort}/personal` });
    assert.equal(b.status, 200, `the next capture failed: ${fn.err}`);
    assert.equal(b.body.title, 'hello stranger', 'the next visitor was shown a cached page after the wipe timed out');
  } finally {
    await stopFn(fn);
  }
});
