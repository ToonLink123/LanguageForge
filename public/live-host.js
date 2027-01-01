// Live mode, the app's side: the frame on the Live origin, and the answers to what its page
// (live-page.js) asks for. The site shares that page's origin and can speak in its name, so
// every message is checked here and only plain data goes back.
import { findBubbles, planTiles, readTile, translateText } from './pipeline.js';
import { layoutGroup } from './paint.js';

const MAX_ASKS = 64; // questions open at once; the page itself never has more than a handful
const MAX_TEXT = 20_000;
const MAX_PIXELS = 100e6; // per picture, as in engine.js
const MAX_HELD = 300e6; // pixels of all pictures held; beyond that the oldest goes
const UP_WAIT = 6000; // ms for the frame's page to start
const OPEN_WAIT = 1500; // ms for it to react to a new address
// An endless script hangs the process of the whole Live origin. Chrome ends that process 8 to 10 s
// after its last frame is gone, and a new frame any sooner joins it and hangs as well.
const REST = 12_000;

// Everything a site may need except leaving the frame: allow-top-navigation is left out on purpose.
const SANDBOX = 'allow-scripts allow-same-origin allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads allow-pointer-lock allow-orientation-lock allow-presentation';
const ALLOW = 'autoplay; clipboard-write; encrypted-media; fullscreen; gamepad; picture-in-picture; screen-wake-lock; web-share';

const isId = (v) => Number.isSafeInteger(v) && v >= 0;
const text = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
const address = (v) => { try { return /^https?:$/.test(new URL(v).protocol) ? text(v, 8192) : null; } catch { return null; } };
const count = (v) => (Number.isFinite(v) && v >= 0 ? v : 0);

/**
 * The Live frame in `box`. Calls on.page(page) when the site shows a new page, on.state(state) while
 * a pass runs, on.error(e) when reading fails, on.hung() while a page that hangs is being
 * replaced, on.down() when the frame doesn't start.
 */
