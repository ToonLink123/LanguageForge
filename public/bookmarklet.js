// Lens bookmarklet, page side. Loaded by the tiny javascript: loader (bookmarklet-link.js)
// into whatever page the visitor is reading. It finds the large images, gets their
// bytes in the visitor's own browser, hands them to the app's engine frame (OCR and
// translation run there, on the device) and paints the answer over the images.
// No imports: this is a classic script. Everything it adds lives in one shadow root
// and is built with createElement / textContent / CSSOM only, so a strict
// Content-Security-Policy cannot break it.
(() => {
  const script = document.currentScript;
  if (!script || window.__lens) return;
  const ORIGIN = new URL(script.src).origin;
  script.remove();

  const MIN_NATURAL = 300; // px, natural size of an image worth reading
  const MIN_SHOWN = 150; // px, size on screen
  const MAX_BYTES = 40e6;
  const ENGINE_WAIT = 20000; // ms until we say the frame is blocked
  const SILENCE = 120000; // ms of silence from a running job
  const FONT = 'system-ui,-apple-system,"Segoe UI",Roboto,"Noto Sans","Hiragino Sans","Yu Gothic UI","Microsoft YaHei","Malgun Gothic",sans-serif';

  const abort = new AbortController();
  let closed = false;
  let port = null;
  let ready = false;
  let fatal = ''; // a message that stops everything (frame blocked, engine failed)
  let src = '';
  let tgt = '';
  let seq = 0;
  let active = null; // the entry being processed
  let cur = null; // { id, resolve, via } the engine job in flight
  let watchdog = 0;
  let progress = null;
  let notice = '';
  let phase = '';
  let stripOpen = false;
  let engineAltered = false;
  let showingOriginal = false;
  const counts = { page: 0, server: 0, unreadable: 0, botCheck: 0, tooBig: 0 };
  let translated = 0;
  const entries = new Map(); // element -> entry
  const hostWay = new Map(); // image host -> the way that worked
  const hostFailed = new Map(); // image host -> ways that failed for it

  // ---------- one shadow root for everything ----------
  const host = document.createElement('div');
  host.style.cssText = 'all:initial!important;display:block!important;position:absolute!important;left:0!important;top:0!important;width:0!important;height:0!important;margin:0!important;padding:0!important;border:0!important;overflow:visible!important;z-index:2147483647!important;pointer-events:none!important';
  const shadow = host.attachShadow({ mode: 'closed' });
  const RULES = [
    '.layers,.layer,.g{pointer-events:none}',
    '.g{display:contents}',
    '.layer{position:absolute;left:0;top:0;transform-origin:0 0}',
    '.pg{position:relative;contain:strict;pointer-events:none}',
    '.pg.busy{outline:2px dashed rgba(129,140,248,.9);outline-offset:-2px;background:rgba(99,102,241,.08)}',
    '.m{position:absolute;border-radius:2px}',
    '.b{position:absolute}',
    `.t{position:absolute;box-sizing:border-box;white-space:pre;overflow:hidden;text-overflow:ellipsis;font-family:${FONT}}`,
    `.pill{position:fixed;right:max(8px,env(safe-area-inset-right));bottom:max(8px,env(safe-area-inset-bottom));max-width:calc(100vw - 16px);box-sizing:border-box;display:flex;flex-direction:column;gap:6px;padding:8px;border-radius:14px;background:rgba(30,27,75,.96);color:#fff;font:13px/1.35 ${FONT};pointer-events:auto;box-shadow:0 4px 18px rgba(0,0,0,.4)}`,
    '.msg{margin:0;padding:0 2px;max-width:340px;overflow-wrap:anywhere}',
    '.row{display:flex;flex-wrap:wrap;gap:6px;align-items:center}',
    `.pill select,.pill button{min-height:40px;min-width:40px;box-sizing:border-box;max-width:100%;padding:0 10px;border:0;border-radius:10px;background:#312e81;color:#fff;font:16px ${FONT}}`,
    '.pill button.hot{background:#818cf8}',
  ];
  try {
    const sheet = new CSSStyleSheet();
    for (const r of RULES) sheet.insertRule(r);
    shadow.adoptedStyleSheets = [sheet];
  } catch {
    // No constructable stylesheets (Safari before 16.4): an empty <style> filled through CSSOM is not inline CSS.
    const style = document.createElement('style');
    shadow.append(style);
    for (const r of RULES) style.sheet.insertRule(r, style.sheet.cssRules.length);
  }

  const make = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  };
  const layersRoot = make('div', 'layers');
  const pill = make('div', 'pill');
  const msg = make('p', 'msg');
  msg.setAttribute('role', 'status');
  const row = make('div', 'row');
  const fromSel = make('select');
  const toSel = make('select');
  fromSel.setAttribute('aria-label', 'From');
  toSel.setAttribute('aria-label', 'To');
  const origBtn = make('button', '', 'Show original');
  const closeBtn = make('button', 'hot', 'Close');
  origBtn.type = closeBtn.type = 'button';
  row.append(fromSel, toSel, origBtn, closeBtn);
  pill.append(msg, row);
  const frame = document.createElement('iframe');
  shadow.append(layersRoot, pill, frame);
  document.documentElement.append(host);

  // ---------- the engine frame ----------
  // Tiny and nearly transparent, but rendered: browsers throttle hidden frames hard.
  function setFrame(strip) {
    frame.style.cssText = strip
      ? `position:fixed;left:max(8px,env(safe-area-inset-left));bottom:calc(max(8px,env(safe-area-inset-bottom)) + ${pill.offsetHeight + 16}px);width:min(380px,calc(100vw - 16px));height:104px;border:0;border-radius:12px;opacity:1;pointer-events:auto;box-shadow:0 4px 18px rgba(0,0,0,.4)`
      : 'position:fixed;left:0;bottom:0;width:4px;height:4px;border:0;opacity:.01;pointer-events:none';
  }
  frame.title = 'Lens translator';
  frame.tabIndex = -1;
  frame.setAttribute('aria-hidden', 'true');
  frame.setAttribute('allow', 'translator; language-detector; storage-access');
  frame.referrerPolicy = 'no-referrer'; // the app does not need to know which page this is
  setFrame(false);

  const startTimer = setTimeout(() => {
    if (!ready) stop('The translator could not load: this site blocks it, or the app is unreachable. You can paste a screenshot into the app instead.');
  }, ENGINE_WAIT);

  // A site's Content-Security-Policy refusing our frame is reported at once.
  const onCsp = (e) => {
    if (/^(frame|child)-src/.test(e.violatedDirective) && String(e.blockedURI).startsWith(ORIGIN)) {
      stop('This site blocks the translator frame. You can paste a screenshot into the app instead.');
    }
  };
  document.addEventListener('securitypolicyviolation', onCsp);

  // The engine announces itself; we answer once with our port (and the page's languages).
  const onWindowMessage = (e) => {
    if (e.source !== frame.contentWindow || e.origin !== ORIGIN || e.data?.type !== 'lens-engine-up' || port) return;
    const channel = new MessageChannel();
    port = channel.port1;
    port.onmessage = onEngine;
    frame.contentWindow.postMessage({ type: 'lens-hello', lang: document.documentElement.lang || '', nav: navigator.language || '' }, ORIGIN, [channel.port2]);
  };
  addEventListener('message', onWindowMessage);
  frame.src = `${ORIGIN}/engine.html`;

  function stop(text) {
    if (closed || ready) return;
    fatal = text;
    render();
  }

  // ---------- the pill ----------
  const mb = (n) => `${(n / 1e6).toFixed(n < 1e7 ? 1 : 0)} MB`;
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

  function looksLikeChallenge() {
    const t = document.title;
    return /just a moment|attention required|verify(ing)? you are (a )?human|checking your browser|security check|are you a robot/i.test(t)
      || !!document.querySelector('#challenge-form,#cf-challenge-running,#challenge-running,iframe[src*="challenges.cloudflare.com"],[name="cf-turnstile-response"],#px-captcha');
  }

  function render() {
    if (closed) return;
    const out = [];
    const known = entries.size;
    if (fatal) out.push(fatal);
    else if (!ready) out.push('Starting the translator…');
    else if (!src) out.push('Pick the language of the text under From.');
    else if (src === tgt) out.push('The page says it is in the same language as the target. If the images are in another language, pick it under From.');
    else if (stripOpen) out.push('Tap a button in the strip next to this box. If you do nothing it carries on by itself.');
    else if (progress) out.push(`${progress.label}${progress.total ? ` · ${mb(progress.loaded)} / ${mb(progress.total)}` : ''} · Close cancels`);
    else if (counts.botCheck) out.push('The image server asks for a bot check. Pass it in this browser, then run the bookmark again.');
    else if (!known) out.push(looksLikeChallenge()
      ? 'This looks like a bot-check page. Pass it, then run the bookmark again.'
      : 'No large images found yet. Scroll: images are picked up as they appear.');
    else out.push(`${plural(translated, 'image', 'images')} translated${active ? ` · ${phase || 'reading…'}` : ''}`);
    if (notice && !fatal && ready) out.push(notice);
    // How each image was got: from the page in this browser, through the app's server, or not at all.
    if (counts.page && (counts.server || counts.unreadable)) out.push(`${plural(counts.page, 'image', 'images')} read from this page`);
    if (counts.server) out.push(`${plural(counts.server, 'image', 'images')} came through the app's server (only the address was sent)`);
    if (counts.unreadable) out.push(`${plural(counts.unreadable, 'image', 'images')} could not be read (this site blocks it). Paste a screenshot into the app instead.`);
    if (counts.tooBig) out.push(`${plural(counts.tooBig, 'image is', 'images are')} too large for this device.`);
    if (engineAltered || canvasNoisy) out.push('Your browser alters canvas pixels (fingerprinting protection), so reading may fail.');
    msg.textContent = out.join(' · ');
  }

  fromSel.addEventListener('change', onLang);
  toSel.addEventListener('change', onLang);
  closeBtn.addEventListener('click', () => close());
  origBtn.addEventListener('click', () => {
    showingOriginal = !showingOriginal;
    layersRoot.style.display = showingOriginal ? 'none' : '';
    origBtn.textContent = showingOriginal ? 'Show translation' : 'Show original';
  });

  function fillLanguages(langs) {
    fromSel.replaceChildren(new Option('From…', ''));
    for (const [code, name, readable] of langs) {
      if (readable) fromSel.append(new Option(name, code));
      toSel.append(new Option(name, code));
    }
    fromSel.value = src;
    toSel.value = tgt;
  }

  function onLang() {
    src = fromSel.value;
    tgt = toSel.value;
    port?.postMessage({ type: 'prefs', src, tgt });
    // Everything is read again in the new languages.
    if (cur) {
      port.postMessage({ type: 'cancel', id: cur.id });
      cur.resolve({ code: 'cancel' });
      cur = null;
    }
    for (const e of entries.values()) reset(e);
    Object.assign(counts, { page: 0, server: 0, unreadable: 0, botCheck: 0, tooBig: 0 });
    translated = 0;
    fatal = '';
    render();
    pump();
  }

  // ---------- answers from the engine ----------
  const num = (v) => (Number.isFinite(v) ? v : 0);
  const px = (v) => `${num(v)}px`;
  const rgb = (c) => (Array.isArray(c) && c.length === 3 ? `rgb(${c.map((n) => num(n) | 0).join(',')})` : '#fff');

  function onEngine({ data: d }) {
    if (closed || !d || typeof d.type !== 'string') return;
    if (cur) armWatchdog();
    try {
      if (d.type === 'ready') return onReady(d);
      if (d.type === 'progress') {
        progress = { label: String(d.label).slice(0, 80), loaded: num(d.loaded), total: num(d.total) };
        return render();
      }
      if (d.type === 'phase') { progress = null; phase = String(d.text).slice(0, 60); return render(); }
      if (d.type === 'notice') { notice = String(d.text).slice(0, 200); return render(); }
      if (d.type === 'strip') {
        stripOpen = !!d.on;
        setFrame(stripOpen);
        return render();
      }
      if (!cur || d.id !== cur.id) return;
      if (d.type === 'start') {
        cur.via = d.via === 'server' ? 'server' : 'page';
        const e = active;
        if (e?.pg) { e.w = num(d.w); e.h = num(d.h); e.pg.style.width = px(e.w); e.pg.style.height = px(e.h); place(e); }
      } else if (d.type === 'blocks' && Array.isArray(d.blocks)) {
        progress = null;
        addBlocks(active, d.blocks);
      } else if (d.type === 'done') {
        cur.resolve({ done: true });
      } else if (d.type === 'error') {
        cur.resolve({ code: String(d.code), message: String(d.message ?? '').slice(0, 300) });
      }
    } catch (err) {
      console.warn('Lens: bad message from the engine', err);
    }
  }

  function onReady(d) {
    ready = true;
    fatal = ''; // a slow start that was reported as blocked has made it after all
    clearTimeout(startTimer);
    src = typeof d.src === 'string' ? d.src : '';
    tgt = typeof d.tgt === 'string' ? d.tgt : 'en';
    engineAltered = !!d.canvasAltered;
    if (Array.isArray(d.langs)) fillLanguages(d.langs.filter((l) => Array.isArray(l) && typeof l[0] === 'string').map((l) => [l[0], String(l[1]), !!l[2]]));
    render();
    scan();
  }

  function armWatchdog() {
    clearTimeout(watchdog);
    watchdog = setTimeout(() => {
      if (stripOpen) return armWatchdog(); // waiting for the visitor's tap is not a hang
      cur?.resolve({ code: 'engine', message: 'The translator stopped responding.' });
    }, SILENCE);
  }

  function addBlocks(e, blocks) {
    if (!e?.pg) return;
    for (const b of blocks) {
      const g = make('div', 'g');
      for (const m of b.masks ?? []) {
        const d = make('div', 'm');
        Object.assign(d.style, { left: px(m.x), top: px(m.y), width: px(m.w), height: px(m.h), background: rgb(b.bg) });
        g.append(d);
      }
      const bb = b.bubble;
      if (bb && bb.cells instanceof Uint8Array && bb.cells.length === bb.bw * bb.bh) g.append(bubbleCanvas(bb, b.bg));
      for (const l of b.lines ?? []) {
        const d = make('div', 't', String(l.text));
        Object.assign(d.style, {
          left: px(l.x), top: px(l.y), width: px(l.w), height: px(l.h), fontSize: px(l.fs), lineHeight: px(l.h),
          padding: `0 ${px(b.pad)}`, color: rgb(b.fg),
        });
        if (b.center) d.style.textAlign = 'center';
        if (b.rtl) d.dir = 'rtl';
        g.append(d);
      }
      e.pg.append(g);
    }
  }

  /** The bubble's exact shape, filled with its background colour (the engine sends one byte per cell). */
  function bubbleCanvas(bb, bg) {
    const c = make('canvas', 'b');
    c.width = bb.bw;
    c.height = bb.bh;
    const ctx = c.getContext('2d');
    const img = ctx.createImageData(bb.bw, bb.bh);
    const [r, g, b] = Array.isArray(bg) ? bg.map((n) => num(n) | 0) : [255, 255, 255];
    for (let k = 0; k < bb.cells.length; k++) if (bb.cells[k]) img.data.set([r, g, b, 255], k * 4);
    ctx.putImageData(img, 0, 0);
    Object.assign(c.style, { left: px(bb.x0), top: px(bb.y0), width: px(bb.x1 - bb.x0), height: px(bb.y1 - bb.y0) });
    return c;
  }

  // ---------- finding the images ----------
  let probe = null;
  /** A cheap fingerprint of what a canvas shows; null when its pixels cannot be read. */
  function fingerprint(el) {
    probe ??= Object.assign(document.createElement('canvas'), { width: 16, height: 16 }).getContext('2d', { willReadFrequently: true });
    try {
      probe.clearRect(0, 0, 16, 16);
      probe.drawImage(el, 0, 0, 16, 16);
      const d = probe.getImageData(0, 0, 16, 16).data;
      let h = 0;
      for (let i = 0; i < d.length; i += 4) h = (h * 31 + d[i] + d[i + 1] * 3 + d[i + 2] * 7) >>> 0;
      return String(h);
    } catch {
      probe = null; // a cross-origin picture taints a canvas for good: start a fresh probe
      return null;
    }
  }

  /** Whether canvas pixels come back altered (fingerprinting protection, as in Firefox). */
  function alteredCanvas() {
    try {
      const x = Object.assign(document.createElement('canvas'), { width: 4, height: 4 }).getContext('2d', { willReadFrequently: true });
      x.fillStyle = 'rgb(37,201,119)';
      x.fillRect(0, 0, 4, 4);
      const d = x.getImageData(0, 0, 4, 4).data;
      return d[0] !== 37 || d[1] !== 201 || d[2] !== 119 || d[3] !== 255;
    } catch {
      return true;
    }
  }
  const canvasNoisy = alteredCanvas();

  /** Every <img> and <canvas> of the page and of its open same-origin frames, with the frames around each. */
  function* elements(doc = document, chain = [], depth = 0) {
    for (const el of doc.querySelectorAll('img,canvas')) yield [el, chain];
    if (depth >= 2) return;
    for (const f of doc.querySelectorAll('iframe')) {
      let inner = null;
      try { inner = f.contentDocument; } catch {}
      if (inner?.body) yield* elements(inner, [f, ...chain], depth + 1);
    }
  }

  /** The element's box in the top window's viewport. */
  function boxOf(el, chain) {
    const r = el.getBoundingClientRect();
    let { left, top } = r;
    for (const f of chain) {
      const fr = f.getBoundingClientRect();
      left += fr.left + f.clientLeft;
      top += fr.top + f.clientTop;
    }
    return { left, top, width: r.width, height: r.height, right: left + r.width, bottom: top + r.height };
  }

  /** How far (in screens' worth of px) a box is from the viewport: 0 when visible. */
  const gaps = (r) => [
    r.bottom < 0 ? -r.bottom : r.top > innerHeight ? r.top - innerHeight : 0,
    r.right < 0 ? -r.right : r.left > innerWidth ? r.left - innerWidth : 0,
  ];

  function scan() {
    if (closed || document.hidden) return;
    const gone = new Set(entries.keys());
    for (const [el, chain] of elements()) {
      const isImg = el.tagName === 'IMG';
      const w = isImg ? el.naturalWidth : el.width;
      const h = isImg ? el.naturalHeight : el.height;
      if (w < MIN_NATURAL || h < MIN_NATURAL || (isImg && !el.complete)) continue;
      const r = boxOf(el, chain);
      if (r.width < MIN_SHOWN || r.height < MIN_SHOWN) continue;
      gone.delete(el);
      let e = entries.get(el);
      if (!e) {
        const [gy, gx] = gaps(r);
        if (gy > innerHeight || gx > innerWidth) continue; // only what is on screen or about one screen ahead
        e = { el, chain, state: 'new', key: null, w, h, layer: null, pg: null, tf: '', token: null, counted: '' };
        entries.set(el, e);
      }
      e.chain = chain;
      if (e.state === 'new') { e.w = w; e.h = h; }
      // Swapped images change address; canvases are checked by what they show.
      let key = isImg ? el.currentSrc : canvasNoisy ? 'canvas' : fingerprint(el);
      if (key === null) {
        if (e.state === 'new') { e.state = 'failed'; e.key = ''; counts.unreadable++; e.counted = 'unreadable'; }
        continue;
      }
      if (e.key !== null && e.key !== key && e.state !== 'busy') reset(e);
      if (e.key === null || e.state === 'new') e.key = key;
    }
    for (const el of gone) if (!el.isConnected) drop(el);
    placeAll();
    render();
    pump();
  }

  function removeLayer(e) {
    e.layer?.remove();
    e.layer = e.pg = null;
    e.tf = '';
  }

  /** Forget what was read for an element so it is read again (new picture, new languages). */
  function reset(e) {
    e.token = null;
    removeLayer(e);
    if (e.state === 'done') translated = Math.max(0, translated - 1);
    if (e.counted === 'unreadable') counts.unreadable = Math.max(0, counts.unreadable - 1);
    e.counted = '';
    e.key = null;
    e.state = 'new';
    if (active === e) active = null;
  }

  function drop(el) {
    const e = entries.get(el);
    if (!e) return;
    if (active === e && cur) {
      port?.postMessage({ type: 'cancel', id: cur.id });
      cur.resolve({ code: 'cancel' });
    }
    reset(e);
    entries.delete(el);
  }

  // Layers sit in document coordinates inside the host: they scroll with the page
  // on the compositor. They are moved only when the page's layout moved them.
  function place(e) {
    if (!e.layer) return;
    const r = boxOf(e.el, e.chain);
    if (!r.width || !e.w) { e.layer.style.display = 'none'; return; }
    const o = host.getBoundingClientRect();
    const tf = `translate(${Math.round(r.left - o.left)}px,${Math.round(r.top - o.top)}px) scale(${(r.width / e.w).toFixed(4)})`;
    e.layer.style.display = '';
    if (tf !== e.tf) { e.tf = tf; e.layer.style.transform = tf; }
  }
  function placeAll() {
    for (const e of entries.values()) place(e);
  }

  // One scan a second, none while the tab is hidden.
  let timer = setInterval(scan, 1000);
  const onVisibility = () => {
    clearInterval(timer);
    if (!document.hidden) { timer = setInterval(scan, 1000); scan(); }
  };
  document.addEventListener('visibilitychange', onVisibility);
  addEventListener('resize', placeAll, { passive: true });

  // ---------- one image at a time, nearest to the screen first ----------
  function pump() {
    if (closed || document.hidden || active || cur || !ready || fatal || !src || src === tgt) return;
    let best = null;
    let bestD = Infinity;
    for (const e of entries.values()) {
      if (e.state !== 'new' || !e.el.isConnected) continue;
      const r = boxOf(e.el, e.chain);
      const [gy, gx] = gaps(r);
      // Scrolled far away while waiting: not read now, picked up again if it comes back.
      if (gy > innerHeight || gx > innerWidth) continue;
      const d = gy + gx + Math.abs((r.top + r.bottom) / 2 - innerHeight / 2) / 1000;
      if (d < bestD) { bestD = d; best = e; }
    }
    if (best) process(best);
  }

  async function process(e) {
    const token = (e.token = {});
    active = e;
    e.state = 'busy';
    phase = 'getting the image…';
    if (!e.layer) {
      e.layer = make('div', 'layer');
      e.pg = make('div', 'pg busy');
      e.pg.style.width = px(e.w);
      e.pg.style.height = px(e.h);
      e.layer.append(e.pg);
      layersRoot.append(e.layer);
      place(e);
    }
    render();
    let result = { code: 'cancel' };
    let via = 'page';
    try {
      const bytes = await acquire(e);
      if (closed || e.token !== token) return;
      const id = ++seq;
      phase = 'reading…';
      render();
      result = await new Promise((resolve) => {
        cur = { id, resolve, via: 'page' };
        armWatchdog();
        port.postMessage({ type: 'image', id, src, tgt, ...bytes });
      });
      via = cur?.via ?? via;
    } catch (err) {
      result = { code: err?.unreadable ? 'unreadable' : 'engine', message: String(err?.message ?? err) };
    } finally {
      clearTimeout(watchdog);
      cur = null;
    }
    if (closed || e.token !== token) return;
    active = null;
    finish(e, result, via);
    render();
    pump();
  }

  function finish(e, result, via) {
    e.pg?.classList.remove('busy');
    if (result.done) {
      e.state = 'done';
      notice = '';
      translated++;
      counts[via === 'server' ? 'server' : 'page']++;
      return;
    }
    removeLayer(e);
    e.state = 'failed';
    const code = result.code;
    if (code === 'bot-check') counts.botCheck++;
    else if (code === 'too-big') counts.tooBig++;
    else if (code === 'unreadable' || code === 'fetch' || code === 'decode') { counts.unreadable++; e.counted = 'unreadable'; }
    else if (code === 'engine') fatal = `The translator failed: ${result.message || 'unknown error'}. Close and run the bookmark again.`;
    else if (code === 'busy') e.state = 'new';
  }

  // ---------- getting the bytes ----------
  const unreadable = () => Object.assign(new Error('unreadable'), { unreadable: true });

  async function fetchBlob(url, init) {
    const r = await fetch(url, { ...init, signal: abort.signal });
    if (!r.ok) throw Object.assign(new Error(`HTTP ${r.status}`), { status: r.status });
    const b = await r.blob();
    if (b.size > MAX_BYTES) throw unreadable();
    if (b.type && !/^image\/|^application\/octet-stream/i.test(b.type)) throw new Error('not an image'); // e.g. a bot-check page
    return b;
  }

  /** The picture drawn on a canvas and encoded; fails if it is cross-origin (tainted). */
  function canvasBlob(source) {
    return new Promise((resolve, reject) => {
      const c = document.createElement('canvas');
      c.width = source.naturalWidth || source.width;
      c.height = source.naturalHeight || source.height;
      c.getContext('2d').drawImage(source, 0, 0);
      c.toBlob((b) => (b ? resolve(b) : reject(new Error('empty'))), 'image/png');
    });
  }

  /**
   * { blob } read in this browser, or { url } for the engine to ask the app's server.
   * Order: the page's own bytes (fetch with the site's cookies, then without, then
   * a canvas), the server only if all of that fails. Per image host the way that
   * worked is remembered, and ways that failed are not tried again.
   */
  async function acquire(e) {
    const el = e.el;
    if (el.tagName === 'CANVAS') return { blob: await canvasBlob(el).catch(() => { throw unreadable(); }) };
    const url = el.currentSrc;
    if (/^(blob|data):/i.test(url)) {
      try { return { blob: await fetchBlob(url) }; } catch { /* e.g. connect-src: draw it instead */ }
      return { blob: await canvasBlob(el).catch(() => { throw unreadable(); }) };
    }
    if (!/^https?:/i.test(url)) throw unreadable();
    const site = new URL(url).host;
    if (!hostFailed.has(site)) hostFailed.set(site, new Set());
    const failed = hostFailed.get(site);
    const known = hostWay.get(site);
    const ways = ['include', 'omit', 'canvas'].sort((a, b) => (b === known) - (a === known));
    for (const way of ways) {
      if (failed.has(way) || (way === 'canvas' && canvasNoisy)) continue;
      try {
        const blob = way === 'canvas' ? await canvasBlob(el) : await fetchBlob(url, { credentials: way });
        hostWay.set(site, way);
        return { blob };
      } catch (err) {
        // A refusal by the server (HTTP status) says nothing about CORS; anything else does.
        if (!err.status && !known) failed.add(way);
      }
    }
    if (!hostWay.has(site)) hostWay.set(site, 'server');
    return { url };
  }

  // ---------- closing ----------
  function close() {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    clearTimeout(startTimer);
    clearTimeout(watchdog);
    document.removeEventListener('visibilitychange', onVisibility);
    document.removeEventListener('securitypolicyviolation', onCsp);
    removeEventListener('message', onWindowMessage);
    removeEventListener('resize', placeAll);
    abort.abort();
    try { port?.postMessage({ type: 'close' }); } catch {}
    port?.close();
    port = null;
    cur?.resolve({ code: 'cancel' });
    host.remove(); // takes the pill, the layers and the engine frame with it
    entries.clear();
    delete window.__lens;
  }

  Object.defineProperty(window, '__lens', { value: { close }, configurable: true });
  scan();
  render();
})();
