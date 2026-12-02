// Render sample frames of every composition in a project, for before/after
// pixel comparisons (layers verification, smoke tests).
//
//   node scripts/render-probe.mjs <projectRoot> <outDir> [--frames=12] [--scale=0.5]
//
// Uses the project's own @remotion/bundler and @remotion/renderer. Writes
// <outDir>/<composition>/<frame>.png and <outDir>/manifest.json.
import { createRequire } from "node:module";
import { mkdirSync, writeFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

const [root, outDir, ...flags] = process.argv.slice(2);
if (!root || !outDir) {
  console.error("usage: render-probe.mjs <projectRoot> <outDir> [--frames=12] [--scale=0.5] [--only=Comp,Comp]");
  process.exit(2);
}
const flag = (k, d) => flags.find((f) => f.startsWith(`--${k}=`))?.split("=")[1] ?? d;
const FRAMES = Number(flag("frames", 12));
const SCALE = Number(flag("scale", 0.5));
const ONLY = flag("only", "") ? new Set(flag("only", "").split(",")) : null;
// Renderer backend; Remotion's default unless --gl=swangle|angle|… is given.
const GL = flag("gl", null);

const req = createRequire(join(root, "package.json"));
const { bundle } = req("@remotion/bundler");
const { getCompositions, renderStill, openBrowser } = req("@remotion/renderer");

// Same entry point Studio uses.
const entry = (() => {
  for (const c of ["remotion.config.ts", "remotion.config.js"]) {
    const f = join(root, c);
    if (!existsSync(f)) continue;
    const m = readFileSync(f, "utf8").match(/setEntryPoint\(\s*["'`]([^"'`]+)["'`]\s*\)/);
    if (m) return join(root, m[1]);
  }
  return ["src/index.ts", "src/index.tsx", "src/index.js"].map((f) => join(root, f)).find(existsSync);
})();

const t0 = Date.now();
const serveUrl = await bundle({ entryPoint: entry, publicDir: join(root, "public"), onProgress: () => {} });
const browser = await openBrowser("chrome", { chromiumOptions: GL ? { gl: GL } : {} });
const comps = (await getCompositions(serveUrl, { puppeteerInstance: browser, logLevel: "error" })).filter(
  (c) => !ONLY || ONLY.has(c.id),
);
const manifest = { root, at: new Date().toISOString(), compositions: [] };
for (const comp of comps) {
  const n = Math.min(FRAMES, comp.durationInFrames);
  const frames = [...new Set(Array.from({ length: n }, (_, i) => Math.round((i * (comp.durationInFrames - 1)) / Math.max(1, n - 1))))];
  const dir = join(outDir, comp.id);
  mkdirSync(dir, { recursive: true });
  const errors = [];
  for (const frame of frames) {
    try {
      await renderStill({
        serveUrl,
        composition: comp,
        frame,
        output: join(dir, `${frame}.png`),
        imageFormat: "png",
        scale: SCALE,
        puppeteerInstance: browser,
        logLevel: "error",
        overwrite: true,
        chromiumOptions: GL ? { gl: GL } : {},
      });
    } catch (e) {
      errors.push({ frame, error: String(e?.message ?? e).split("\n")[0] });
    }
  }
  manifest.compositions.push({ id: comp.id, frames, errors });
  console.log(`${comp.id}: ${frames.length} frames${errors.length ? `, ${errors.length} ERRORS` : ""}`);
}
await browser.close({ silent: true });
rmSync(serveUrl, { recursive: true, force: true }); // bundle() never cleans up $TMPDIR
manifest.seconds = Math.round((Date.now() - t0) / 1000);
writeFileSync(join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2));
