import { spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import { once } from 'node:events';

export async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

/** Starts server.js on a free port; returns { port, live, stop }. */
export async function startApp(env = {}) {
  const probe = net.createServer();
  const port = Number(env.PORT) || await listen(probe);
  if (!env.PORT) await new Promise((r) => probe.close(r));
  const child = spawn(process.execPath, ['server.js'], {
    cwd: new URL('..', import.meta.url),
    env: { ...process.env, ALLOW_PRIVATE: '', HOST: '127.0.0.1', PORT: String(port), ...env },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await once(child.stdout, 'data');
  const { live } = await (await fetch(`http://localhost:${port}/api/config`)).json();
  return { port, live: Number(new URL(live ?? 'http://x:0').port), stop: () => child.kill() };
}

/** Sends a WebSocket handshake; resolves { status, headers, socket, head }. */
export function handshake(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, agent: false, headers: {
      host: `localhost:${port}`, origin: `http://localhost:${port}`,
      connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', ...headers,
    } });
    req.on('upgrade', (res, socket, head) => resolve({ status: res.statusCode, headers: res.headers, socket, head }));
    req.on('response', (res) => { res.resume(); resolve({ status: res.statusCode, headers: res.headers }); });
    req.on('error', reject);
    req.end();
  });
}
