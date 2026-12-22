// Build step for Vercel: the serverless Chromium only ships Latin/Greek/Cyrillic
// fonts, so Japanese, Chinese, Korean, Thai, Arabic and Hindi pages would render
// as empty boxes (and give OCR nothing to read). Downloads Noto fonts into fonts/,
// which vercel.json bundles with the capture function. Not needed locally.
import { mkdir, stat, writeFile } from 'node:fs/promises';

const FONTS = {
  'NotoSansCJK-Regular.ttc': 'https://github.com/notofonts/noto-cjk/raw/main/Sans/OTC/NotoSansCJK-Regular.ttc',
  'NotoSansThai.ttf': 'https://github.com/google/fonts/raw/main/ofl/notosansthai/NotoSansThai%5Bwdth,wght%5D.ttf',
  'NotoSansArabic.ttf': 'https://github.com/google/fonts/raw/main/ofl/notosansarabic/NotoSansArabic%5Bwdth,wght%5D.ttf',
  'NotoSansDevanagari.ttf': 'https://github.com/google/fonts/raw/main/ofl/notosansdevanagari/NotoSansDevanagari%5Bwdth,wght%5D.ttf',
};

if (!process.env.VERCEL && !process.argv.includes('--force')) {
  console.log('fetch-fonts: skipped (only needed for the Vercel build; pass --force to run anyway).');
  process.exit(0);
}

await mkdir('fonts', { recursive: true });
for (const [name, url] of Object.entries(FONTS)) {
  const file = `fonts/${name}`;
  if (await stat(file).then((s) => s.size > 0, () => false)) continue;
  const r = await fetch(url);
  if (!r.ok) throw new Error(`fetch-fonts: ${name} returned HTTP ${r.status}`);
  const buf = Buffer.from(await r.arrayBuffer());
  await writeFile(file, buf);
  console.log(`fetch-fonts: ${name} (${(buf.length / 1e6).toFixed(1)} MB)`);
}
