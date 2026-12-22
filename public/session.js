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

function siteKey(url) {
  try {
    return new URL(url).hostname.split('.').slice(-2).join('.');
  } catch {
    return '';
  }
}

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

export function saveCookies(url, cookies) {
  const key = siteKey(url);
  if (!key || !Array.isArray(cookies) || !cookies.length) return;
  const merged = new Map(loadCookies(url).map((c) => [`${c.name}|${c.domain}|${c.path}`, c]));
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
