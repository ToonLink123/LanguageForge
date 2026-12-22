// Vercel function: GET /api/img?u= — an image served same-origin so the browser may
// read its pixels. MangaDex hosts always; any other public raster image only for the
// app's own frame (header x-lens-engine: 1), within size limits, unless IMG_FALLBACK=0.
// Private addresses are refused on every hop; no cookies or Referer are passed on.
import { BASE_HEADERS, errorResponse, proxyImage } from '../lib/core.js';

export default async function handler(req, res) {
  try {
    const { type, buf, headers } = await proxyImage(new URL(req.url, 'http://localhost').searchParams, req);
    res.writeHead(200, { ...BASE_HEADERS, 'content-type': type, 'cache-control': 'public, max-age=86400, s-maxage=86400', ...headers });
    res.end(buf);
  } catch (e) {
    const { status, body } = errorResponse(e);
    res.writeHead(status, { ...BASE_HEADERS, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  }
}
