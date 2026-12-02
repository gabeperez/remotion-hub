/**
 * Checkpoints: a safety net under everything the Studio panel changes.
 *
 * Each project gets a private "shadow" git repository in the hub's data folder
 * (never the project's own .git, which may not exist). Before and after every
 * chat turn and editor op the hub snapshots the working tree; a change is the
 * pair (before, after).
 *
 * Undo reverts only that change's diff, so edits made since (in Studio, an
 * editor, another chat) survive. If a later edit touched the same lines the
 * patch won't apply cleanly, and undo refuses rather than guessing. "Restore"
 * is the blunt fallback: the whole tree back to before a checkpoint. A restore
 * is itself a change, so it can be undone too.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type Checkpoint = {
  id: number;
  kind: "chat" | "op" | "undo" | "redo" | "restore";
  label: string;
  at: number;
  before: string;
  after: string;
  files: string[];
  /** Set when this change has been undone (redo re-applies it). */
  undone?: boolean;
};

// Build output, dependencies and big media stay out: undo is about the code
// and props you edit, and a 200 MB clip per checkpoint would fill the disk.
const EXCLUDE = [
  ".git/",
  "node_modules/",
  "out/",
  "dist/",
  "build/",
  ".remotion/",
  ".DS_Store",
  "*.log",
  "*.mp4",
  "*.mov",
  "*.webm",
  "*.mkv",
  "*.m4v",
  "*.wav",
  "*.mp3",
  "*.m4a",
  "*.aac",
  "*.flac",
  "*.ogg",
].join("\n");

const MAX_KEEP = 40;

