import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import { findBrowser } from '../lib/core.js';
import { listen } from './helpers.js';

// Shared Vercel profile limits: a wipe that runs past its time limit must not
// clear the next visitor's capture, and Stop while the first page is opening
// must still wipe the profile once that page closes.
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const dir = process.env.FN_ROOT + '/node_modules/puppeteer-core/';
const exp = JSON.parse(readFileSync(dir + 'package.json', 'utf8')).exports['.'];
const entry = typeof exp === 'string' ? exp : typeof exp.import === 'string' ? exp.import : exp.import?.default ?? exp.default;
const { default: puppeteer } = await import(pathToFileURL(dir + entry).href);
let launched;
const launch = puppeteer.launch.bind(puppeteer);
puppeteer.launch = async (o) => {
  const b = await launch(o);
  launched = b;
  const np = b.newPage.bind(b);
  b.newPage = async (...a) => {
    if (process.env.OPEN_MS) await sleep(Number(process.env.OPEN_MS));
    const p = await np(...a);
    const cs = p.createCDPSession.bind(p);
    p.createCDPSession = async () => {
      const s = await cs();
      const send = s.send.bind(s);
      s.send = async (m, params) => {
        if (m === 'Storage.clearDataForOrigin' && process.env.CLEAR_MS) await sleep(Number(process.env.CLEAR_MS));
        return send(m, params);
      };
      return s;
    };
    return p;
  };
  return b;
};
const { default: handler } = await import(pathToFileURL(process.env.FN_ROOT + '/api/capture.js').href);
const { closeBrowser } = await import(pathToFileURL(process.env.FN_ROOT + '/lib/core.js').href);
const server = http.createServer(async (req, res) => {
  if (req.url === '/__cookies') {
    for (let i = 0; i < 100 && !launched; i++) await sleep(50);
    const cdp = await launched.target().createCDPSession();
    const { cookies } = await cdp.send('Storage.getCookies');
    await cdp.detach();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(cookies));
    return;
  }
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

let shopPort;
const shopServer = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const send = (title, body = '') => {
    if (res.destroyed) return;
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<!doctype html><html lang="en"><title>${title}</title><body>${body}</body></html>`);
  };
  if (u.pathname === '/many') {
    const n = Number(u.searchParams.get('n'));
    const port = (req.headers.host ?? '').split(':')[1];
    const frames = Array.from({ length: n }, (_, i) => `<iframe src="http://m${i}.localhost:${port}/set"></iframe>`).join('');
    return send('many', frames);
  }
  if (u.pathname === '/set') return send('set', '<script>localStorage.token = "visitor-A"</script>');
  if (u.pathname === '/mine') {
    return send('mine', `<script>
      localStorage.token = "visitor-B";
      document.cookie = "own=visitor-B; path=/";
      let lost = "";
      const t0 = Date.now();
      setInterval(() => {
        if (!lost && (localStorage.token !== "visitor-B" || !/own=visitor-B/.test(document.cookie) || !/login=visitor-B/.test(document.cookie))) {
          lost = "LOST after " + (Date.now() - t0) + " ms";
        }
        document.title = lost || "kept";
      }, 20);
    </script><img src="/hold?ms=6000">`);
  }
  if (u.pathname === '/hold') return void setTimeout(() => { if (!res.destroyed) { res.writeHead(404); res.end(); } }, Number(u.searchParams.get('ms') ?? 6000));
  send(u.pathname.slice(1));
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
let fnUrl;
let err = '';

before(async () => {
  shopPort = await listen(shopServer);
  const probe = net.createServer();
  const fnPort = await listen(probe);
  await new Promise((r) => probe.close(r));
  fnUrl = `http://127.0.0.1:${fnPort}`;
  fnChild = spawn(process.execPath, ['--input-type=module', '-e', RUNNER], {
    cwd: ROOT,
    env: { ...process.env, ALLOW_PRIVATE: '1', VERCEL: '1', STUB_CHROME: findBrowser(), FN_ROOT: ROOT, PORT: String(fnPort), CLEAR_MS: '250', OPEN_MS: '400' },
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
  shopServer.closeAllConnections();
  shopServer.close();
});

const postCapture = (url, body = {}, signal) => fetch(`${fnUrl}/api/capture`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ width: 400, scale: 1, raw: true, url, ...body }),
  signal,
}).then(async (r) => ({ status: r.status, body: await r.json() }));
const getCapture = (url) => fetch(`${fnUrl}/api/capture?width=400&scale=1&raw=1&url=${encodeURIComponent(url)}`)
  .then(async (r) => ({ status: r.status, body: await r.json() }));

test('a wipe that runs past its time limit does not clear the next visitor\'s capture', { skip: !findBrowser() && 'no browser', timeout: 120_000 }, async () => {
  const site = `http://127.0.0.1:${shopPort}`;
  assert.equal((await getCapture(`${site}/warm`)).status, 200);
  const first = await getCapture(`${site}/many?n=30`);
  assert.equal(first.status, 200, `visitor A's capture: ${JSON.stringify(first.body)}`);
  const next = await postCapture(`http://m29.localhost:${shopPort}/mine`, {
    cookies: [{ name: 'login', value: 'visitor-B', domain: 'm29.localhost', path: '/' }],
  });
  assert.equal(next.status, 200, `visitor B's capture: ${JSON.stringify(next.body)}`);
  assert.match(next.body.title, /^kept\b/, `visitor A's leftover wipe disturbed visitor B: ${next.body.title}`);
});

test('Stop while the first page is opening still wipes the shared profile', { skip: !findBrowser() && 'no browser', timeout: 90_000 }, async () => {
  const target = `http://127.0.0.1:${shopPort}/warm`;
  const ac = new AbortController();
  const stopped = postCapture(target, {
    cookies: [{ name: 'login', value: 'visitor-A', domain: '127.0.0.1', path: '/' }],
  }, ac.signal).catch(() => null);
  await new Promise((r) => setTimeout(r, 100));
  ac.abort();
  await stopped;
  await new Promise((r) => setTimeout(r, 800)); // the delayed first page has been opened and given its cookies
  const cleared = await waitFor(async () => {
    const cookies = await fetch(`${fnUrl}/__cookies`).then((r) => r.json()).catch(() => null);
    return Array.isArray(cookies) && !cookies.some((c) => c.value === 'visitor-A');
  }, 3000, 100);
  assert.ok(cleared, 'visitor A\'s login cookie stayed in the shared profile after Stop during opening');
});