export function createLiveFrame(box, on) {
  let origin = '';
  let frame = null;
  let port = null;
  let pass = null; // { run, job, images, asks, held }
  let wanted = ''; // the address to open once the page is up
  let timer = 0;

  function build(again = false) {
    drop();
    frame = document.createElement('iframe');
    frame.id = 'liveFrame';
    frame.className = 'live-frame';
    frame.title = 'Live page';
    frame.setAttribute('sandbox', SANDBOX);
    frame.setAttribute('allow', ALLOW);
    frame.src = `${origin}/live.html`;
    box.append(frame);
    wait(again ? UP_WAIT * 3 : UP_WAIT, again ? on.down : rest);
  }
  function rest() {
    drop();
    on.hung();
    wait(REST, () => build(true));
  }
  function wait(ms, then) { clearTimeout(timer); timer = setTimeout(then, ms); }

  function drop() {
    clearTimeout(timer);
    endPass();
    port?.close();
    port = null;
    frame?.remove(); // also ends a page that hangs
    frame = null;
  }

  function endPass() {
    if (!pass) return;
    for (const image of pass.images.values()) image.pg.img.close();
    pass = null;
  }

  addEventListener('message', (e) => {
    if (!frame || e.source !== frame.contentWindow || e.origin !== origin || e.data?.type !== 'lens-live-up') return;
    endPass();
    port?.close();
    const channel = new MessageChannel();
    port = channel.port1;
    port.onmessage = (m) => { try { onMessage(m.data); } catch (err) { console.warn('Bad message from Live', err); } };
    frame.contentWindow.postMessage({ type: 'lens-live' }, origin, [channel.port2]);
    send();
  });

  function send() {
    port.postMessage({ type: 'open', url: wanted });
    wait(OPEN_WAIT, rest);
  }

  function onMessage(d) {
    if (!d || typeof d !== 'object') return;
    if (d.type === 'opening') return clearTimeout(timer);
    if (d.type === 'address') return on.address(address(d.url), text(d.title, 300), text(d.lang, 40));
    if (d.type === 'page' && isId(d.page)) {
      endPass();
      return on.page({ page: d.page, left: !!d.left, url: address(d.url), title: text(d.title, 300), lang: text(d.lang, 40), still: !!d.still, botCheck: !!d.botCheck });
    }
    if (!pass || d.run !== pass.run) return d.type === 'drop' ? forget(d.image) : undefined;
    if (d.type === 'state') return on.state({ reading: !!d.reading, translating: !!d.translating, blocks: count(d.blocks), done: count(d.done), total: count(d.total) });
    if (d.type === 'ask' && isId(d.id)) answer(pass, d);
  }

  function forget(id) {
    const image = pass?.images.get(id);
    if (!image) return;
    pass.images.delete(id);
    pass.held -= image.pg.w * image.pg.h;
    image.pg.img.close();
  }

  async function answer(p, d) {
    let value = null;
    if (p.asks >= MAX_ASKS) { d.bitmap?.close?.(); return port?.postMessage({ type: 'answer', id: d.id, value }); }
    p.asks++;
    try {
      value = await ASKS[d.what]?.(p, d) ?? null;
    } catch (e) {
      if (d.what === 'read') value = []; // nothing to show; null would have the page ask again
      if (p === pass) { console.error(e); on.error(e); }
    }
    p.asks--;
    if (p === pass) port?.postMessage({ type: 'answer', id: d.id, value });
  }

  const tileOf = (p, d) => p.images.get(d.image)?.tiles[d.tile];
  const ASKS = {
    /** A picture -> the tiles to read it in. */
    async image(p, d) {
      const img = d.bitmap;
      if (!(img instanceof ImageBitmap) || !isId(d.image) || p.images.has(d.image)) return null;
      const { width: w, height: h } = img;
      if (!w || !h || w * h > MAX_PIXELS) { img.close(); return null; }
      const pg = { img, w, h, k: Math.max(1, w / 1000), bubbles: null };
      const image = { pg, tiles: [] };
      p.images.set(d.image, image);
      p.held += w * h;
      for (const id of p.images.keys()) { if (p.held <= MAX_HELD || id === d.image) break; forget(id); }
      if (!d.banner) pg.bubbles = await findBubbles(img); // in a banner, big white letters would pass for speech bubbles
      if (p !== pass) return null;
      image.tiles = planTiles(pg.bubbles, h, pg.k, true).map((t) => ({ ...t, plans: null }));
      return image.tiles.map(({ y, h: height }) => ({ y, h: height }));
    },
    /** One tile -> what to cover, per text block. */
    async read(p, d) {
      const t = tileOf(p, d);
      if (!t || t.plans) return null;
      t.plans = [];
      t.plans = await readTile(p.job, p.images.get(d.image).pg, t);
      return t.plans.map(({ masks, bg, fg, text: title }) => ({ masks, bg, fg, text: title }));
    },
    /** One of those blocks -> its translation, laid out; null when it needs none. */
    async letter(p, d) {
      const plan = tileOf(p, d)?.plans?.[d.group];
      if (!plan) return null;
      let out = '';
      try { out = await translateText(p.job, plan.text); } catch (e) { console.warn('Translation failed for block:', plan.text, e); }
      return out ? layoutGroup(plan, out, p.job.tgt) : null;
    },
    /** Text of the page -> its translation. */
    text: (p, d) => (typeof d.text === 'string' && d.text.length <= MAX_TEXT ? translateText(p.job, d.text) : null),
  };

  return {
    get showing() { return !!frame; },
    open(liveOrigin, url) {
      wanted = url;
      origin = liveOrigin;
      if (port && frame) { endPass(); send(); } else build();
    },
    /** Starts translating a page reported by on.page. job = { translator, ocr, detect, memo, src, tgt, sparse, stale }. */
    start(run, page, job, { every, original, ahead }) {
      endPass();
      pass = { run, job, images: new Map(), asks: 0, held: 0 };
      port?.postMessage({ type: 'start', run, page, src: job.src, tgt: job.tgt, every, original, ahead });
    },
    stop() { endPass(); port?.postMessage({ type: 'stop' }); },
    set(options) { port?.postMessage({ type: 'set', ...options }); },
    close: drop,
  };
}
