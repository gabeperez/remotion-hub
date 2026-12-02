/**
 * Apply "every object is a layer" to a project SAFELY: render sample frames of
 * every composition, convert, render again and compare pixel by pixel. Files
 * whose conversion changes a single pixel are found by bisection, left as they
 * were and remembered, so they're never converted later either. The final
 * change is one checkpoint (undoable from the panel's history).
 *
 * Results live in .data/layers/<id>.json. A project with a result has been
 * verified, so later passes (Studio open, after a chat) convert new markup
 * directly, skipping the remembered files.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { layerProject, layerSource } from "./layers";
import { writeFormatted } from "./source";
import type { Snapshots } from "../snapshots";

export type LayersRecord = {
  at: string;
  ok: boolean;
  /** Elements converted in the verified pass. */
  converted: number;
  files: string[];
  /** Files left untouched because converting them changed the picture. */
  unsafe: string[];
  frames: number;
  error?: string;
  /** First pixel differences found (for a failed or partial run). */
  evidence?: unknown[];
};

type Deps = { dataDir: string; snapshots: Snapshots; env: Record<string, string | undefined>; log?: (s: string) => void };
type P = { id: string; path: string };

const HUB = join(import.meta.dir, "..");

export const createLayersJobs = (deps: Deps) => {
  const dir = join(deps.dataDir, "layers");
  mkdirSync(dir, { recursive: true });
  const recordPath = (id: string) => join(dir, `${id}.json`);
  const record = (id: string): LayersRecord | null => {
    try {
      return JSON.parse(readFileSync(recordPath(id), "utf8"));
    } catch {
      return null;
    }
  };
  const log = deps.log ?? ((s: string) => console.log(`layers: ${s}`));
  /** Live progress for the launcher. */
  const status = new Map<string, { state: "queued" | "running" | "done" | "failed"; step: string; record?: LayersRecord }>();

  const node = async (args: string[]) => {
    const proc = Bun.spawn(["nice", "-n", "10", "node", ...args], { cwd: HUB, env: deps.env, stdout: "pipe", stderr: "pipe" });
    const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    return { code: await proc.exited, out, err };
  };
  const probe = async (p: P, out: string) => {
    rmSync(out, { recursive: true, force: true });
    const r = await node(["scripts/render-probe.mjs", p.path, out, "--frames=10", "--scale=0.5"]);
    if (r.code !== 0) throw new Error(`render failed: ${(r.err || r.out).trim().split("\n").slice(-3).join(" ")}`);
    return JSON.parse(readFileSync(join(out, "manifest.json"), "utf8")) as { compositions: { frames: number[] }[] };
  };
  const lastDiffs: unknown[] = [];
  /** Noise measured for the project currently being verified (see compare-probes --noise). */
  let noiseFile: string | null = null;
  const same = async (a: string, b: string) => {
    const r = await node(["scripts/compare-probes.mjs", a, b, ...(noiseFile ? [`--noise=${noiseFile}`] : [])]);
    if (r.code !== 0) {
      try {
        lastDiffs.push(...(JSON.parse(r.out).diffs as unknown[]).slice(0, 3));
      } catch {
        lastDiffs.push(r.err.trim().slice(0, 300));
      }
    }
    return r.code === 0;
  };

  // Crash safety: test edits are journaled, so if the hub stops mid-test
  // (a restart, a crash) the originals are put back on the next start.
  const journalPath = (id: string) => join(dir, `pending-${id}.json`);
  const recover = () => {
    for (const f of readdirSync(dir)) {
      if (!f.startsWith("pending-")) continue;
      try {
        const j = JSON.parse(readFileSync(join(dir, f), "utf8")) as Record<string, string>;
        for (const [file, text] of Object.entries(j)) writeFileSync(file, text);
        log(`restored ${Object.keys(j).length} file(s) left mid-test: ${f}`);
        rmSync(join(dir, f), { force: true });
      } catch (e) {
        // Keep it (renamed) so the originals can still be recovered by hand.
        renameSync(join(dir, f), join(dir, `unrecovered-${f}`));
        log(`COULDN'T restore ${f}: ${(e as Error).message}. Originals kept in ${join(dir, `unrecovered-${f}`)}`);
      }
    }
  };
  recover();

  /** Convert `files` on disk, render, compare with `before`, and put the originals back. */
  const tryFiles = async (p: P, files: string[], originals: Map<string, string>, before: string, work: string) => {
    writeFileSync(journalPath(p.id), JSON.stringify(Object.fromEntries(files.map((f) => [f, originals.get(f)!]))));
    try {
      // Exactly what the final apply writes (same formatter), so what passes here is what ships.
      for (const f of files) await writeFormatted(f, layerSource(f, originals.get(f)!)!.text);
      await probe(p, work);
      return await same(before, work);
    } finally {
      for (const f of files) writeFileSync(f, originals.get(f)!);
      rmSync(journalPath(p.id), { force: true });
    }
  };

  const verifyAndApply = async (p: P): Promise<LayersRecord> => {
    const set = (step: string) => {
      status.set(p.id, { state: "running", step });
      log(`${p.id}: ${step}`);
    };
    lastDiffs.length = 0; // evidence is per project
    const tmp = join(deps.dataDir, "layers", "work", p.id);
    const before = join(tmp, "before");
    const work = join(tmp, "after");
    try {
      const planned = await layerProject(p.path, { dryRun: true });
      if (!planned.length) {
        const rec: LayersRecord = { at: new Date().toISOString(), ok: true, converted: 0, files: [], unsafe: [], frames: 0 };
        writeFileSync(recordPath(p.id), JSON.stringify(rec, null, 2));
        return rec;
      }
      const files = planned.map((c) => c.file);
      const originals = new Map(files.map((f) => [f, readFileSync(f, "utf8")]));
      set("rendering the current version");
      noiseFile = null;
      // Render the unchanged project twice; only do a third warm-up pass if pass 1 vs 2 drifted.
      await probe(p, before);
      await probe(p, work);
      let baseline = await node(["scripts/compare-probes.mjs", before, work]);
      let diffs = (JSON.parse(baseline.out || '{"diffs":[]}').diffs ?? []) as { comp: string; frame?: number; changedPixels?: number; maxDelta?: number; problem?: string }[];
      if (diffs.length) {
        await probe(p, before);
        baseline = await node(["scripts/compare-probes.mjs", before, work]);
        diffs = (JSON.parse(baseline.out || '{"diffs":[]}').diffs ?? []) as { comp: string; frame?: number; changedPixels?: number; maxDelta?: number; problem?: string }[];
      }
      if (diffs.some((d) => d.problem || (d.changedPixels ?? 0) > 400 || (d.maxDelta ?? 0) > 48)) {
        lastDiffs.push(...diffs.slice(0, 5));
        throw new Error("this project doesn't render the same way twice, so changes can't be verified");
      }
      if (diffs.length) {
        // Small, local noise (video frames): allow exactly that, per frame.
        mkdirSync(tmp, { recursive: true });
        noiseFile = join(tmp, "noise.json");
        writeFileSync(noiseFile, JSON.stringify(Object.fromEntries(diffs.map((d) => [`${d.comp}/${d.frame}`, d.changedPixels]))));
        log(`${p.id}: ${diffs.length} frame(s) with render noise (video), allowed up to 4x`);
      }
      lastDiffs.length = 0;
      const manifest = JSON.parse(readFileSync(join(before, "manifest.json"), "utf8")) as { compositions: { frames: number[] }[] };
      const frames = manifest.compositions.reduce((a, c) => a + c.frames.length, 0);

      // Bisect: which files change the picture when converted?
      const unsafe: string[] = [];
      const search = async (group: string[]): Promise<void> => {
        set(`checking ${group.length} file${group.length === 1 ? "" : "s"}`);
        if (await tryFiles(p, group, originals, before, work)) return;
        if (group.length === 1) {
          // One more try before excluding a file: noise can land on a new frame.
          if (await tryFiles(p, group, originals, before, work)) return;
          unsafe.push(group[0]);
          return;
        }
        const mid = Math.ceil(group.length / 2);
        await search(group.slice(0, mid));
        await search(group.slice(mid));
      };
      await search(files);
      const good = files.filter((f) => !unsafe.includes(f));

      // Apply the safe files as one checkpoint, then confirm the combination.
      set("applying");
      const changed = good.length
        ? await deps.snapshots.around(p.id, p.path, "op", "Every object is a layer", () => layerProject(p.path, { only: good }))
        : [];
      if (good.length) {
        set("confirming");
        await probe(p, work);
        if (!(await same(before, work))) {
          await deps.snapshots.undo(p.id, p.path);
          throw new Error("the combined change altered the picture, so it was undone");
        }
      }
      const rec: LayersRecord = {
        at: new Date().toISOString(),
        ok: true,
        converted: changed.reduce((a, c) => a + c.count, 0),
        files: changed.map((c) => relative(p.path, c.file)),
        unsafe: unsafe.map((f) => relative(p.path, f)),
        frames,
        ...(lastDiffs.length ? { evidence: lastDiffs.slice(0, 10) } : {}),
      };
      writeFileSync(recordPath(p.id), JSON.stringify(rec, null, 2));
      return rec;
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  };

  let queue: Promise<unknown> = Promise.resolve();
  return {
    record,
    status: () => Object.fromEntries(status),
    anyRunning: () => [...status.values()].some((s) => s.state === "running"),
    /** Queue verified runs; one project at a time. */
    enqueue(projects: P[], opts: { force?: boolean } = {}) {
      for (const p of projects) {
        if (!opts.force && record(p.id)?.ok) continue;
        if (status.get(p.id)?.state === "queued" || status.get(p.id)?.state === "running") continue;
        status.set(p.id, { state: "queued", step: "waiting" });
        queue = queue.then(() =>
          verifyAndApply(p).then(
            (rec) => {
              status.set(p.id, { state: "done", step: `${rec.converted} layers${rec.unsafe.length ? `, ${rec.unsafe.length} file(s) left as-is` : ""}`, record: rec });
              log(`${p.id}: done, ${rec.converted} layers, unsafe: ${rec.unsafe.join(", ") || "none"}`);
            },
            (e) => {
              const error = (e as Error).message;
              status.set(p.id, { state: "failed", step: error });
              const rec: LayersRecord = { at: new Date().toISOString(), ok: false, converted: 0, files: [], unsafe: [], frames: 0, error, evidence: lastDiffs.slice(0, 10) };
              writeFileSync(recordPath(p.id), JSON.stringify(rec, null, 2));
              log(`${p.id}: FAILED ${error}`);
            },
          ),
        );
      }
      return queue;
    },
    /**
     * Quick pass for new markup in an already verified project (Studio open,
     * after a chat). No-op until the project has a successful verified run.
     */
    async incremental(p: P) {
      const rec = record(p.id);
      if (!rec?.ok) return [];
      const skip = new Set(rec.unsafe.map((f) => join(p.path, f)));
      return layerProject(p.path, { skip });
    },
  };
};

export type LayersJobs = ReturnType<typeof createLayersJobs>;
