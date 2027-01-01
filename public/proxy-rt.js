// Runs first inside every page shown in Live mode (injected by lib/proxy.js).
// Scripts on the page build addresses at run time (fetch('/api/…'), img.src =
// 'https://cdn…'); this rewrites them to go through /p/<scheme>/<host>/… too,
// so they keep working and stay same-origin with the app.
(() => {
  if (window.__lensProxy) return;
  const PREFIX = '/p/';
  const me = document.currentScript;
  const real = (() => {
    const m = location.pathname.match(/^\/p\/(https?)\/([^/]+)(\/.*)?$/);
    return m ? new URL(`${m[1]}://${m[2]}${m[3] ?? '/'}${location.search}${location.hash}`) : new URL(me?.dataset.real ?? location.href);
  })();
  window.__lensProxy = { real: real.href };

  const SKIP = /^(#|javascript:|mailto:|tel:|data:|blob:|about:|sms:)/i;
  const toProxy = (value) => {
    if (value == null) return value;
    const s = String(value).trim();
    if (!s || SKIP.test(s) || s.startsWith(PREFIX) || s.startsWith(`${location.origin}${PREFIX}`)) return value;
    try {
      // Relative addresses resolve against the real page, not against /p/…
      const u = new URL(s, real);
      if (u.origin === location.origin) return value;
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return value;
      return `${PREFIX}${u.protocol.slice(0, -1)}/${u.host}${u.pathname}${u.search}${u.hash}`;
    } catch {
      return value;
    }
  };
  const toProxySrcset = (v) => String(v).split(',').map((p) => {
    const [u, ...rest] = p.trim().split(/\s+/);
    return u ? [toProxy(u), ...rest].join(' ') : p;
  }).join(', ');

  // fetch / XHR / beacons
  const origFetch = window.fetch;
  window.fetch = function (input, init) {
    if (input instanceof Request) return origFetch.call(this, new Request(toProxy(input.url), input), init);
    return origFetch.call(this, toProxy(input instanceof URL ? input.href : input), init);
  };
  const origOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    return origOpen.call(this, method, toProxy(url instanceof URL ? url.href : url), ...rest);
  };
  if (navigator.sendBeacon) {
    const origBeacon = navigator.sendBeacon.bind(navigator);
    navigator.sendBeacon = (url, data) => origBeacon(toProxy(url), data);
  }
  // WebSockets go through the server too: a direct one would carry our origin and none of the
  // site's cookies, and would reach addresses the server refuses to open (private networks).
  const toSocket = (url) => {
    let u;
    try { u = new URL(String(url), real); } catch { return url; } // the constructor reports it
    if (!/^(ws|http)s?:$/.test(u.protocol)) return url;
    if (u.host === location.host && !u.pathname.startsWith(PREFIX)) u = new URL(u.pathname + u.search, real); // built from location.host
    const path = u.host === location.host ? u.pathname : `${PREFIX}${/^(wss|https):$/.test(u.protocol) ? 'https' : 'http'}/${u.host}${u.pathname}`;
    return `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}${path}${u.search}${u.search ? '&' : '?'}__lens_origin=${encodeURIComponent(real.origin)}`;
  };
  window.WebSocket = new Proxy(window.WebSocket, {
    construct: (Socket, [url, ...rest], target) => Reflect.construct(Socket, [toSocket(url), ...rest], target),
  });
  // New windows open inside the live view instead.
  window.open = function (url) {
    if (url) location.assign(toProxy(url));
    return window;
  };
  for (const fn of ['pushState', 'replaceState']) {
    const orig = history[fn];
    history[fn] = function (state, title, url) {
      return orig.call(this, state, title, url == null ? url : toProxy(url));
    };
  }

  // Element properties and attributes that load something.
  const ATTRS = new Set(['src', 'href', 'action', 'poster', 'formaction', 'data-src', 'data-lazy-src', 'data-original']);
  const SRCSET = new Set(['srcset', 'data-srcset', 'imagesrcset']);
  const origSet = Element.prototype.setAttribute;
  Element.prototype.setAttribute = function (name, value) {
    const n = String(name).toLowerCase();
    if (ATTRS.has(n) && !(this instanceof HTMLAnchorElement && n === 'href' && String(value).startsWith('#'))) value = toProxy(value);
    else if (SRCSET.has(n)) value = toProxySrcset(value);
    else if (n === 'target' && this instanceof HTMLAnchorElement && /^_(blank|top|parent)$/i.test(value)) value = '_self';
    return origSet.call(this, name, value);
  };
  const patch = (Cls, prop, fix = toProxy) => {
    const d = Cls && Object.getOwnPropertyDescriptor(Cls.prototype, prop);
    if (!d?.set) return;
    Object.defineProperty(Cls.prototype, prop, { ...d, set(v) { d.set.call(this, fix(v)); } });
  };
  patch(window.HTMLImageElement, 'src');
  patch(window.HTMLImageElement, 'srcset', toProxySrcset);
  patch(window.HTMLSourceElement, 'src');
  patch(window.HTMLSourceElement, 'srcset', toProxySrcset);
  patch(window.HTMLScriptElement, 'src');
  patch(window.HTMLLinkElement, 'href');
  patch(window.HTMLIFrameElement, 'src');
  patch(window.HTMLMediaElement, 'src');
  patch(window.HTMLFormElement, 'action');
  patch(window.HTMLAnchorElement, 'href');

  // Elements added with innerHTML / templates after load.
  const fixNode = (el) => {
    if (!(el instanceof Element)) return;
    for (const a of ['src', 'href', 'action', 'poster', 'data-src']) {
      const v = el.getAttribute(a);
      if (v && !(a === 'href' && v.startsWith('#'))) {
        const p = toProxy(v);
        if (p !== v) origSet.call(el, a, p);
      }
    }
    const ss = el.getAttribute('srcset');
    if (ss) {
      const p = toProxySrcset(ss);
      if (p !== ss) origSet.call(el, 'srcset', p);
    }
    if (el instanceof HTMLAnchorElement && /^_(blank|top|parent)$/i.test(el.target)) origSet.call(el, 'target', '_self');
  };
  new MutationObserver((records) => {
    for (const r of records) {
      for (const n of r.addedNodes) {
        if (!(n instanceof Element)) continue;
        fixNode(n);
        n.querySelectorAll?.('[src],[href],[srcset],[action],[data-src]').forEach(fixNode);
      }
    }
  }).observe(document.documentElement, { childList: true, subtree: true });
})();
