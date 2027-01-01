import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { after, before, test } from 'node:test';
import { findBrowser } from '../lib/core.js';
import { listen } from './helpers.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..').replace(/\\/g, '/');

const waitFor = async (fn, ms = 20_000, step = 50) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, step));
  }
  return !!(await fn());
};

let sitePort;
const hits = [];
const html = (title, body = '') => `<!doctype html><title>${title}</title>${body}`;
const site = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  hits.push(u.pathname + u.search);
  const send = (title, body = '', extra = {}) => {
    if (res.destroyed) return;
    res.writeHead(200, { 'content-type': 'text/html', ...extra });
    res.end(html(title, body));
  };
  if (u.pathname === '/slow') return void setTimeout(() => send('slow'), 20_000).unref();
  if (u.pathname === '/delayed') {
    return void setTimeout(() => send(`cookie: ${req.headers.cookie ?? 'none'}`), 8000).unref();
  }
  send(u.pathname.slice(1));
});

before(async () => { sitePort = await listen(site); });
after(() => { site.closeAllConnections(); site.close(); });

const runChild = async (args, env, script = null) => {
  const child = spawn(process.execPath, args, {
    cwd: ROOT,
    env: { ...process.env, ALLOW_PRIVATE: '1', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  assert.ok(await waitFor(() => out.includes(script?.ready ?? 'running at'), 15_000), `child started: ${err}`);
  return { child, out: () => out, err: () => err };
};

test('two stopped captures let a hung browser be replaced for the next visitor', { skip: (process.platform !== 'win32' || !findBrowser()) && 'needs Windows Chrome', timeout: 120_000 }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'lens-retire-'));
  const preload = path.join(dir, 'print-pid.mjs');
  await writeFile(preload, `
import { pathToFileURL } from 'node:url';
import { readFileSync } from 'node:fs';
const dir = process.env.LMF_ROOT + '/node_modules/puppeteer-core/';
const exp = JSON.parse(readFileSync(dir + 'package.json', 'utf8')).exports['.'];
const entry = typeof exp === 'string' ? exp : typeof exp.import === 'string' ? exp.import : exp.import?.default ?? exp.default;
const { default: puppeteer } = await import(pathToFileURL(dir + entry).href);
const launch = puppeteer.launch.bind(puppeteer);
puppeteer.launch = async (o) => {
  const b = await launch(o);
  console.log('BROWSER_PID ' + b.process().pid);
  return b;
};
`);
  const probe = net.createServer();
  const port = await listen(probe);
  await new Promise((r) => probe.close(r));
  const child = await runChild(['--import', pathToFileURL(preload).href, 'server.js'], { LMF_ROOT: ROOT, HOST: '127.0.0.1', PORT: String(port), MAX_CONCURRENT: '2' });
  let browserPid = 0;
  const ps = (op, id) => {
    const code = `Add-Type -Namespace N -Name T -MemberDefinition '[DllImport("ntdll.dll")] public static extern int NtSuspendProcess(IntPtr h); [DllImport("ntdll.dll")] public static extern int NtResumeProcess(IntPtr h);'; $p = Get-Process -Id ${id}; [N.T]::Nt${op}Process($p.Handle)`;
    execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', code], { stdio: 'ignore' });
  };
  try {
    const url = (p) => `http://localhost:${port}/api/capture?width=400&scale=1&url=${encodeURIComponent(`http://127.0.0.1:${sitePort}${p}`)}`;
    assert.equal((await fetch(url('/warm'))).status, 200);
    browserPid = Number(child.out().match(/BROWSER_PID (\d+)/)?.[1]);
    assert.ok(browserPid > 0);
    const [a, b] = [new AbortController(), new AbortController()];
    const pA = fetch(url('/slow?t=A'), { signal: a.signal }).catch(() => null);
    const pB = fetch(url('/slow?t=B'), { signal: b.signal }).catch(() => null);
    assert.ok(await waitFor(() => hits.includes('/slow?t=A') && hits.includes('/slow?t=B'), 15_000), `both captures started: ${child.err()}`);
    await new Promise((r) => setTimeout(r, 300));
    ps('Suspend', browserPid);
    a.abort();
    b.abort();
    await Promise.all([pA, pB]);
    const cap = new AbortController();
    const timer = setTimeout(() => cap.abort(), 25_000);
    const next = await fetch(url('/quick?t=C'), { signal: cap.signal }).then(async (r) => ({ status: r.status, body: await r.json() }), () => null);
    clearTimeout(timer);
    assert.equal(next?.status, 200);
    assert.equal(next.body.title, 'quick');
  } finally {
    try { if (browserPid) ps('Resume', browserPid); } catch {}
    try { execFileSync('taskkill', ['/T', '/F', '/PID', String(child.child.pid)], { stdio: 'ignore' }); } catch {}
    try { child.child.kill(); } catch {}
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test('a late page setup from a stopped capture does not clear the next visitor\'s login', { skip: !findBrowser() && 'no browser', timeout: 120_000 }, async () => {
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
let slowNext = false;
const launch = puppeteer.launch.bind(puppeteer);
puppeteer.launch = async (o) => {
  const b = await launch(o);
  const np = b.newPage.bind(b);
  b.newPage = async (...a) => {
    const p = await np(...a);
    if (slowNext) {
      slowNext = false;
      const su = p.setUserAgent.bind(p);
      p.setUserAgent = async (...x) => { await sleep(Number(process.env.SLOW_SETUP)); return su(...x); };
    }
    return p;
  };
  return b;
};
const { default: handler } = await import(pathToFileURL(process.env.FN_ROOT + '/api/capture.js').href);
const { closeBrowser } = await import(pathToFileURL(process.env.FN_ROOT + '/lib/core.js').href);
const server = http.createServer(async (req, res) => {
  if (req.url === '/__arm') { slowNext = true; res.writeHead(200).end('ok'); return; }
  if (req.url === '/__shutdown') { await closeBrowser(); res.writeHead(200).end('bye'); setTimeout(() => process.exit(0), 50); return; }
  await handler(req, res);
});
server.listen(Number(process.env.PORT), '127.0.0.1', () => console.log('ready'));
`;
  const probe = net.createServer();
  const port = await listen(probe);
  await new Promise((r) => probe.close(r));
  const base = `http://127.0.0.1:${port}`;
  const child = await runChild(['--input-type=module', '-e', RUNNER], {
    VERCEL: '1', STUB_CHROME: findBrowser(), FN_ROOT: ROOT, PORT: String(port), SLOW_SETUP: '20000',
  }, { ready: 'ready' });
  try {
    const get = (p) => fetch(`${base}/api/capture?width=400&scale=1&url=${encodeURIComponent(`http://127.0.0.1:${sitePort}${p}`)}`)
      .then(async (r) => ({ status: r.status, body: await r.json() }));
    const post = (p, signal, body) => fetch(`${base}/api/capture`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ width: 400, scale: 1, raw: true, url: `http://127.0.0.1:${sitePort}${p}`, ...body }),
      signal,
    }).then(async (r) => ({ status: r.status, body: await r.json() }), () => null);
    assert.equal((await get('/warm')).status, 200);
    assert.equal((await fetch(`${base}/__arm`)).status, 200);
    const ac = new AbortController();
    const stopped = post('/quick?t=A', ac.signal, {});
    await new Promise((r) => setTimeout(r, 800));
    ac.abort();
    await stopped;
    const cookies = [{ name: 'login', value: 'visitor-B', domain: '127.0.0.1', path: '/' }];
    const next = await post('/delayed', undefined, { cookies });
    assert.equal(next.status, 200);
    assert.ok(JSON.stringify(next.body.cookies ?? []).includes('visitor-B'), `visitor B lost their login: ${JSON.stringify(next.body.cookies)}`);
  } finally {
    try { await fetch(`${base}/__shutdown`); } catch {}
    await waitFor(() => child.child.exitCode !== null, 3000);
    try { child.child.kill(); } catch {}
  }
});
