// Vercel function: GET /api/img?u= — MangaDex page images, served same-origin so
// the browser may read their pixels. Only MangaDex image hosts are allowed.
import { BASE_HEADERS, errorResponse, proxyImage } from '../lib/core.js';

export default async function handler(req, res) {
  try {
    const { type, buf } = await proxyImage(new URL(req.url, 'http://localhost').searchParams);
    res.writeHead(200, { ...BASE_HEADERS, 'content-type': type, 'cache-control': 'public, max-age=86400, s-maxage=86400' });
    res.end(buf);
  } catch (e) {
    const { status, body } = errorResponse(e);
    res.writeHead(status, { ...BASE_HEADERS, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  }
}
