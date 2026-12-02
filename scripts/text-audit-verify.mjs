// Prove that canvas text edits change the RIGHT text: for a sample of edits,
// apply the edit to a throwaway copy, render the exact frame the text was seen
// on, and check the picture changed there (an edit that hit a look-alike string
// somewhere else would leave that frame identical).
//
//   node scripts/text-audit-verify.mjs <samples.json>
//   samples: [{ project, path, comp, stack, frame, text }]
import { createRequire } from "node:module";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";

const require = createRequire(import.meta.url);
const { PNG } = require("pngjs");
const HERE = dirname(new URL(import.meta.url).pathname);
const samples = JSON.parse(readFileSync(process.argv[2], "utf8"));
const work = mkdtempSync(join(tmpdir(), "text-verify-"));
// Change the last letter or digit (what a person edits), keeping words and lines the same.
const mutate = (t) => t.replace(/([\p{L}\p{N}])([^\p{L}\p{N}]*)$/u, (_, c, rest) => `${c === "Q" ? "W" : "Q"}${rest}`);

const renderAt = async (root, comp, frame, out) => {
  const req = createRequire(join(root, "package.json"));
  const { bundle } = req("@remotion/bundler");
  const { selectComposition, renderStill } = req("@remotion/renderer");
  const serveUrl = await bundle({ entryPoint: join(root, "src/index.ts"), publicDir: join(root, "public"), onProgress: () => {} });
  try {
    const composition = await selectComposition({ serveUrl, id: comp, logLevel: "error" });
    await renderStill({ serveUrl, composition, frame, output: out, imageFormat: "png", scale: 0.5, logLevel: "error", overwrite: true });
  } finally {
    rmSync(serveUrl, { recursive: true, force: true }); // bundle() never cleans up $TMPDIR
  }
};
const changedPixels = (a, b) => {
  const pa = PNG.sync.read(readFileSync(a));
  const pb = PNG.sync.read(readFileSync(b));
  let n = 0;
  for (let i = 0; i < pa.data.length; i += 4) if (Math.abs(pa.data[i] - pb.data[i]) + Math.abs(pa.data[i + 1] - pb.data[i + 1]) + Math.abs(pa.data[i + 2] - pb.data[i + 2]) > 30) n++;
  return n;
};

let ok = 0;
for (const [i, s] of samples.entries()) {
  const src = s.path.replace(/^~(?=\/)/, homedir());
  const copy = join(work, `${s.project}-${i}`);
  for (const f of ["src", "package.json", "tsconfig.json", "remotion.config.ts", ".prettierrc"]) if (existsSync(join(src, f))) cpSync(join(src, f), join(copy, f), { recursive: true });
  symlinkSync(join(src, "node_modules"), join(copy, "node_modules"));
  if (existsSync(join(src, "public"))) symlinkSync(join(src, "public"), join(copy, "public"));
  const edit = spawnSync("bun", ["-e", `
    import { editAnyText } from ${JSON.stringify(join(HERE, "../editor/ops.ts"))};
    const r = await editAnyText(${JSON.stringify(copy)}, { oldText: ${JSON.stringify(s.text)}, newText: ${JSON.stringify(mutate(s.text))}, compStack: ${JSON.stringify(s.stack)} });
    console.log(JSON.stringify(r));`], { encoding: "utf8" });
  let verdict;
  try {
    const before = join(work, `b-${i}.png`);
    const after = join(work, `a-${i}.png`);
    // The text was in the page at s.frame but may still be fading or typing in:
    // look at that frame and the next second and a half.
    let n = 0;
    let at = s.frame;
    for (const f of [s.frame, s.frame + 15, s.frame + 30, s.frame + 45]) {
      at = f;
      try {
        await renderAt(src, s.comp, f, before);
        await renderAt(copy, s.comp, f, after);
      } catch {
        break; // past the end
      }
      n = changedPixels(before, after);
      if (n > 0) break;
    }
    verdict = n > 0 ? `✓ visible change (${n} px at ${at})` : "✗ NO visible change nearby (edited the wrong place?)";
    if (n > 0) ok++;
  } catch (e) {
    verdict = `? render failed: ${String(e.message).split("\n")[0]}`;
  }
  console.log(`${verdict}  ${s.project}/${s.comp}@${s.frame} ${JSON.stringify(s.text.slice(0, 40))}  edit=${edit.stdout.trim().slice(0, 80)}`);
}
rmSync(work, { recursive: true, force: true });
console.log(`\n${ok}/${samples.length} edits visibly changed the right frame`);
