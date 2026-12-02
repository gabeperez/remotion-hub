// Renders re.motion's icons, share card and iPhone splash screens into brand/.
// Run: bun scripts/make-brand.mjs   (uses the playwright-core dev dependency)
//      add --no-thumbs for a share card without your project thumbnails (what ships in the repo)
import { chromium } from "playwright-core";
import { mkdirSync, readdirSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const HUB = join(import.meta.dir ?? new URL(".", import.meta.url).pathname, "..");
const OUT = join(HUB, "brand");
mkdirSync(OUT, { recursive: true });

// The mark: a play triangle leaving motion streaks. `pad` shrinks it into the
// maskable safe zone; `bg` false draws just the mark (for the share card).
const mark = ({ size, rounded = true, pad = 0 }) => {
  const s = 64;
  const k = 1 - pad * 2;
  const o = (s * pad);
  const t = (x) => (o + x * k).toFixed(2);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 64 64">
  <defs>
    <linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#1e8fff"/><stop offset=".55" stop-color="#3f5cff"/><stop offset="1" stop-color="#7a3cf0"/></linearGradient>
    <radialGradient id="shine" cx=".3" cy=".2" r=".9"><stop offset="0" stop-color="#fff" stop-opacity=".28"/><stop offset=".6" stop-color="#fff" stop-opacity="0"/></radialGradient>
  </defs>
  <rect width="64" height="64" rx="${rounded ? 15 : 0}" fill="url(#g)"/>
  <rect width="64" height="64" rx="${rounded ? 15 : 0}" fill="url(#shine)"/>
  <g stroke="#fff" stroke-linecap="round" stroke-width="${(3.6 * k).toFixed(2)}">
    <line x1="${t(11)}" y1="${t(25)}" x2="${t(20)}" y2="${t(25)}" stroke-opacity=".55"/>
    <line x1="${t(7)}" y1="${t(32)}" x2="${t(20)}" y2="${t(32)}" stroke-opacity=".8"/>
    <line x1="${t(11)}" y1="${t(39)}" x2="${t(20)}" y2="${t(39)}" stroke-opacity=".55"/>
  </g>
  <path d="M${t(25)} ${t(17.5)} L${t(50)} ${t(32)} L${t(25)} ${t(46.5)} Z" fill="#fff" stroke="#fff" stroke-width="${(3 * k).toFixed(2)}" stroke-linejoin="round"/>
</svg>`;
};

// Project thumbnails for the share card, newest first.
const thumbs = (() => {
  const dir = join(HUB, ".data", "thumbs");
  if (process.argv.includes("--no-thumbs") || !existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".jpg"))
    .slice(0, 4)
    .map((f) => `data:image/jpeg;base64,${readFileSync(join(dir, f)).toString("base64")}`);
})();

// Single quotes: this lands inside style="…" attributes.
const FONT = `-apple-system, BlinkMacSystemFont, 'SF Pro Display', 'Inter', system-ui, sans-serif`;
const wordmark = (px) =>
  `<div style="font:800 ${px}px/1 ${FONT};letter-spacing:-0.035em;color:#fff">re<span style="color:#4f8dff">.</span>motion</div>`;

const og = `<html><body style="margin:0;width:1200px;height:630px;overflow:hidden;background:#0b0c10;font-family:${FONT};position:relative">
  <div style="position:absolute;inset:0;background:radial-gradient(700px 420px at 18% 30%,rgba(30,143,255,.30),transparent 70%),radial-gradient(600px 400px at 95% 110%,rgba(122,60,240,.30),transparent 70%)"></div>
  <div style="position:absolute;left:80px;top:150px;display:flex;align-items:center;gap:30px">${mark({ size: 132 })}${wordmark(104)}</div>
  <div style="position:absolute;left:84px;top:330px;width:560px;color:#e9ecf3;font:600 40px/1.18 ${FONT};letter-spacing:-0.02em">Your Remotion studios, on the Mac and in your pocket.</div>
  <div style="position:absolute;left:84px;top:460px;color:#8d96a8;font:500 24px/1.4 ${FONT}">Edit on the canvas · chat with Claude · proofread · render</div>
  <div style="position:absolute;right:-40px;top:70px;width:520px;height:520px">
    ${thumbs
      .map(
        (src, i) =>
          `<img src="${src}" style="position:absolute;width:300px;height:188px;object-fit:cover;border-radius:18px;border:2px solid rgba(255,255,255,.12);box-shadow:0 24px 60px rgba(0,0,0,.55);left:${[40, 210, 30, 200][i]}px;top:${[20, 90, 250, 320][i]}px;rotate:${[-6, 4, 3, -4][i]}deg"/>`,
      )
      .join("")}
  </div>
</body></html>`;

const splash = (w, h, dpr) => `<html><body style="margin:0;width:${w}px;height:${h}px;background:#0c0d10;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:${18}px;font-family:${FONT}">
  ${mark({ size: 96 })}${wordmark(34)}
</body></html>`;

const browser = await chromium.launch({ headless: true });
const shot = async (html, w, h, file, dpr = 1) => {
  const page = await browser.newPage({ viewport: { width: w, height: h }, deviceScaleFactor: dpr });
  await page.setContent(html);
  await page.waitForTimeout(150);
  await page.screenshot({ path: join(OUT, file), omitBackground: false });
  await page.close();
};
const iconPage = (svg, px) => `<html><body style="margin:0;width:${px}px;height:${px}px;overflow:hidden">${svg}</body></html>`;

writeFileSync(join(OUT, "icon.svg"), mark({ size: 64 }));
writeFileSync(join(HUB, "favicon.svg"), mark({ size: 64 }));
// iOS rounds the corners itself, so the touch icon is square and full-bleed.
for (const [file, px, opts] of [
  ["apple-touch-icon.png", 180, { rounded: false }],
  ["icon-192.png", 192, {}],
  ["icon-512.png", 512, {}],
  ["icon-maskable-512.png", 512, { rounded: false, pad: 0.12 }],
  ["favicon-32.png", 32, {}],
  ["favicon-16.png", 16, {}],
]) {
  await shot(iconPage(mark({ size: px, ...opts }), px), px, px, file);
}
await shot(og, 1200, 630, "og.png");
// iPhone launch screens for the Home Screen app (CSS px × DPR = device px).
const SPLASH = [
  [393, 852, 3], // 14 Pro / 15 / 15 Pro / 16
  [402, 874, 3], // 16 Pro
  [430, 932, 3], // 14 Pro Max / 15 Plus / 15 Pro Max / 16 Plus
  [440, 956, 3], // 16 Pro Max
  [390, 844, 3], // 12 / 13 / 14
  [375, 812, 3], // X / XS / 11 Pro / 12 mini / 13 mini
  [414, 896, 2], // 11 / XR
];
for (const [w, h, dpr] of SPLASH) await shot(splash(w, h, dpr), w, h, `splash-${w}x${h}@${dpr}x.png`, dpr);
await browser.close();
writeFileSync(join(OUT, "splash.json"), JSON.stringify(SPLASH));
console.log(`brand/ written: icons, og.png (${thumbs.length} thumbnails), ${SPLASH.length} splash screens`);
