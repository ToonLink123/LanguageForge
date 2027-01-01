// Runs first inside every page shown in Live mode (injected by lib/proxy.js).
// Scripts on the page build addresses at run time (fetch('/api/…'), img.src =
// 'https://cdn…'); this rewrites them to go through /p/<scheme>/<host>/… too,
// so they keep working and stay same-origin with our Live page.
// The first part also runs in the page's web workers (see workerRuntime in lib/proxy.js).
(() => {
  const window = globalThis;
  const document = window.document; // none in a worker
  if (window.__lensProxy) return;
  const PREFIX = '/p/';
  const PROXIED = /^\/p\/https?\/[^/]/; // and not a path of the site's own, like /p/some-post
  const me = document?.currentScript;
  const realPage = () => {
    const m = location.pathname.match(/^\/p\/(https?)\/([^/]+)(\/.*)?$/);
    return m ? new URL(`${m[1]}://${m[2]}${m[3] ?? '/'}${location.search}${location.hash}`) : new URL(me?.dataset.real ?? window.__lensPage ?? location.href); // __lensPage: a blob worker
  };
  const real = realPage();
  // What relative addresses start from: the page's <base>, else the page, which pushState can move.
  const base = () => me?.dataset.base ?? realPage();
  // The address the proxy actually loaded: the app reads it instead of location, which a page can
  // point at another site while it loads (Navigation API intercept, history from a blank frame).
  Object.defineProperty(window, '__lensProxy', { value: Object.freeze({ real: real.href }), configurable: false, writable: false });
  // A proxied path only stays proxied once dot segments are resolved: ".../x/../../../" becomes
  // the app's own "/" in a browser, not a live page.
  const isProxied = (value) => {
    try { return PROXIED.test(value) && PROXIED.test(new URL(value, location.origin).pathname); } catch { return false; }
  };

  // A page that checks its own address can find /p/… wrong for ever and reload without end.
  // After a few loads in a row its scripts stay off: a policy added here covers what follows.
  const RELOADS = 8, WITHIN = 10_000; // loads, ms
  if (document && parent.parent === top) { // the site's own page, in ours (live.html), in the app
    try {
      const key = 'lens-loads';
      const page = location.pathname + location.search;
      const loads = (JSON.parse(sessionStorage.getItem(key)) ?? []).filter(([, t]) => Date.now() - t < WITHIN);
      loads.push([page, Date.now()]);
      sessionStorage.setItem(key, JSON.stringify(loads));
      if (loads.filter(([p]) => p === page).length > RELOADS) {
        const policy = document.createElement('meta');
        policy.httpEquiv = 'Content-Security-Policy';
        policy.content = "script-src 'none'";
        document.head.append(policy);
        document.documentElement.dataset.lensStill = '';
      }
    } catch {}
  }

  const HERE = new URL(location.origin); // location.host is empty in a blob worker
  const PRE = document ? '' : HERE.origin; // and its relative addresses have no base
  const SKIP = /^(#|javascript:|mailto:|tel:|data:|blob:|about:|sms:)/i;
  const toProxy = (value) => {
    if (value == null) return value;
    const s = String(value).trim();
    if (!s || SKIP.test(s) || isProxied(s)) return value;
    try {
      // Relative addresses resolve against the real page, not against /p/…
      const u = new URL(s, base());
      if (u.origin === location.origin) return value;
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return value;
      return `${PRE}${PREFIX}${u.protocol.slice(0, -1)}/${u.host}${u.pathname}${u.search}${u.hash}`;
    } catch {
      return value;
    }
  };
  /** /p/https/site/x -> /x on that site's own pages, https://site/x elsewhere. */
  const ownSpelling = (value) => {
    const m = value.match(/^\/p\/(https?)\/([^/]+)(\/.*)?$/);
    if (!m) return value;
    const origin = `${m[1]}://${m[2]}`;
    return (origin === real.origin ? '' : origin) + (m[3] ?? '/');
  };
  // As in lib/proxy.js: an address may contain commas.
  const toProxySrcset = (v) => String(v).replace(/([^\s,]\S*[^\s,]|[^\s,])(\s[^,]*)?(,|$)/g, (m, url, size = '', end) => toProxy(url) + size + end);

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
  // These refuse, or can't read, another origin than the page's.
  if (window.EventSource) {
    window.EventSource = new Proxy(window.EventSource, {
      construct: (Cls, [url, ...rest], target) => Reflect.construct(Cls, [toProxy(url), ...rest], target),
    });
  }
  // The server puts this script in front of a worker's own. It never sees one built from a blob:
  // that is done here. Where neither happens, the page's policy refuses direct connections.
  const blobs = new Map(); // blob: address -> Blob
  const { createObjectURL, revokeObjectURL } = URL;
  URL.createObjectURL = function (blob) {
    const url = createObjectURL.call(URL, blob);
    if (/javascript|ecmascript|^$/i.test(blob.type ?? 'x')) blobs.set(url, blob);
    return url;
  };
  URL.revokeObjectURL = function (url) { blobs.delete(String(url)); revokeObjectURL.call(URL, url); };
  const workerUrl = (url, options) => {
    const blob = blobs.get(String(url));
    if (!blob || options?.type === 'module') return toProxy(url);
    const first = `self.__lensPage=${JSON.stringify(String(base()))};importScripts(${JSON.stringify(`${location.origin}/proxy-rt.js`)});`;
    return createObjectURL.call(URL, new Blob([first, blob], { type: 'text/javascript' }));
  };
  for (const name of ['Worker', 'SharedWorker']) {
    if (!window[name]) continue;
    window[name] = new Proxy(window[name], {
      construct: (Cls, [url, options], target) => Reflect.construct(Cls, [name === 'Worker' ? workerUrl(url, options) : toProxy(url), options], target),
    });
  }
  // WebSockets go through the server too: a direct one would carry our origin and none of the
  // site's cookies, and would reach addresses the server refuses to open (private networks).
  const toSocket = (url) => {
    let u;
    try { u = new URL(String(url), base()); } catch { return url; } // the constructor reports it
    if (!/^(ws|http)s?:$/.test(u.protocol)) return url;
    if (u.host === HERE.host && !PROXIED.test(u.pathname)) u = new URL(u.pathname + u.search, real); // built from location.host
    const path = u.host === HERE.host ? u.pathname : `${PREFIX}${/^(wss|https):$/.test(u.protocol) ? 'https' : 'http'}/${u.host}${u.pathname}`;
    return `${HERE.protocol === 'https:' ? 'wss:' : 'ws:'}//${HERE.host}${path}${u.search}${u.search ? '&' : '?'}__lens_origin=${encodeURIComponent(real.origin)}`;
  };
  window.WebSocket = new Proxy(window.WebSocket, {
    construct: (Socket, [url, ...rest], target) => Reflect.construct(Socket, [toSocket(url), ...rest], target),
  });
  if (!document) return;

  // New windows open inside the live view instead.
  window.open = function (url) {
    if (url) location.assign(toProxy(url));
    return window;
  };
  // location.href = 'https://…' can't be patched, but it can be called off and sent through the proxy.
  // Sites that insist on their own host name ("not on site.com? go to site.com + location.pathname")
  // are already where they want to be: those stay. Some never stop, with a new address each time or
  // through a slow redirect: after a few such moves that nobody asked for, the page stays until the
  // visitor does something in it. One move fewer than above, where its scripts would be turned off.
  const MOVES = RELOADS - 1;
  // A page that changes by itself less often than this is changing on a timer (a slideshow, a clock),
  // not looping: the count starts again. Faster bursts are capped at MOVES.
  const SLOW = 1_500; // ms
  // The counts outlive the pages they are about: on the frame that shows them, or in sessionStorage
  // for a live page opened in a tab of its own, where there is no frame.
  const store = window.frameElement
    ? { get: (k) => window.frameElement[k] ?? 0, set: (k, n) => { window.frameElement[k] = n; } }
    : {
      get: (k) => { try { return Number(sessionStorage.getItem(k)) || 0; } catch { return 0; } },
      set: (k, n) => { try { sessionStorage.setItem(k, String(n)); } catch {} },
    };
  const started = performance.now();
  let moves = store.get('lensMoves'); // moves to another site made by the pages before this one
  let rels = store.get('lensRels'); // in-site moves through our origin, e.g. a relative address
  store.set('lensMoves', 0);
  store.set('lensRels', 0);
  let self = ''; // the address this script is opening itself, not another move
  window.navigation?.addEventListener('navigate', (e) => {
    if (e.destination.sameDocument) return;
    const to = new URL(e.destination.url);
    if (self && to.href === self) { self = ''; return; }
    let asked = e.userInitiated || navigator.userActivation?.isActive;
    if (window.__lensAsked) { window.__lensAsked = false; asked = true; } // the visitor typed the address in the app
    const elapsed = performance.now() - started;
    if (asked || (moves < MOVES && elapsed > WITHIN)) moves = 0;
    if (asked || (rels < MOVES && elapsed > SLOW)) rels = 0;
    // The next page carries on counting; a page the visitor moved on from starts again.
    store.set('lensMoves', asked ? 0 : moves);
    store.set('lensRels', asked ? 0 : rels);
    if (!e.cancelable || e.formData || e.downloadRequest != null || !/^https?:$/.test(to.protocol)) return;
    const here = location.pathname + location.search + location.hash;
    if (to.origin === location.origin) {
      if (isProxied(to.pathname)) { // a live page's own address: the browser's move, if it is not a reload
        if (to.pathname + to.search + to.hash === here || asked || e.navigationType === 'traverse') return;
        if (rels >= MOVES) { store.set('lensRels', 0); return void e.preventDefault(); }
        store.set('lensRels', rels + 1);
        return;
      }
      // A relative address that reaches our origin is the site's path: send it to the site's page,
      // not to whatever page of the app has that path.
      e.preventDefault();
      const site = toProxy(real.origin + to.pathname + to.search) + to.hash;
      if (rels >= MOVES) { store.set('lensRels', 0); return; }
      store.set('lensRels', asked ? 0 : rels + 1);
      self = new URL(site, location.href).href;
      location[e.navigationType === 'replace' ? 'replace' : 'assign'](site);
      return;
    }
    e.preventDefault();
    // A site that builds its address from location.pathname names one of our proxied paths.
    const target = isProxied(to.pathname) ? to.pathname + to.search + to.hash : toProxy(to.href);
    if (moves >= MOVES || target === here) {
      if (moves >= MOVES) store.set('lensMoves', 0);
      return;
    }
    store.set('lensMoves', moves + 1);
    self = new URL(target, location.href).href;
    location[e.navigationType === 'replace' ? 'replace' : 'assign'](target);
  });
  for (const fn of ['pushState', 'replaceState']) {
    const orig = history[fn];
    history[fn] = function (state, title, url) {
      const to = url == null ? url : toProxy(url);
      const site = to != null && new URL(to, location.href).pathname.match(/^\/p\/(https?)\/([^/]+)/);
      // Here all sites share our origin, so the browser would let a page take another one's address.
      if (site && new URL(`${site[1]}://${site[2]}`).origin !== real.origin) throw new DOMException(`A page can't take the address of another site: ${url}`, 'SecurityError');
      return orig.call(this, state, title, to);
    };
  }

  // Cookies belong to the site's own path here, as in rewriteSetCookie (lib/proxy.js), and are
  // stored under a name prefix only Live reads (COOKIE_PREFIX there): cookies of other programs on
  // this host stay hidden, and scripts here see the site's own names.
  const COOKIE_PREFIX = 'lens_live_';
  const partitioned = !!me && 'partitioned' in me.dataset;
  const cookieScope = `${PREFIX}${real.protocol.slice(0, -1)}/${real.host}/`;
  const cookie = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie');
  Object.defineProperty(Document.prototype, 'cookie', {
    ...cookie,
    get() {
      return cookie.get.call(this).split(';')
        .map((p) => p.trim())
        .filter((p) => p.startsWith(COOKIE_PREFIX))
        .map((p) => p.slice(COOKIE_PREFIX.length))
        .map((p) => (p.startsWith('=') ? p.slice(1) : p))
        .filter(Boolean)
        .join('; ');
    },
    set(value) {
      const [rawPair, ...attrs] = String(value).split(';');
      const pair = rawPair.trim();
      if (!/[^=]/.test(pair)) return; // nothing the browser would store
      const kept = attrs.filter((a) => !(partitioned ? /^\s*(domain|path|partitioned|samesite|secure)\b/i : /^\s*(domain|path|partitioned)\b/i).test(a));
      if (partitioned) kept.push(' SameSite=None', ' Secure', ' Partitioned');
      cookie.set.call(this, [`${COOKIE_PREFIX}${pair}`, ...kept, ` Path=${cookieScope}`].join('; '));
    },
  });

  // The Cookie Store API shows the same cookies: strip the prefix, and never show other programs'.
  if (window.cookieStore) {
    const store = window.cookieStore;
    const proto = Object.getPrototypeOf(store);
    const { get, getAll, set } = proto;
    const ours = (c) => c.name.startsWith(COOKIE_PREFIX);
    const shown = (c) => ({ ...c, name: c.name.slice(COOKIE_PREFIX.length) });
    const options = (arg) => (typeof arg === 'string' ? { name: arg } : arg ?? {});
    proto.get = function (arg) {
      const o = options(arg);
      if (o.name == null) {
        return getAll.call(this, o).then((list) => { const c = list.find(ours); return c ? shown(c) : undefined; });
      }
      return get.call(this, { ...o, name: COOKIE_PREFIX + o.name }).then((c) => (c && ours(c) ? shown(c) : undefined));
    };
    proto.getAll = function (arg) {
      if (arg == null) return getAll.call(this).then((list) => list.filter(ours).map(shown));
      const o = options(arg);
      const asked = o.name == null ? o : { ...o, name: COOKIE_PREFIX + o.name };
      return getAll.call(this, asked).then((list) => list.filter(ours).map(shown));
    };
    proto.set = function (arg, value) {
      const o = typeof arg === 'string' ? { name: arg, value } : arg ?? {};
      const { name, domain, partitioned: _ignored, ...rest } = o;
      return set.call(this, { ...rest, name: COOKIE_PREFIX + name, path: cookieScope, ...(partitioned ? { sameSite: 'none', partitioned: true } : {}) });
    };
    proto.delete = function (arg) {
      // A site's cookie lives on the proxy's path, which delete() can't name: expire it here instead.
      document.cookie = `${options(arg).name}=; Max-Age=0`;
      return Promise.resolve();
    };
    const addListener = proto.addEventListener;
    const removeListener = proto.removeEventListener;
    const listeners = new WeakMap();
    const seen = new WeakMap(); // event -> whether it carries any of our cookies
    const wrapper = (store, listener) => {
      let byStore = listeners.get(listener);
      if (!byStore) listeners.set(listener, byStore = new WeakMap());
      let w = byStore.get(store);
      if (!w) {
        w = (event) => {
          if (!seen.has(event)) {
            const changed = event.changed.filter(ours).map(shown);
            const deleted = event.deleted.filter(ours).map(shown);
            if (changed.length || deleted.length) {
              Object.defineProperties(event, {
                changed: { value: changed, configurable: true },
                deleted: { value: deleted, configurable: true },
              });
              seen.set(event, true);
            } else seen.set(event, false);
          }
          if (!seen.get(event)) return;
          if (typeof listener === 'function') listener.call(store, event);
          else listener.handleEvent?.(event);
        };
        byStore.set(store, w);
      }
      return w;
    };
    proto.addEventListener = function (type, listener, options) {
      return addListener.call(this, type, type === 'change' && listener ? wrapper(this, listener) : listener, options);
    };
    proto.removeEventListener = function (type, listener, options) {
      const w = type === 'change' && listener ? listeners.get(listener)?.get(this) : null;
      return removeListener.call(this, type, w ?? listener, options);
    };
    const onchange = new WeakMap();
    Object.defineProperty(proto, 'onchange', {
      configurable: true,
      get() { return onchange.get(this) ?? null; },
      set(listener) {
        const old = onchange.get(this);
        if (old) this.removeEventListener('change', old);
        if (typeof listener === 'function') {
          onchange.set(this, listener);
          this.addEventListener('change', listener);
        } else onchange.delete(this);
      },
    });
  }

  // A script that insists on its own spelling of an address (if (el.src !== url) el.src = url, run on
  // every change) never sees it here: let it win a few times, then stop changing the element.
  const insists = new WeakMap(); // element -> { value, n, t }
  const looping = (el, value) => {
    const last = insists.get(el);
    const now = performance.now();
    if (last?.value !== value || now - last.t > 1000) return void insists.set(el, { value, n: 1, t: now });
    last.t = now;
    return ++last.n > 50;
  };

  // Element properties and attributes that load something.
  const ATTRS = new Set(['src', 'href', 'action', 'poster', 'formaction', 'data-src', 'data-lazy-src', 'data-original']);
  const SRCSET = new Set(['srcset', 'data-srcset', 'imagesrcset']);
  const origSet = Element.prototype.setAttribute;
  Element.prototype.setAttribute = function (name, value) {
    const n = String(name).toLowerCase();
    const given = value;
    if (ATTRS.has(n) && !(this instanceof HTMLAnchorElement && n === 'href' && String(value).startsWith('#'))) value = toProxy(value);
    else if (SRCSET.has(n)) value = toProxySrcset(value);
    else if (n === 'target' && this instanceof HTMLAnchorElement && /^_(blank|top|parent)$/i.test(value)) value = '_self';
    if (value !== given && looping(this, value)) return;
    return origSet.call(this, name, value);
  };
  // Next.js (Turbopack) tells its script files apart by the src each was asked for with, and waits for
  // ever when it reads /p/…. Only its files: others build addresses from their src, which must lead here.
  const origGet = Element.prototype.getAttribute;
  HTMLScriptElement.prototype.getAttribute = function (name) {
    const value = origGet.call(this, name);
    return String(name).toLowerCase() === 'src' && value?.includes('/_next/') ? ownSpelling(value) : value;
  };
  const patch = (Cls, prop, fix = toProxy) => {
    const d = Cls && Object.getOwnPropertyDescriptor(Cls.prototype, prop);
    if (!d?.set) return;
    Object.defineProperty(Cls.prototype, prop, {
      ...d,
      set(v) {
        const value = fix(v);
        if (value === v || !looping(this, value)) d.set.call(this, value);
      },
    });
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
      const v = origGet.call(el, a);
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
