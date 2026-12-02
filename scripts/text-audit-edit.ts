// Phase 2 of text-audit.mjs: try the real editor on a throwaway copy of each
// project, once per on-screen text block. Usage: bun scripts/text-audit-edit.ts <audit.json>
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { editAnyText } from "../editor/ops";

type Entry = { project: string; path: string; comp: string; stack: string | null; texts: { text: string; frame: number }[] };
const file = process.argv[2];
const audit = JSON.parse(readFileSync(file, "utf8")) as Entry[];

const COPY = ["src", "package.json", "tsconfig.json", "remotion.config.ts", ".prettierrc", ".prettierrc.json", "prettier.config.js", "prettier.config.mjs"];
const fresh = (from: string, to: string) => {
  rmSync(to, { recursive: true, force: true });
  for (const f of COPY) if (existsSync(join(from, f))) cpSync(join(from, f), join(to, f), { recursive: true });
};
// Same number of words and lines: change the last character of the last word.
// Change the last letter or digit (what a person edits), keeping words and lines the same.
const mutate = (t: string) => t.replace(/([\p{L}\p{N}])([^\p{L}\p{N}]*)$/u, (_: string, c: string, rest: string) => `${c === "Q" ? "W" : "Q"}${rest}`);

type Result = { project: string; comp: string; frame: number; text: string; outcome: "edited" | "choice" | "error" | "nochange"; detail?: string };
const results: Result[] = [];
const work = mkdtempSync(join(tmpdir(), "text-audit-"));
for (const e of audit) {
  const root = join(work, e.project);
  e.path = e.path.replace(/^~(?=\/)/, homedir());
  for (const { text, frame } of e.texts) {
    fresh(e.path, root);
    try {
      const r = (await editAnyText(root, { oldText: text, newText: mutate(text), compStack: e.stack ?? undefined })) as {
        changed: boolean;
        needsChoice?: { candidates: unknown[] };
      };
      results.push({
        project: e.project, comp: e.comp, frame, text,
        outcome: r.needsChoice ? "choice" : r.changed ? "edited" : "nochange",
        detail: r.needsChoice ? `${r.needsChoice.candidates.length} candidates` : undefined,
      });
    } catch (err) {
      results.push({ project: e.project, comp: e.comp, frame, text, outcome: "error", detail: (err as Error).message });
    }
  }
}
rmSync(work, { recursive: true, force: true });

writeFileSync(file.replace(/\.json$/, "-results.json"), JSON.stringify(results, null, 2));
const by = (o: Result["outcome"]) => results.filter((r) => r.outcome === o);
console.log(`\n${results.length} text blocks: ${by("edited").length} edit fine, ${by("choice").length} ask which one, ${by("error").length} ERROR, ${by("nochange").length} no change`);
for (const r of [...by("error"), ...by("nochange")]) console.log(`  ✗ ${r.project}/${r.comp} @${r.frame}: ${JSON.stringify(r.text.slice(0, 60))}\n      ${r.detail ?? r.outcome}`);
