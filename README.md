# Lens Translate

Type a URL and see that page translated **in place**. The page is rendered to pixels, every line of text (including text inside images) is read with OCR, translated, and painted back over the original with matching colours.

OCR and translation run **on your device** in the browser. No cloud OCR or translation API, no API keys. Model files download once and are cached.

## Run

```bash
npm install
npm start          # http://localhost:5050
```

Requires Node 20+ and an installed Chrome, Edge or Chromium (found automatically; override with `CHROME_PATH`).
Needs a browser with **WebGPU** (current Chrome or Edge on a normal graphics card). The first translation downloads the model once, about 500 MB, and caches it. Where the model can't run, Chrome's built-in translator (Chrome 138+) takes over; pick **Chrome built-in** in the model menu to use it from the start.

## How it works

| Step | Where | Tech |
|---|---|---|
| Render the page at the width it will be shown (phone layout on phones) | Node server (`server.js`) | headless Chrome/Edge via `puppeteer-core`, WebP output; waits out bot checks, clears cookie walls |
| Manga chapters (MangaDex) | Node server | original page images via the MangaDex API instead of a screenshot |
| Find and read text | browser | **PaddleOCR** on ONNX Runtime Web, in a Web Worker, on the graphics card (WebGPU) or on the CPU where there is none: PP-OCRv6 *small* on desktop (~31 MB), *tiny* on phones (~6 MB), plus PP-OCRv5 models for Korean, Russian/Ukrainian, Arabic, Hindi and Thai. Reads vertical Japanese/Chinese |
| Speech bubbles (manga/comics) | browser | `bubbles.js` finds enclosed white regions, splits bubbles that overlap, erases each bubble whole and letters the translation inside its outline (bubbles the first pass missed get a cropped, enlarged second read) |
| Translate each text block | browser | **PLaMo 3 Translate 0.8B** (4-bit weights, 16-bit floats) on WebGPU, in a Web Worker. Backup: Chrome's `Translator` API, also used for Portuguese, Turkish and Ukrainian, which PLaMo doesn't know |
| Paint the translation over the original | browser | each original line is masked with its sampled background colour, and the translation is flowed through those line boxes at the largest font size that fits |

Only what is on screen (plus a little look-ahead) is read and translated, nearest first. A long page or a whole manga chapter costs no more than what you actually scroll to. Changing a language re-translates without capturing the page again.

You can also **drop, paste or pick an image** (screenshots, manga, menus) instead of a URL.

## Live mode (self-hosted only)

**Live is the default mode** (turn it off with the **Live** button; the choice is remembered). The site opens inside the app like on the Wayback Machine: it's the real page, so you scroll, click "next", pass age checks and log in normally. Every **Scan** interval (0.25–5 s, default 1 s) the app looks for what is new or has changed on screen: the page's own text is replaced with its translation in place (links and layout stay), and pictures with text (manga pages, banners, canvases in page-flip readers) are read with OCR and covered with a translated layer that follows them as you scroll. **Original** switches both back.

