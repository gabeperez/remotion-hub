// Can every piece of on-screen text be edited from the canvas?
//
//   node scripts/text-audit.mjs [project-id ...] [--frames=16]
//
// 1. Opens every composition through the hub (Chrome, bridge socket mocked)
//    and collects the text blocks the panel's Text tab would list, at sample
//    frames across the timeline.
// 2. For each block, runs the REAL text editor (editAnyText) on a throwaway
//    copy of the project (bun scripts/text-audit-edit.ts), so nothing live is
//    touched, and records: edited / needs a choice / error.
// Writes .data/text-audit.json and prints failures grouped by reason.
import { createRequire } from "node:module";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright-core");

const HUB = "http://127.0.0.1:4480";
const HERE = dirname(new URL(import.meta.url).pathname);
const args = process.argv.slice(2);
const only = args.filter((a) => !a.startsWith("--"));
const FRAMES = Number(args.find((a) => a.startsWith("--frames="))?.split("=")[1] ?? 16);

const projects = (await (await fetch(`${HUB}/api/projects`)).json()).filter((p) => !p.missing && (!only.length || only.includes(p.id)));
const wasRunning = new Set(projects.filter((p) => p.running).map((p) => p.id));
const browser = await chromium.launch({ headless: true });
const collected = [];
for (const p of projects) {
  for (const comp of p.compositions ?? []) {
    const ctx = await browser.newContext({ viewport: { width: 1600, height: 1000 }, extraHTTPHeaders: { "x-forwarded-host": "re.motion", "x-rb-smoke": "1" } });
    await ctx.routeWebSocket(/\/bridge\/ws/, () => {});
    const page = await ctx.newPage();
    try {
      await page.goto(`${HUB}/${encodeURIComponent(comp.id)}`, { waitUntil: "domcontentloaded", timeout: 180_000 });
      await page.waitForFunction(() => window.__reBridge?.tools.size > 0 && window.__reBridge.debugTextBlocks, null, { timeout: 120_000 });
      await page.waitForTimeout(1500);
      const stack = await page.evaluate(async () => (await window.__reBridge.tools.get("get_composition").execute({}))?.stack ?? null);
      const texts = new Map();
      for (let i = 0; i < FRAMES; i++) {
        const frame = Math.round((i * (comp.frames - 1)) / Math.max(1, FRAMES - 1));
        await page.evaluate((f) => window.__reBridge.tools.get("seek_to_frame").execute({ frame: f }), frame);
        await page.waitForTimeout(500);
        for (const t of await page.evaluate(() => window.__reBridge.debugTextBlocks())) if (!texts.has(t)) texts.set(t, frame);
      }
      collected.push({ project: p.id, path: p.path, comp: comp.id, stack, texts: [...texts].map(([text, frame]) => ({ text, frame })) });
      console.log(`${p.id} / ${comp.id}: ${texts.size} text blocks`);
    } catch (e) {
      console.log(`${p.id} / ${comp.id}: couldn't collect (${String(e.message).split("\n")[0]})`);
    }
    await ctx.close();
  }
  if (!wasRunning.has(p.id)) await fetch(`${HUB}/api/stop/${encodeURIComponent(p.id)}`, { method: "POST", headers: { "x-hub": "1" } }).catch(() => 0);
}
await browser.close();

const out = join(HERE, "..", ".data", "text-audit.json");
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify(collected, null, 2));
const r = spawnSync("bun", [join(HERE, "text-audit-edit.ts"), out], { stdio: "inherit" });
process.exit(r.status ?? 1);
