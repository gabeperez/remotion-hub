// Does this Remotion version still work with re.motion's timeline editing?
// The upgrade gate (upgrade.ts) runs it against a throwaway project built from
// scripts/compat at the candidate version, with its Studio opened through the hub:
//
//   node scripts/studio-compat.mjs <projectDir> <studioUrl>/Legacy
//
// It drags, trims and ✂-splits each kind of clip like a person would and checks
// what lands in src/Legacy.tsx. Last line: "PASS" or "FAIL: <cases>".
import { createRequire } from "node:module";
import { readFileSync, writeFileSync } from "node:fs";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright-core");

const [dir, url] = process.argv.slice(2);
const FILE = `${dir}/src/Legacy.tsx`;
const ORIG = readFileSync(FILE, "utf8");
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const failures = [];
const check = (name, ok, detail) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : ` (${detail})`}`);
  if (!ok) failures.push(name);
};

const b = await chromium.launch({ headless: true });
try {
  const page = await (await b.newContext({ viewport: { width: 1600, height: 1500 } })).newPage();
  page.on("pageerror", (e) => console.log("pageerror", e.message));
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 180_000 });
  await page.waitForFunction(() => window.__reBridge?.tools.size > 0 && window.__reBridge.debugTimeline, null, { timeout: 180_000 });
  await wait(6000);

  const reset = async () => {
    if (readFileSync(FILE, "utf8") !== ORIG) {
      writeFileSync(FILE, ORIG);
      await wait(6000);
    }
  };
  const status = () => page.evaluate(() => document.querySelector(".rb-status")?.textContent ?? "");
  const bars = () =>
    page.evaluate(() =>
      [...document.querySelectorAll("[data-timeline-marquee-item]")]
        .map((el) => {
          const h = window.__reBridge.debugTimeline.barAt(el);
          const r = el.getBoundingClientRect();
          return h && { type: h.s.type, label: el.getAttribute("aria-label"), own: !h.props.fromCanUpdate, x: r.left, w: r.width, y: r.top + r.height / 2 };
        })
        .filter(Boolean)
        .sort((a, b) => a.y - b.y),
    );
  const hover = async (x, y) => {
    await page.mouse.move(x, y);
    await wait(1500);
  };
  const drag = async (x0, x1, y) => {
    await hover(x0, y);
    await page.mouse.down();
    await wait(200);
    await page.mouse.move((x0 + x1) / 2, y, { steps: 4 });
    await page.mouse.move(x1, y, { steps: 4 });
    await page.mouse.up();
    await wait(5000);
  };
  const find = (B, pred, name) => {
    const r = B.find(pred);
    if (!r) throw new Error(`no ${name} bar among ${JSON.stringify(B.map((x) => [x.type, x.label, Math.round(x.x), Math.round(x.w)]))}`);
    return r;
  };
  // Two tries: right after a file reset Studio may still be re-rendering the
  // timeline, so a single miss is noise. A real break fails both.
  const run = async (name, act, expect) => {
    let detail = "";
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await act(await bars());
        const now = readFileSync(FILE, "utf8");
        if (expect(now)) {
          await reset();
          return check(name, true);
        }
        detail = `${await status()} | ${now.split("\n").filter((l) => !ORIG.includes(l)).join(" / ") || "no change"}`;
      } catch (e) {
        detail = e.message;
      }
      await reset();
      await wait(3000);
    }
    check(name, false, detail);
  };

  const B0 = await bars();
  check("Studio internals: bars, types and drag status readable", B0.length >= 6 && B0.some((x) => x.type === "audio") && B0.some((x) => x.type === "sequence") && B0.some((x) => !x.own), JSON.stringify(B0));

  // Remotion 4.0.541+ natively drags <Sequence> when `from` is omitted (so Studio sets
  // fromCanUpdate=true on the first sequence). Test re.motion's computed-timing drag on
  // the second <Sequence from={f(3)} durationInFrames={f(1.5)}> whose `from` is computed.
  await run(
    "move a <Sequence> with computed timing",
    async (B) => {
      const r =
        B.find((x) => x.type === "sequence" && x.x > 700 && x.x < 900 && x.w > 180) ??
        find(B, (x) => x.type === "sequence" && x.x < 400 && x.w < 400 && x.w > 200, "computed sequence");
      await drag(r.x + r.w / 2, r.x + r.w / 2 + 60, r.y);
    },
    (s) =>
      /<Sequence (?=[^>]*from=\{f\(3\) \+ \d+\})(?=[^>]*durationInFrames=\{f\(1\.5\)\})[^>]*>/.test(s) ||
      /<Sequence (?=[^>]*durationInFrames=\{f\(2\)\})(?=[^>]*from=\{\d+\})[^>]*>/.test(s),
  );
  await run(
    "trim an older <Audio> inside a <Sequence>",
    async (B) => {
      const r = find(B, (x) => x.type === "audio" && x.x < 335 && x.w < 400, "audio in first sequence");
      await drag(r.x + r.w - 3, r.x + r.w - 53, r.y);
    },
    (s) => /<Sequence durationInFrames=\{\d+\}><Audio src=\{staticFile\("test-track.wav"\)\} trimBefore=\{f\(vo\.trim\)\}/.test(s),
  );
  await run(
    "trim a bare older <Audio> (wraps it)",
    async (B) => {
      const r = find(B, (x) => x.type === "audio" && x.w > 1000, "bare audio");
      await drag(r.x + r.w - 3, r.x + r.w - 103, r.y);
    },
    (s) => /<Sequence durationInFrames=\{\d+\} layout="none">/.test(s),
  );
  await run(
    "trim the start of an @remotion/media clip",
    async (B) => {
      const r = find(B, (x) => x.label === "<Audio>", "@remotion/media audio");
      await drag(r.x + 3, r.x + 53, r.y);
    },
    (s) => /from=\{f\(1\) \+ \d+\} durationInFrames=\{\d+\} trimBefore=\{f\(vo\.trim\) \+ \d+\}/.test(s),
  );
  await run(
    "✂ split a <Sequence> at the playhead",
    async () => {
      await page.evaluate(() => window.__reBridge.tools.get("seek_to_frame").execute({ frame: 100 }));
      await wait(800);
      const r = find(await bars(), (x) => x.type === "sequence" && x.x > 700 && x.x < 900, "second sequence");
      await hover(r.x + 10, r.y);
      const btn = await page.evaluate(() => {
        const e = document.querySelector(".rb-tl-split");
        const r = e?.getBoundingClientRect();
        return !e || e.style.display === "none" ? null : { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      });
      if (!btn) throw new Error("no ✂ button");
      await page.mouse.click(btn.x, btn.y);
      await wait(5000);
    },
    (s) => /from=\{f\(3\) \+ \d+\}/.test(s) && s.split("trimBefore={f(vo.trim + 2)").length >= 3,
  );
  await run(
    "refuse a clip made in a loop",
    async () => {
      await page.evaluate(() => window.__reBridge.tools.get("seek_to_frame").execute({ frame: 0 }));
      await wait(800);
      const r = find(await bars(), (x) => x.type === "sequence" && x.w < 200, "loop sequence");
      await drag(r.x + r.w / 2, r.x + r.w / 2 + 40, r.y);
    },
    (s) => s === ORIG,
  );
  await run(
    "Studio's own drag on a literal clip",
    async (B) => {
      const r = find(B, (x) => x.label === "Lit", "literal clip");
      if (r.own) throw new Error("Studio no longer reports literal timing as draggable");
      await drag(r.x + r.w / 2, r.x + r.w / 2 + 31, r.y);
    },
    (s) => /name="Lit"[\s\S]{0,80}?from=\{(?!150\})\d+\}/.test(s), // Studio may reformat the element
  );
} catch (e) {
  check("Studio loads with the re.motion bridge", false, e.message);
} finally {
  await b.close();
  writeFileSync(FILE, ORIG);
}
console.log(failures.length ? `FAIL: ${failures.join("; ")}` : "PASS");
process.exit(failures.length ? 1 : 0);