export const createSnapshots = (dataDir: string, env: Record<string, string | undefined>) => {
  const root = join(dataDir, "snapshots");
  mkdirSync(root, { recursive: true });
  const locks = new Map<string, Promise<unknown>>();

  /** One git operation sequence per project at a time. */
  const serial = <T>(id: string, fn: () => Promise<T>): Promise<T> => {
    const prev = locks.get(id) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    locks.set(id, next);
    return next;
  };

  const git = async (id: string, work: string, args: string[], input?: string) => {
    const proc = Bun.spawn(["git", ...args], {
      cwd: work,
      env: {
        ...env,
        GIT_DIR: join(root, `${id}.git`),
        GIT_WORK_TREE: work,
        GIT_AUTHOR_NAME: "re.motion",
        GIT_AUTHOR_EMAIL: "re.motion@localhost",
        GIT_COMMITTER_NAME: "re.motion",
        GIT_COMMITTER_EMAIL: "re.motion@localhost",
      },
      stdin: input === undefined ? "ignore" : new TextEncoder().encode(input),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    return { code: await proc.exited, out: out.trim(), err: err.trim() };
  };
  const must = async (id: string, work: string, args: string[], input?: string) => {
    const r = await git(id, work, args, input);
    if (r.code !== 0) throw new Error(`git ${args[0]}: ${r.err || r.out}`);
    return r.out;
  };

  const ensureRepo = async (id: string, work: string) => {
    const dir = join(root, `${id}.git`);
    if (existsSync(join(dir, "HEAD"))) return;
    await must(id, work, ["init", "-q"]);
    mkdirSync(join(dir, "info"), { recursive: true });
    writeFileSync(join(dir, "info", "exclude"), EXCLUDE + "\n");
    await must(id, work, ["config", "core.autocrlf", "false"]);
    await must(id, work, ["config", "gc.auto", "256"]);
  };

  /** Commit the working tree as it is now; returns the commit hash. */
  const snapshotNow = async (id: string, work: string, message: string) => {
    await ensureRepo(id, work);
    await must(id, work, ["add", "-A", "."]);
    const head = await git(id, work, ["rev-parse", "--verify", "-q", "HEAD"]);
    const changed = head.code !== 0 || (await git(id, work, ["diff", "--cached", "--quiet"])).code !== 0;
    if (changed) await must(id, work, ["commit", "-q", "--no-verify", "--allow-empty", "-m", message.slice(0, 200)]);
    return must(id, work, ["rev-parse", "HEAD"]);
  };

  const logPath = (id: string) => join(root, `${id}.json`);
  const readLog = (id: string): Checkpoint[] => {
    try {
      return JSON.parse(readFileSync(logPath(id), "utf8"));
    } catch {
      return [];
    }
  };
  const writeLog = (id: string, list: Checkpoint[]) => writeFileSync(logPath(id), JSON.stringify(list.slice(-MAX_KEEP), null, 1));

  const changedFiles = async (id: string, work: string, a: string, b: string) =>
    (await must(id, work, ["diff", "--name-only", a, b])).split("\n").filter(Boolean);

  const record = async (id: string, work: string, cp: Omit<Checkpoint, "id" | "at" | "files">) => {
    const files = await changedFiles(id, work, cp.before, cp.after);
    if (files.length === 0) return null;
    const list = readLog(id);
    const entry: Checkpoint = { ...cp, id: (list.at(-1)?.id ?? 0) + 1, at: Date.now(), files };
    list.push(entry);
    writeLog(id, list);
    return entry;
  };

  /** Apply before→after (or after→before with reverse) to the current tree, only if it applies cleanly. */
  const applyDiff = async (id: string, work: string, from: string, to: string, reverse: boolean) => {
    const patch = await must(id, work, ["diff", "--binary", "--full-index", from, to]);
    if (!patch) return;
    const args = ["apply", "--whitespace=nowarn", ...(reverse ? ["-R"] : [])];
    const check = await git(id, work, [...args, "--check", "-"], patch + "\n");
    if (check.code !== 0) {
      const files = [...check.err.matchAll(/(?:error: patch failed|error): ([^:\n]+)/g)].map((m) => m[1]);
      throw new Error(
        `Those files changed again since, so this can't be undone cleanly${files.length ? ` (${[...new Set(files)].slice(0, 4).join(", ")})` : ""}. Use Restore to roll the whole project back instead.`,
      );
    }
    await must(id, work, [...args, "-"], patch + "\n");
  };

  // Changes are undoable; undo/redo entries are just the log of what happened.
  const isChange = (c: Checkpoint) => c.kind === "chat" || c.kind === "op" || c.kind === "restore";
  const undoTarget = (list: Checkpoint[]) => [...list].reverse().find((c) => isChange(c) && !c.undone);
  /** Redo is possible only while nothing new has changed since the undo, like any editor. */
  const redoTarget = (list: Checkpoint[]) => {
    for (let i = list.length - 1; i >= 0; i--) {
      const c = list[i];
      if (!isChange(c)) continue;
      return c.undone ? c : undefined;
    }
    return undefined;
  };

  return {
    /** Checkpoints plus which one Undo / Redo would act on. */
    list: (id: string) => {
      const list = readLog(id);
      return { list, undo: undoTarget(list)?.id ?? null, redo: redoTarget(list)?.id ?? null };
    },

    /** Wrap a mutation: snapshot before, run it, snapshot after, record the change. */
    around: async <T>(id: string, work: string, kind: "chat" | "op", label: string, fn: () => Promise<T>) => {
      let before: string | null = null;
      try {
        before = await serial(id, () => snapshotNow(id, work, `before ${kind}: ${label}`));
      } catch (e) {
        console.error(`snapshot before failed for ${id}:`, (e as Error).message);
      }
      try {
        return await fn();
      } finally {
        if (before) {
          await serial(id, async () => {
            const after = await snapshotNow(id, work, `after ${kind}: ${label}`);
            if (after !== before) await record(id, work, { kind, label, before: before!, after });
          }).catch((e) => console.error(`snapshot after failed for ${id}:`, (e as Error).message));
        }
      }
    },

    /** Undo the most recent change that hasn't been undone (or a specific one). */
    undo: (id: string, work: string, cpId?: number) =>
      serial(id, async () => {
        const list = readLog(id);
        const target = cpId ? list.find((c) => c.id === cpId && isChange(c)) : undoTarget(list);
        if (!target) throw new Error("Nothing to undo.");
        if (target.undone) throw new Error("Already undone.");
        const before = await snapshotNow(id, work, `before undo #${target.id}`);
        await applyDiff(id, work, target.before, target.after, true);
        const after = await snapshotNow(id, work, `undo #${target.id}: ${target.label}`);
        target.undone = true;
        writeLog(id, list);
        await record(id, work, { kind: "undo", label: target.label, before, after });
        return target;
      }),

    /** Re-apply the most recently undone change. */
    redo: (id: string, work: string) =>
      serial(id, async () => {
        const list = readLog(id);
        const target = redoTarget(list);
        if (!target) throw new Error("Nothing to redo.");
        const before = await snapshotNow(id, work, `before redo #${target.id}`);
        await applyDiff(id, work, target.before, target.after, false);
        const after = await snapshotNow(id, work, `redo #${target.id}: ${target.label}`);
        target.undone = false;
        writeLog(id, list);
        await record(id, work, { kind: "redo", label: target.label, before, after });
        return target;
      }),

    /** Blunt fallback: the whole tree back to how it was before a checkpoint. Undoable. */
    restore: (id: string, work: string, cpId: number) =>
      serial(id, async () => {
        const list = readLog(id);
        const target = list.find((c) => c.id === cpId);
        if (!target) throw new Error("Unknown checkpoint.");
        const before = await snapshotNow(id, work, `before restore to #${target.id}`);
        // read-tree -u --reset makes the tree match exactly: files added since are removed.
        await must(id, work, ["read-tree", "-u", "--reset", target.before]);
        const after = await snapshotNow(id, work, `restore to before #${target.id}`);
        const entry = await record(id, work, { kind: "restore", label: `Restored to before “${target.label}”`, before, after });
        return entry ?? target;
      }),

  };
};

export type Snapshots = ReturnType<typeof createSnapshots>;
