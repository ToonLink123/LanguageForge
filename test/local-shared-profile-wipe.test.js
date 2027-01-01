import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { rm, writeFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { after, before, test } from 'node:test';
import { findBrowser } from '../lib/core.js';
import { listen } from './helpers.js';

// On the local server each capture normally gets a private browser profile. When
// Chrome refuses to make one, the fallback is the shared profile, which must be
// wiped after the capture's pages close just as on Vercel.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..').replace(/\\/g, '/');

let site;
let child;
let appPort;
let sitePort;
let faultFile;
let err = '';

before(async () => {
  site = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    if (req.url === '/set') return res.end('<!doctype html><title>set</title><script>localStorage.token = "visitor-A"</script>set');
    if (req.url === '/peek') return res.end('<!doctype html><title>peek</title><script>document.title = "token: " + (localStorage.token ?? "none")</script>peek');
    res.end('<!doctype html><title>page</title>page');
  });
  sitePort = await listen(site);
  const probe = net.createServer();
  appPort = await listen(probe);
  await new Promise((r) => probe.close(r));
  const entry = ROOT + '/node_modules/puppeteer-core/';
  faultFile = path.join(os.tmpdir(), `lf-refuse-profiles-${process.pid}.mjs`);
  await writeFile(faultFile, `
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
const dir = ${JSON.stringify(entry)};
const exp = JSON.parse(readFileSync(dir + 'package.json', 'utf8')).exports['.'];
const file = typeof exp === 'string' ? exp : typeof exp.import === 'string' ? exp.import : exp.import?.default ?? exp.default;
const { default: puppeteer } = await import(pathToFileURL(dir + file).href);
const launch = puppeteer.launch.bind(puppeteer);
puppeteer.launch = async (o) => {
  const b = await launch(o);
  b.createBrowserContext = async () => { throw new Error('refused'); };
  return b;
};
`);
  child = spawn(process.execPath, ['--import', pathToFileURL(faultFile).href, 'server.js'], {
    cwd: ROOT,
    env: { ...process.env, ALLOW_PRIVATE: '1', HOST: '127.0.0.1', PORT: String(appPort), MAX_CONCURRENT: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  const end = Date.now() + 15_000;
  while (!out && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
  assert.ok(out, `the server started: ${err}`);
});

after(async () => {
  try { child?.kill(); } catch {}
  try { site?.closeAllConnections(); site?.close(); } catch {}
  if (faultFile) await rm(faultFile, { force: true }).catch(() => {});
});

const capture = async (url) => {
  const r = await fetch(`http://127.0.0.1:${appPort}/api/capture?width=400&scale=1&url=${encodeURIComponent(url)}`);
  return { status: r.status, body: await r.json() };
};

test('the local server wipes the shared profile when Chrome refuses a private one', { skip: !findBrowser() && 'no browser', timeout: 90_000 }, async () => {
  const base = `http://127.0.0.1:${sitePort}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    const first = await capture(`${base}/set`);
    assert.equal(first.status, 200, `first capture: ${JSON.stringify(first.body)}`);
    const next = await capture(`${base}/peek`);
    assert.equal(next.status, 200);
    assert.equal(next.body.title, 'token: none', `attempt ${attempt}: the next capture saw visitor A's localStorage`);
  }
});
