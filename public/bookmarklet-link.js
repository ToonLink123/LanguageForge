// The address a bookmark (or a link to drag to the bookmarks bar) runs. It is only a
// loader: the real script is fetched from the app each time, so updates need no
// reinstall. It toggles the bookmarklet off when it is already on the page, and
// says so plainly when the site refuses to load it. It returns no value.
// The ONE place the deployed address lives: change this line when the app moves to
// another host (bookmarklet.js and engine.js work their origin out at run time).
// Bookmarks already saved keep the old address and must be added again.
export const APP_ORIGIN = 'https://languageforge.vercel.app';

export function bookmarkletHref(origin = APP_ORIGIN) {
  const o = new URL(origin).origin;
  const host = new URL(o).host;
  // A site's content-security-policy announces itself (securitypolicyviolation) just before the load fails:
  // that is the only case where the site is surely to blame; otherwise the app could not be reached.
  const blocked = `This site blocks the bookmark. Paste a screenshot into ${host} instead.`;
  const down = `Could not load the bookmark from ${host}. Check your connection and try again; if the app is up and only this site fails, the site refuses the bookmark.`;
  return `javascript:void(window.__lens?__lens.close():(()=>{let c=0;const d=document,h=e=>{if(String(e.blockedURI).startsWith('${o}'))c=1},u=()=>d.removeEventListener('securitypolicyviolation',h),f=()=>{u();alert(c?'${blocked}':'${down}')};try{const s=d.createElement('script');d.addEventListener('securitypolicyviolation',h);s.src='${o}/bookmarklet.js';s.onload=u;s.onerror=f;d.documentElement.append(s)}catch{c=1;f()}})())`;
}
