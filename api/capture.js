// Vercel function: GET /api/capture — renders a page (or fetches a manga chapter)
// and returns its images. See lib/core.js.
import { BASE_HEADERS, captureManifest, errorResponse } from '../lib/core.js';

export default async function handler(req, res) {
  let status = 200;
  let body;
  try {
    body = await captureManifest(new URL(req.url, 'http://localhost').searchParams);
  } catch (e) {
    ({ status, body } = errorResponse(e));
  }
  res.writeHead(status, { ...BASE_HEADERS, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}