- It works through a rewriting proxy (`lib/proxy.js`): pages are served from `/p/<scheme>/<host>/<path>` with their links, images, scripts and styles rewritten to go through it, plus a small runtime (`public/proxy-rt.js`) for addresses built by scripts. That keeps the page on the app's origin, which is what lets the app read its images for OCR.
- **Not available on Vercel**: Vercel's fair-use guidelines list proxies as never allowed, so the deployed site shows Interact mode instead. Run it with `npm start` (phone on the same Wi-Fi: `HOST=0.0.0.0 npm start`), or host it somewhere that permits proxies.
- Works best on server-rendered sites (tested: Shonen Jump+, Naver Webtoon). Single-page apps that route by the address bar (MangaDex, LINE Webtoon's mobile viewer) may not load: read those with the normal mode.
- Sites that check you are human (Cloudflare "Just a moment…" and similar) can't be passed through the proxy, since the check only works on the site itself. The app says so and offers two ways on: open the site yourself and run the bookmarklet there, or screenshot the page and use **Image…**.
- Built to stay responsive on phones, since the site and the translator share one main thread: speech-bubble detection runs in a worker, translation layers are positioned once in page coordinates (they scroll with the page, no per-frame script), their text fitting is contained to the layer, and the scan animations run on the compositor.
- Ads, trackers and social widgets (Google ads/analytics, Amazon, Criteo, Taboola, Facebook/Twitter widgets, …) are answered with an empty response by the proxy, which makes ad-heavy manga sites load and scroll much faster. `LIVE_BLOCK=0 npm start` turns this off.
- Pages shown in Live mode run on the app's origin, so only open sites you trust there.

## Interactive mode (age checks, logins, "next page")

Where Live mode isn't available (Vercel), Interact is the default instead. Tap the rendered page: the tap is clicked on the real site and the result comes back translated. Tapping a text field opens a box to type into it (passwords are masked). **← Back** returns to the previous page; **Forget site** deletes what was saved for it.

- The server keeps nothing between requests. This tab remembers the site's cookies (in `localStorage`, per site) and the steps taken on the current page, and sends them with each capture, where they're replayed on a fresh, private browser profile. Logins and age-check answers therefore stick, including in normal reading mode.
- What you type passes through the renderer (your server or your Vercel deployment) to reach the site, like any proxy. Typed text is never stored; the site's session cookies are stored on your device only.
- Each tap is a full re-render, so allow a few seconds per step (more on Vercel). CAPTCHAs, two-factor prompts and sites that block datacenter browsers may still refuse; screenshot those yourself and use **Image…**.

## Bookmarklet (any site, including ones that check you are human)

The landing page has an **Add to bookmarks** section with a link to drag to the bookmarks bar (or **Copy** it to paste into a bookmark's address). Open the manga site in your own browser, pass any check, then click the bookmark: the page is translated in place, and clicking it again turns it off. The bookmark is only a loader; the script is fetched from the app each time, so updates need no reinstall.

- Images are read in the page first. An image the browser won't let the script read goes to `/api/img` on the app's server as a last resort, which fetches that one address (no cookies, no Referer) and returns it. Only the image address is sent; only raster images come back (20 MB each locally, about 4.4 MB on Vercel); private addresses are refused. `IMG_FALLBACK=0` turns this off, and such images are then reported as unreadable.
- Limits: the models (about 550 MB) download on first use. Chrome can share them between sites after one tap; other browsers download them once per site. Sites whose security policy forbids loading the script, and Firefox for Android (which may not run bookmarklets), need a screenshot and **Image…** instead. Images behind a bot check that the server can't pass are unreadable too.
- Moving the app to another host: change `APP_ORIGIN` in `public/bookmarklet-link.js`. Bookmarks already saved keep the old address and must be added again. The link shown in the app uses the page's own address when it is a public https one, otherwise `APP_ORIGIN`.

## Phones

`HOST=0.0.0.0 npm start` and open the printed `http://<your-pc>:5050` address on the phone (same Wi‑Fi). The PC renders the page; OCR and translation run on the phone.

- The phone needs a **secure address**: WebGPU and Chrome's translator are both switched off on plain `http://` pages, so over the LAN address the page renders but nothing is translated. Serve it over HTTPS, e.g. `cloudflared tunnel --url http://localhost:5050`.
- PLaMo needs WebGPU with 16-bit floats and room in memory for its 500 MB. Where it doesn't start, Chrome's built-in translator is used (Android: Chrome 161+).
- Sites that block every automated browser: take a screenshot on the phone and use **Image…**.

## Deploy to Vercel

Import the repo in Vercel (or run `npx vercel deploy`). No settings needed: `vercel.json` serves `public/` as the site and turns `api/capture.js` and `api/img.js` into functions. They share `lib/core.js` with the local server.

- Pages are rendered by `@sparticuz/chromium`, a Chromium build for serverless functions. The build step (`scripts/fetch-fonts.mjs`) bundles Noto fonts for Chinese, Japanese, Korean, Thai, Arabic and Hindi, which that Chromium lacks.
- Screenshots come back inline in the API response, so nothing is stored between requests. MangaDex page images pass through `/api/img` (same-origin, so the browser can read their pixels).
- Vercel limits each response to 4.5 MB and each capture to 60 s, so very long webtoon episodes are cut shorter online (about 20,000 px) than locally (30,000 px).

## Options (environment variables)

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `5050` | HTTP port |
| `HOST` | `127.0.0.1` | Bind address (`0.0.0.0` to use it from your phone on the same network) |
| `CHROME_PATH` | auto | Browser used for rendering |
| `MAX_PAGE_HEIGHT` | `30000` | Pages taller than this (CSS px) are cut; long pages are captured in 4000 px pieces |
| `MAX_CONCURRENT` | `2` | Parallel page captures |
| `MAX_RESPONSE_BYTES` | 80 MB local, 3 MB on Vercel | Image bytes per capture before a long page is cut |
| `ALLOW_PRIVATE` | off | `1` allows capturing localhost/LAN addresses (blocked by default to prevent SSRF) |
| `IMG_FALLBACK` | on | `0` stops `/api/img` fetching images from sites other than MangaDex for the bookmarklet |
| `KEEP_OVERLAYS` | off | `1` keeps cookie banners and modals (by default they're accepted or removed before capture) |

## Limits

- OCR quality depends on text size: keep **2× · sharp** for small text.
- Vietnamese can be translated into, not from: no PaddleOCR model has its tone marks.
- Pages behind logins can't be captured. Screenshot them yourself and drop the image instead.
- Auto-detect uses the page's `<html lang>` (or the chapter language on MangaDex). A site's UI language can differ from the text in its images; then pick the source language yourself.

## Licenses

Built with PLaMo. [PLaMo 3 Translate 0.8B](https://huggingface.co/pfnet/plamo-3-translate-0.8b) by Preferred Networks is under the [PLaMo Community License](https://plamo.preferredai.jp/info/plamo-community-license-en): free for personal and non-commercial use; commercial use needs registration with Preferred Networks first. The browser build is a community conversion ([chiro0318/plamo-3-translate-0.8b-onnx-webgpu](https://huggingface.co/chiro0318/plamo-3-translate-0.8b-onnx-webgpu)), pinned in `public/modelcache.js`. PaddleOCR models are Apache 2.0.
