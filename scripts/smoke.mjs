// End-to-end check of every project's Studio through the hub, the way you
// use it: iPhone Safari (WebKit) and desktop Chrome.
//
//   node scripts/smoke.mjs [project-id ...] [--desktop-only|--phone-only] [--keep]
//
// For every composition it loads re.motion/<Composition>, waits for Studio and
// the re.motion panel, seeks through the timeline and fails on:
//   - any uncaught page error (a crashed Studio, a broken panel script),
//   - console errors, and fonts that failed to load,
//   - a missing panel or Studio error overlay.
// Google Fonts are BLOCKED during the run, which proves the hub's font cache
// covers them (the "TypeError: Failed to fetch" failure mode).
// The bridge WebSocket is mocked, so live panels and chats are never touched,
// and the hub doesn't record these visits as "recently opened". Studios this
// script had to boot are stopped again afterwards (unless --keep).
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { chromium, webkit, devices } = require("playwright-core");

const HUB = "http://127.0.0.1:4480";
const args = process.argv.slice(2);
const only = args.filter((a) => !a.startsWith("--"));
const engines = [
  !args.includes("--desktop-only") && { name: "iPhone", type: webkit, ctx: { ...devices["iPhone 15 Pro"] } },
  !args.includes("--phone-only") && { name: "Desktop", type: chromium, ctx: { viewport: { width: 1440, height: 900 } } },
].filter(Boolean);

// Console noise that isn't a failure of ours.
const IGNORE = [/Download the React DevTools/i, /\[HMR\]/, /favicon/i, /bridge\/ws/i, /WebSocket/i];

const projects = (await (await fetch(`${HUB}/api/projects`)).json()).filter(
  (p) => !p.missing && (!only.length || only.includes(p.id)),
);
const wasRunning = new Set(projects.filter((p) => p.running).map((p) => p.id));
const results = [];

for (const eng of engines) {
  const browser = await eng.type.launch({ headless: true });
  for (const p of projects) {
    for (const comp of p.compositions ?? []) {
      const ctx = await browser.newContext({ ...eng.ctx, extraHTTPHeaders: { "x-forwarded-host": "re.motion", "x-rb-smoke": "1" } });
      // Google unreachable: every font must come through the hub's cache.
      await ctx.route(/^https:\/\/fonts\.(gstatic|googleapis)\.com\//, (r) => r.abort());
      // Mock the bridge socket so this run never joins a live panel or chat.
      await ctx.routeWebSocket(/\/bridge\/ws/, () => {});
      // Self-test: pretend the cache shim already ran, so fonts go to (blocked) Google.
      if (args.includes("--no-cache")) await ctx.addInitScript(() => (window.__rbFontCache = true));
      const page = await ctx.newPage();
      const problems = [];
      page.on("pageerror", (e) => problems.push(`page error: ${e.message}`));
      page.on("console", (m) => {
        if (m.type() === "error" && !IGNORE.some((r) => r.test(m.text()))) problems.push(`console: ${m.text().slice(0, 200)}`);
      });
      page.on("requestfailed", (r) => {
        const u = r.url();
        if (/fontcache\//.test(u)) problems.push(`font cache failed: ${u.split("fontcache/")[1]}`);
      });
      const t0 = Date.now();
      try {
        await page.goto(`${HUB}/${encodeURIComponent(comp.id)}`, { waitUntil: "domcontentloaded", timeout: 180_000 });
        await page.waitForFunction(() => window.__reBridge?.client === true && window.__reBridge.tools.size > 0, null, { timeout: 120_000 });
        const frames = [...new Set([0, 0.25, 0.5, 0.75, 1].map((f) => Math.round(f * (comp.frames - 1))))];
        for (const frame of frames) {
          await page.evaluate((frame) => window.__reBridge.tools.get("seek_to_frame")?.execute({ frame }), frame);
          await page.waitForTimeout(700);
        }
        const state = await page.evaluate(async () => {
          await document.fonts.ready;
          const failed = [...document.fonts].filter((f) => f.status === "error").map((f) => `${f.family} ${f.style} ${f.weight}`);
          const overlay = [...document.querySelectorAll("body *")].some(
            (el) => el.children.length === 0 && /^(TypeError|ReferenceError|SyntaxError|Error):/.test(el.textContent?.trim() ?? ""),
          );
          return { failed, overlay, panel: !!document.querySelector(".rb-panel, .rb-mtb, .rb-fab") };
        });
        for (const f of state.failed) problems.push(`font didn't load: ${f}`);
        if (state.overlay) problems.push("Studio shows an error");
        if (!state.panel) problems.push("re.motion panel missing");
      } catch (e) {
        problems.push(`didn't load: ${String(e.message).split("\n")[0]}`);
      }
      results.push({ engine: eng.name, project: p.id, comp: comp.id, seconds: Math.round((Date.now() - t0) / 1000), problems });
      console.log(`${problems.length ? "✗" : "✓"} ${eng.name.padEnd(7)} ${p.id} / ${comp.id}${problems.length ? `\n    ${problems.join("\n    ")}` : ""}`);
      await ctx.close();
    }
  }
  await browser.close();
}

if (!args.includes("--keep")) {
  for (const p of projects) {
    if (!wasRunning.has(p.id)) await fetch(`${HUB}/api/stop/${encodeURIComponent(p.id)}`, { method: "POST", headers: { "x-hub": "1" } }).catch(() => 0);
  }
}
const bad = results.filter((r) => r.problems.length);
// Always keep the last run, so an intermittent failure can be read afterwards.
const { writeFileSync, mkdirSync } = await import("node:fs");
const { join, dirname } = await import("node:path");
const out = join(dirname(new URL(import.meta.url).pathname), "..", ".data", "smoke-last.json");
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify({ at: new Date().toISOString(), passed: results.length - bad.length, failed: bad, results }, null, 2));
console.log(`\n${results.length - bad.length}/${results.length} passed${bad.length ? `, ${bad.length} FAILED` : ""}`);
process.exit(bad.length ? 1 : 0);
