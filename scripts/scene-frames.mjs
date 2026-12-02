// Render specific frames of one composition, bundling once (for the music
// brief: one small image per scene so the model can see the video).
//
//   node scripts/scene-frames.mjs <projectRoot> <composition> <outDir> <frame,frame,...> [--width=480]
//
// Writes <outDir>/<frame>.jpg. Deletes its temporary bundle when done.
import { createRequire } from "node:module";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

const [root, compId, outDir, list, ...flags] = process.argv.slice(2);
const width = Number(flags.find((f) => f.startsWith("--width="))?.split("=")[1] ?? 480);
const frames = String(list ?? "").split(",").map(Number).filter((n) => Number.isFinite(n) && n >= 0);
if (!root || !compId || !outDir || !frames.length) {
  console.error("usage: scene-frames.mjs <projectRoot> <composition> <outDir> <f1,f2,...> [--width=480]");
  process.exit(2);
}
const req = createRequire(join(root, "package.json"));
const { bundle } = req("@remotion/bundler");
const { selectComposition, renderStill, openBrowser } = req("@remotion/renderer");
const entry = (() => {
  for (const c of ["remotion.config.ts", "remotion.config.js"]) {
    const f = join(root, c);
    if (!existsSync(f)) continue;
    const m = readFileSync(f, "utf8").match(/setEntryPoint\(\s*["'`]([^"'`]+)["'`]\s*\)/);
    if (m) return join(root, m[1]);
  }
  return ["src/index.ts", "src/index.tsx", "src/index.js"].map((f) => join(root, f)).find(existsSync);
})();

mkdirSync(outDir, { recursive: true });
const serveUrl = await bundle({ entryPoint: entry, publicDir: join(root, "public"), onProgress: () => {} });
const browser = await openBrowser("chrome");
try {
  const composition = await selectComposition({ serveUrl, id: compId, puppeteerInstance: browser, logLevel: "error" });
  const scale = Math.min(1, width / composition.width);
  for (const frame of frames) {
    await renderStill({
      serveUrl,
      composition,
      frame: Math.min(frame, composition.durationInFrames - 1),
      output: join(outDir, `${frame}.jpg`),
      imageFormat: "jpeg",
      jpegQuality: 70,
      scale,
      puppeteerInstance: browser,
      logLevel: "error",
      overwrite: true,
    });
  }
  console.log(`rendered ${frames.length} frame(s)`);
} finally {
  await browser.close({ silent: true });
  rmSync(serveUrl, { recursive: true, force: true }); // bundle() never cleans up $TMPDIR
}
