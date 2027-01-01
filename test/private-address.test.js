import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { once } from 'node:events';
import { after, before, test } from 'node:test';
import { guardPort } from '../lib/core.js';
import { handshake, listen, startApp } from './helpers.js';

let hits = 0;
let seen;
const site = http.createServer((req, res) => { hits++; res.end('private'); });
site.on('upgrade', (req, socket, head) => { // accepts, then echoes raw bytes
  hits++;
  seen = req;
  socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSet-Cookie: a=1; Domain=site.test; Path=/\r\n\r\n');
  socket.write(head);
  socket.pipe(socket);
  socket.on('error', () => {});
});
let port;
let guarded;
let open;
before(async () => {
  port = await listen(site);
  [guarded, open] = await Promise.all([startApp(), startApp({ ALLOW_PRIVATE: '1' })]);
});
after(() => {
  guarded.stop();
  open.stop();
  site.closeAllConnections();
  site.close();
});

const PRIVATE = ['127.0.0.1', 'localhost', '127.1', '2130706433', '0x7f.1', '[::1]', '[::ffff:127.0.0.1]', '[64:ff9b::7f00:1]'];

test('Live mode refuses private addresses, for pages and for WebSockets', async () => {
  hits = 0;
  for (const host of PRIVATE) {
    const page = await fetch(`http://localhost:${guarded.port}/p/http/${host}:${port}/`);
    assert.equal(page.status, 403, `page ${host}`);
    assert.equal((await handshake(guarded.port, `/p/http/${host}:${port}/`)).status, 403, `socket ${host}`);
  }
  assert.equal(hits, 0);
});

test('the capture browser\'s connections refuse private addresses', async () => {
  hits = 0;
  const v6 = (groups) => Buffer.concat([Buffer.from([4]), Buffer.from(groups, 'hex')]);
  const name = (s) => Buffer.concat([Buffer.from([3, s.length]), Buffer.from(s)]);
  const targets = {
    '127.0.0.1': Buffer.from([1, 127, 0, 0, 1]), '192.168.0.1': Buffer.from([1, 192, 168, 0, 1]),
    '::1': v6('00000000000000000000000000000001'), '::ffff:127.0.0.1': v6('00000000000000000000ffff7f000001'),
    localhost: name('localhost'),
  };
  for (const [label, address] of Object.entries(targets)) {
    const s = net.connect(await guardPort(), '127.0.0.1');
    s.write(Buffer.from([5, 1, 0]));
    assert.deepEqual([...(await once(s, 'data'))[0]], [5, 0]);
    s.write(Buffer.concat([Buffer.from([5, 1, 0]), address, Buffer.from([port >> 8, port & 255])]));
    assert.equal((await once(s, 'data'))[0][1], 2, label); // 2 = not allowed
    s.destroy();
  }
  assert.equal(hits, 0);
});

test('a live page\'s WebSocket reaches the site as if opened there', async () => {
  const path = `/p/http/127.0.0.1:${port}/chat?x=1&__lens_origin=${encodeURIComponent('https://site.test')}`;
  const { status, headers, socket } = await handshake(open.port, path, { cookie: 'other=2; lens_live_sid=1', 'sec-websocket-protocol': 'v1' });
  assert.equal(status, 101);
  assert.equal(seen.url, '/chat?x=1');
  assert.equal(seen.headers.origin, 'https://site.test');
  assert.equal(seen.headers.host, `127.0.0.1:${port}`);
  assert.equal(seen.headers.cookie, 'sid=1');
  assert.equal(seen.headers['sec-websocket-protocol'], 'v1');
  assert.deepEqual(headers['set-cookie'], [`lens_live_a=1; Path=/p/http/127.0.0.1:${port}/`]);
  socket.write('ping');
  assert.equal(String((await once(socket, 'data'))[0]), 'ping');
  socket.destroy();
});

test('other websites can\'t open WebSockets through the app', async () => {
  const path = `/p/http/127.0.0.1:${port}/`;
  assert.equal((await handshake(open.port, path, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await handshake(open.port, path, { origin: '' })).status, 403);
  assert.equal((await handshake(open.port, '/elsewhere')).status, 404);
});
