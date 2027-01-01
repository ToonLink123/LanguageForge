import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import { findBrowser } from '../lib/core.js';
import { listen } from './helpers.js';

// Shared Vercel profile: when closing leftover tabs takes longer than the 5 s
// cleanup limit, the loop must stop (it must not close the next visitor's page),
// and the sites left behind must have their stored data wiped before the slot
// is reused.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..').replace(/\\/g, '/');

const RUNNER = `
import { registerHooks } from 'node:module';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
registerHooks({ resolve(spec, ctx, next) {
  if (spec === '@sparticuz/chromium') {
    return { url: 'data:text/javascript,' + encodeURIComponent('export default { args: [], executablePath: async () => ' + JSON.stringify(process.env.STUB_CHROME) + ' }'), shortCircuit: true };
  }
  return next(spec, ctx);
} });
const dir = process.env.FN_ROOT + '/node_modules/puppeteer-core/';
const exp = JSON.parse(readFileSync(dir + 'package.json', 'utf8')).exports['.'];
const entry = typeof exp === 'string' ? exp : typeof exp.import === 'string' ? exp.import : exp.import?.default ?? exp.default;
const { default: puppeteer } = await import(pathToFileURL(dir + entry).href);
let armed = false;
const launch = puppeteer.launch.bind(puppeteer);
puppeteer.launch = async (o) => {
  const b = await launch(o);
  const bt = b.target.bind(b);
  b.target = () => {
    const t = bt();
    const cs = t.createCDPSession.bind(t);
    t.createCDPSession = async () => {
      const s = await cs();
      const send = s.send.bind(s);
      s.send = async (m, params) => {
        if (m === 'Target.getTargets' && armed) {
          armed = false;
          const res = await send(m, params);
          const fake = ['fake-page-1', 'fake-page-2'].map((id) => ({ targetId: id, type: 'page', title: '', url: process.env.SITE_URL.substring(0, process.env.SITE_URL.lastIndexOf('/')) }));
          return { ...res, targetInfos: [...res.targetInfos, ...fake] };
        }
        if (m === 'Target.closeTarget' && String(params?.targetId).startsWith('fake-')) {
          await new Promise((r) => setTimeout(r, Number(process.env.CLOSE_MS ?? 2800)));
          return {};
        }
        return send(m, params);
      };
      return s;
    };
    return t;
  };
  return b;
};
const { default: handler } = await import(pathToFileURL(process.env.FN_ROOT + '/api/capture.js').href);
const { closeBrowser } = await import(pathToFileURL(process.env.FN_ROOT + '/lib/core.js').href);
const server = http.createServer(async (req, res) => {
  if (req.url === '/__arm') { armed = true; res.writeHead(200).end('armed'); return; }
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
const html = (title, body = '') => `<!doctype html><title>${title}</title>${body}`;
const send = (res, title, body = '') => {
  if (res.destroyed) return;
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end(html(title, body));
};
const site = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  hits.push(u.pathname);
  if (u.pathname === '/set') {
    return send(res, 'set', '<script>document.cookie = "login=visitor-A; path=/"; localStorage.setItem("token", "visitor-A")</script><img src="/slowimg">');
  }
  if (u.pathname === '/slowimg') return void setTimeout(() => { res.writeHead(200, { 'content-type': 'image/png' }); res.end(); }, 6000).unref();
  if (u.pathname === '/b') return send(res, `cookie: ${req.headers.cookie ?? 'none'}`);
  if (u.pathname === '/peek') return send(res, 'peek', '<script>document.title = "token: " + (localStorage.getItem("token") ?? "none")</script>peek');
  send(res, u.pathname.slice(1));
});

const waitFor = async (fn, ms = 20_000, step = 50) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, step));
  }
  return !!(await fn());
};

let fnChild;
let fnPort;
let fnUrl;
let err = '';

before(async () => {
  sitePort = await listen(site);
  const probe = net.createServer();
  fnPort = await listen(probe);
  await new Promise((r) => probe.close(r));
  fnUrl = `http://127.0.0.1:${fnPort}`;
  fnChild = spawn(process.execPath, ['--input-type=module', '-e', RUNNER], {
    cwd: ROOT,
    env: {
      ...process.env, ALLOW_PRIVATE: '1', VERCEL: '1', STUB_CHROME: findBrowser(), FN_ROOT: ROOT, PORT: String(fnPort),
      SITE_URL: `http://127.0.0.1:${sitePort}/`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  fnChild.stdout.on('data', (d) => { out += d; });
  fnChild.stderr.on('data', (d) => { err += d; });
  assert.ok(await waitFor(() => out.includes('ready'), 15_000), `the function started: ${err}`);
});

after(async () => {
  try { await fetch(`${fnUrl}/__shutdown`); } catch {}
  await waitFor(() => fnChild.exitCode !== null, 3000);
  try { fnChild.kill(); } catch {}
  site.closeAllConnections();
  site.close();
});

const post = (pathname, signal) => fetch(`${fnUrl}/api/capture`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ width: 400, scale: 1, raw: true, url: `http://127.0.0.1:${sitePort}${pathname}` }),
  signal,
}).then(async (r) => ({ status: r.status, body: await r.json() }), () => null);
const get = (pathname) => fetch(`${fnUrl}/api/capture?width=400&scale=1&url=${encodeURIComponent(`http://127.0.0.1:${sitePort}${pathname}`)}`)
  .then(async (r) => ({ status: r.status, body: await r.json() }));

test('slow tab cleanup stops at its limit and wipes what is left', { skip: !findBrowser() && 'no browser', timeout: 120_000 }, async () => {
  assert.equal((await get('/warm')).status, 200);
  const ac = new AbortController();
  const stopped = post('/set', ac.signal);
  assert.ok(await waitFor(() => hits.includes('/slowimg'), 25_000), `the page loaded: ${err}`);
  await fetch(`${fnUrl}/__arm`);
  ac.abort();
  await stopped;

  const next = await get('/b');
  assert.equal(next.status, 200);
  assert.equal(next.body.title, 'cookie: none');
  assert.ok(!JSON.stringify(next.body.cookies ?? []).includes('visitor-A'), `visitor A's cookie leaked: ${JSON.stringify(next.body.cookies)}`);
  const peek = await get('/peek');
  assert.equal(peek.status, 200);
  assert.equal(peek.body.title, 'token: none');
});
