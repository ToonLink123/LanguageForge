// Vercel function: GET /api/config — what this deployment supports.
// Live mode (the rewriting proxy in lib/proxy.js) is self-hosted only: Vercel's
// fair-use guidelines list proxies as never allowed.
import { BASE_HEADERS } from '../lib/core.js';

export default function handler(req, res) {
  res.writeHead(200, { ...BASE_HEADERS, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify({ proxy: false, reason: 'vercel' }));
}
