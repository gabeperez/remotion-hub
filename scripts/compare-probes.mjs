// Compare two render-probe outputs pixel by pixel.
//   node scripts/compare-probes.mjs <beforeDir> <afterDir>   → JSON on stdout, exit 1 if different
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { PNG } = require("pngjs");
const [a, b] = process.argv.slice(2).filter((x) => !x.startsWith("--"));
// --noise=<json>: frames measured as noisy when rendering UNCHANGED code twice
// (video decoding isn't bit-exact), as { "<comp>/<frame>": changedPixels }.
// Only those frames get an allowance, bounded to 4x the measured noise and to
// small shade differences; every other frame must match exactly.
const noiseArg = process.argv.find((x) => x.startsWith("--noise="));
const noise = noiseArg ? JSON.parse(readFileSync(noiseArg.slice(8), "utf8")) : {};
const ma = JSON.parse(readFileSync(join(a, "manifest.json"), "utf8"));
const mb = JSON.parse(readFileSync(join(b, "manifest.json"), "utf8"));

const diffs = [];
let frames = 0;
for (const ca of ma.compositions) {
  const cb = mb.compositions.find((c) => c.id === ca.id);
  if (!cb) {
    diffs.push({ comp: ca.id, problem: "missing after" });
    continue;
  }
  const errsBefore = new Set(ca.errors.map((e) => e.frame));
  for (const e of cb.errors) if (!errsBefore.has(e.frame)) diffs.push({ comp: ca.id, frame: e.frame, problem: `render error: ${e.error}` });
  for (const frame of ca.frames) {
    const fa = join(a, ca.id, `${frame}.png`);
    const fb = join(b, ca.id, `${frame}.png`);
    if (!existsSync(fa) || !existsSync(fb)) continue;
    frames++;
    const pa = PNG.sync.read(readFileSync(fa));
    const pb = PNG.sync.read(readFileSync(fb));
    if (pa.width !== pb.width || pa.height !== pb.height) {
      diffs.push({ comp: ca.id, frame, problem: "size changed" });
      continue;
    }
    let changed = 0;
    let maxDelta = 0;
    for (let i = 0; i < pa.data.length; i += 4) {
      const d = Math.max(
        Math.abs(pa.data[i] - pb.data[i]),
        Math.abs(pa.data[i + 1] - pb.data[i + 1]),
        Math.abs(pa.data[i + 2] - pb.data[i + 2]),
        Math.abs(pa.data[i + 3] - pb.data[i + 3]),
      );
      if (d > 2) changed++;
      if (d > maxDelta) maxDelta = d;
    }
    const allowed = noise[`${ca.id}/${frame}`];
    if (changed > 0 && allowed && changed <= Math.max(4 * allowed, 40) && maxDelta <= 48) continue;
    if (changed > 0) diffs.push({ comp: ca.id, frame, changedPixels: changed, maxDelta });
  }
}
console.log(JSON.stringify({ frames, diffs }, null, 2));
process.exit(diffs.length ? 1 : 0);
