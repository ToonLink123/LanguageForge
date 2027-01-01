// Vercel function: /api/capture — renders a page (or fetches a manga chapter) and
// returns its images. GET for a plain capture; POST JSON for interactive sessions
// (cookies + clicks). See lib/core.js.
import { BASE_HEADERS, HttpError, captureManifest, errorResponse } from '../lib/core.js';

async function readJson(req) {
  if (req.method !== 'POST') return null;
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) return req.body; // parsed by Vercel
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > 1_000_000) throw new HttpError(413, 'Request too large');
    chunks.push(c);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null'); } catch { throw new HttpError(400, 'Bad JSON body'); }
}

export default async function handler(req, res) {
  // The visitor may disconnect before the capture ends: Vercel's cancellation signal
  // (when enabled in vercel.json) or the response closing stops the capture instead
  // of letting it run to the time limit.
  const ac = new AbortController();
  const abort = () => { if (!ac.signal.aborted) ac.abort(); };
  if (req.signal?.aborted) abort();
  else req.signal?.addEventListener?.('abort', abort, { once: true });
  const gone = () => { if (!res.writableEnded) abort(); };
  res.on('close', gone);
  let status = 200;
  let body;
  try {
    if (req.method !== 'GET' && req.method !== 'POST') throw new HttpError(405, 'Method not allowed');
    body = await captureManifest(new URL(req.url, 'http://localhost').searchParams, await readJson(req), ac.signal);
  } catch (e) {
    ({ status, body } = errorResponse(e));
  } finally {
    res.off('close', gone);
    req.signal?.removeEventListener?.('abort', abort);
  }
  if (res.destroyed) return;
  res.writeHead(status, { ...BASE_HEADERS, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}
