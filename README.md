# Lens Translate

Translates web pages and images in place. The server renders the page; your browser reads the text with OCR, including text inside images, translates it and paints it over the original. No cloud OCR or translation, no API keys.

## Run

```bash
npm install
npm start          # http://localhost:5050
```

Needs Node 22.17+ and Chrome, Edge or Chromium (set `CHROME_PATH` if it isn't found).

The translation model needs **WebGPU** and downloads once, about 500 MB. Where it can't run, Chrome's built-in translator (Chrome 138+) takes over; **Settings → Model** picks it from the start.

## How it works

| Step | Where | How |
|---|---|---|
| Render the page | server | Headless Chrome via `puppeteer-core`, at the width it will be shown. Waits out bot checks, removes cookie walls. JPEG, or WebP on Vercel, where responses must stay small |
| MangaDex chapters | server | Original page images from the MangaDex API |
| Read text | browser | PaddleOCR on ONNX Runtime Web, on WebGPU or the CPU. PP-OCRv6 *small* on desktop (~31 MB), *tiny* on phones (~6 MB), PP-OCRv5 for Korean, Russian, Ukrainian, Arabic, Hindi and Thai. Reads vertical Japanese and Chinese |
| Speech bubbles | browser | `bubbles.js` finds and splits them; bubbles missed by the first pass are read again, cropped and enlarged |
| Translate | browser | PLaMo 3 Translate 0.8B on WebGPU, else Chrome's `Translator`, which also covers Portuguese, Turkish and Ukrainian |
| Paint | browser | Each line is masked with its background colour and the translation fitted into the same boxes |

Only what is near the screen is read and translated. Changing a language doesn't capture the page again.

## Modes

**Live** (default, self-hosted only) opens the real site through a rewriting proxy (`lib/proxy.js`). Page text is translated in place, images get a translated layer, and new content is picked up every second (**Settings → Scan every**).

- Vercel's fair-use guidelines ban proxies, so the deployed site has no Live mode.
- Single-page apps that route by the address bar may not load: use another mode.
- Bot checks can't be passed through the proxy: use the bookmark.
- WebSockets and the requests a page's scripts make (fetch, XHR, beacons, events) go through the server, web workers and blank frames included: the browser enforces that with a policy on every Live response. Images, scripts, frames and forms still load from other sites directly, as before.
- Ads and trackers are answered with an empty response. `LIVE_BLOCK=0` turns that off.
- PDFs opened in Live download instead of showing: the browser shows no PDF in the sandboxed frame.
- Live pages run on an origin of their own, a second port on the same host name (the startup line says which). A site opened in Live can't reach the app, its window or the logins Interact saved.
- Sites opened in Live can still read **each other's** Live data, so don't sign in to anything sensitive there. A hostile page in Live can also read non-HttpOnly cookies of other programs on localhost through a blank frame.
- After a page that hangs, opening another takes about 12 s, with a message (Chrome and Edge only: in Firefox an endless script still freezes the app).

**Interact** (default on Vercel) shows a snapshot; taps are clicked on the real site, and tapping a text field lets you type. Each tap renders the page again, which takes a few seconds.

- The server keeps nothing between requests. Your browser stores each site's cookies and sends them, with your steps, on every capture. **Settings → Forget site** deletes them.
- What you type passes through the server, passwords included. It is never stored.
- CAPTCHAs, two-factor prompts and sites that block datacenters may still refuse: paste a screenshot.

**Read** shows the same snapshot, but tapping a text shows its original.

## Bookmark

Translates images on the site itself, in your own browser, so it also works behind bot checks. Set it up on the start page. The bookmark only loads the script, so it never needs updating.

- Images the browser won't let the script read are fetched by the server through `/api/img`: only the address is sent, without cookies or Referer. Only raster images come back (20 MB each, about 4.4 MB on Vercel), and private addresses are refused. `IMG_FALLBACK=0` turns this off.
- Chrome can share the models (about 550 MB) between sites after one tap; other browsers download them again for each site.
- It can't run on sites whose security policy forbids it, and may not run in Firefox for Android: paste a screenshot.
- To host the app elsewhere, change `APP_ORIGIN` in `public/bookmarklet-link.js` and add the bookmark again.

## Phones

Run `HOST=0.0.0.0 npm start` (Windows PowerShell: `$env:HOST='0.0.0.0'; npm start`) and open the printed address on the phone. Translation needs HTTPS there, for example `cloudflared tunnel --url http://localhost:5050`. Where PLaMo doesn't start, Chrome's translator is used (Android: Chrome 161+).

Live mode needs an address of its own, so through a tunnel it needs a second tunnel to the Live port printed at startup, with `PUBLIC_URL` and `PUBLIC_LIVE_URL` set to the two addresses. Without them Live is off there and Interact is used.

## Deploy to Vercel

Import the repo, or run `npx vercel deploy`. No settings needed.

- `@sparticuz/chromium` renders the pages. `scripts/fetch-fonts.mjs` adds the Chinese, Japanese, Korean, Thai, Arabic and Hindi fonts it lacks.
- Responses are limited to 4.5 MB and captures to 60 s, so long pages are cut sooner: about 20,000 px instead of 30,000.

## Environment variables

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `5050` | HTTP port |
| `HOST` | `127.0.0.1` | `0.0.0.0` opens it to your network |
| `LIVE_PORT` | `PORT` + 10000 | Port for Live mode's own origin; the next nine are tried if it is taken. If none is free, Live is off |
| `PUBLIC_URL` | — | Public address of the app when it is behind a tunnel or port mapping |
| `PUBLIC_LIVE_URL` | — | Public address of Live pages (a second tunnel); needed with `PUBLIC_URL`, or Live is off there |
| `CHROME_PATH` | auto | Browser used for rendering |
| `MAX_PAGE_HEIGHT` | `30000`, Vercel `20000` | Longer pages are cut (CSS px) |
| `MAX_CONCURRENT` | `2`, Vercel `1` | Parallel captures |
| `MAX_RESPONSE_BYTES` | 80 MB, Vercel 3 MB | Image bytes per capture before a page is cut |
| `CAPTURE_BUDGET_MS` | `150000`, Vercel `48000` | Time limit per capture |
| `ALLOW_PRIVATE` | off | `1` allows localhost and LAN addresses (blocked to prevent SSRF, WebSockets included; checked on the address actually connected to) |
| `IMG_FALLBACK` | on | `0` limits `/api/img` to MangaDex |
| `LIVE_BLOCK` | on | `0` lets ads and trackers through in Live mode |
| `KEEP_OVERLAYS` | off | `1` keeps cookie banners and pop-ups |

## Limits

- Small text needs **Settings → Detail → Sharp**.
- Vietnamese can be translated into, not from: no PaddleOCR model has its tone marks.
- Auto-detect trusts the language the page declares. If its images are in another one, pick it yourself.

## Licenses

Built with PLaMo. [PLaMo 3 Translate 0.8B](https://huggingface.co/pfnet/plamo-3-translate-0.8b) by Preferred Networks is under the [PLaMo Community License](https://plamo.preferredai.jp/info/plamo-community-license-en): free for personal and non-commercial use; commercial use needs registration with Preferred Networks first. The browser build is a community conversion ([chiro0318/plamo-3-translate-0.8b-onnx-webgpu](https://huggingface.co/chiro0318/plamo-3-translate-0.8b-onnx-webgpu)), pinned in `public/modelcache.js`. PaddleOCR models are Apache 2.0.
