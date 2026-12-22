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
  const say = `This site blocks the bookmark. Paste a screenshot into ${new URL(o).host} instead.`;
  return `javascript:void(window.__lens?__lens.close():(()=>{const f=()=>alert('${say}');try{const s=document.createElement('script');s.src='${o}/bookmarklet.js';s.onerror=f;document.documentElement.append(s)}catch{f()}})())`;
}
