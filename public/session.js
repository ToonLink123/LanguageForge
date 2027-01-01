// Interactive browsing state. The server is stateless: this tab remembers where
// the visitor is (URL + the clicks and keys since that page loaded) and the site's
// cookies, and sends them with every capture so logins and age gates stick.
// Cookies are stored on this device only (localStorage, per site).

export const browse = {
  url: '',       // page the steps below start from
  actions: [],   // clicks / keys / typing since that page loaded (typed passwords live only here)
  history: [],   // earlier { url, actions } for the Back button
  width: 0,      // capture size used for this session: clicks are in its coordinates
  mobile: '0',
};

// example.com for www.example.com, example.co.jp for www.example.co.jp. (Keep in sync with lib/core.js.)
const COUNTRY_SITES = '(co|com|ne|net|or|org|ac|ed|edu|go|gov|gob|gr|lg)\\.[a-z]{2}$';
const SHARED = new RegExp(`\\.${COUNTRY_SITES}`);
const siteOf = (host) => (/^[\d.]+$|:/.test(host) ? host : host.split('.').slice(SHARED.test(host) ? -3 : -2).join('.'));

function siteKey(url) {
  try {
    return siteOf(new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(url) ? url : `https://${url}`).hostname);
  } catch {
    return '';
  }
}

// Earlier versions kept all of .co.jp (or .com.br, …) in one entry: give each site its own cookies.
try {
  for (const old of Object.keys(localStorage).filter((k) => new RegExp(`^lens-site:${COUNTRY_SITES}`).test(k))) {
    const bySite = new Map();
    for (const c of JSON.parse(localStorage.getItem(old)) ?? []) {
      const site = siteOf(c.domain.replace(/^\./, ''));
      bySite.set(site, [...(bySite.get(site) ?? []), c]);
    }
    localStorage.removeItem(old);
    for (const [site, cookies] of bySite) localStorage.setItem(`lens-site:${site}`, JSON.stringify(cookies));
  }
} catch {}

export function loadCookies(url) {
  const key = siteKey(url);
  if (!key) return [];
  try {
    const now = Date.now() / 1000;
    return (JSON.parse(localStorage.getItem(`lens-site:${key}`)) ?? []).filter((c) => !(c.expires > 0 && c.expires < now));
  } catch {
    return [];
  }
}

/**
 * `cookies`: what the site has now. When the capture started from `from`, a page of the same site,
 * it had our stored cookies too: those missing now were deleted by the site (a logout).
 */
export function saveCookies(url, cookies, from = '') {
  const key = siteKey(url);
  if (!key || !Array.isArray(cookies)) return;
  const kept = siteKey(from) === key ? [] : loadCookies(url);
  const merged = new Map(kept.map((c) => [`${c.name}|${c.domain}|${c.path}`, c]));
  for (const c of cookies) merged.set(`${c.name}|${c.domain}|${c.path}`, c);
  try {
    localStorage.setItem(`lens-site:${key}`, JSON.stringify([...merged.values()].slice(-200)));
  } catch {}
}

export function forgetSite(url) {
  const key = siteKey(url);
  if (key) localStorage.removeItem(`lens-site:${key}`);
}

export const siteName = siteKey;
