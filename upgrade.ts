/**
 * Remotion auto-upgrade: every project (and the New Project template) follows
 * the newest Remotion release, but only after re.motion has proven that release
 * still works with it.
 *
 *   1. Pick a target: the newest release that's been out for a day (fresh
 *      releases occasionally get a quick follow-up fix).
 *   2. Gate: build a throwaway project at that version in .data/<COMPAT_ID>,
 *      open its Studio through the hub and run scripts/studio-compat.mjs, which
 *      drives the timeline (move, trim, ✂, refusals, Studio's own drag) the way
 *      a person would. re.motion reads some Studio internals, so a release that
 *      changes them fails here instead of in your projects. A failed version
 *      is never retried; the next release gets its own gate.
 *   3. Roll out: the template is pinned to the approved version, and each
 *      project is upgraded when its Studio isn't running (an open Studio is
 *      never restarted under you: it's upgraded once idle, or on next open).
 *      All remotion / @remotion/* packages move together, exact versions, with
 *      the project's own package manager; a failed install is rolled back.
 *
 * State lives in .data/upgrade.json. Opt a project out with
 * `"noUpgrade": true` in projects.json; turn the whole thing off in Settings.
 */
import { cpSync, existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const COMPAT_ID = "re-motion-compat";
const DAY = 24 * 3600_000;

type Lite = { id: string; path: string; missing?: boolean; internal?: boolean; noUpgrade?: boolean };
type State = {
  approved?: string;
  failed: Record<string, { at: number; why: string; compatMtime?: number }>;
  projects: Record<string, { at: number; from: string; to: string; ok: boolean; why?: string }>;
  checkedAt?: number;
  latest?: string;
};
type Deps<P extends Lite> = {
  hubDir: string;
  dataDir: string;
  env: Record<string, string | undefined>;
  enabled: () => boolean;
  discover: () => P[];
  /** Start the project's Studio through the hub (bridge included). */
  ensureStudio: (p: P) => Promise<string>;
  stopStudio: (p: P) => Promise<unknown>;
  /** True while the project's Studio is up. */
  running: (p: P) => Promise<boolean>;
  /** True while someone is using it: an open tab, a chat or a render. */
  busy: (p: P) => Promise<boolean>;
  log: (msg: string) => void;
};

const cmp = (a: string, b: string) => {
  const x = a.split(".").map(Number);
  const y = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
};
const isRemotionPkg = (name: string) => name === "remotion" || name.startsWith("@remotion/");
const readJson = (f: string) => JSON.parse(readFileSync(f, "utf8"));

/** The project's Remotion version, as package.json pins it (null if not pinned to a plain version). */
export const projectVersion = (dir: string): string | null => {
  try {
    const pkg = readJson(join(dir, "package.json"));
    const v = String(pkg.dependencies?.remotion ?? pkg.devDependencies?.remotion ?? "");
    return v.match(/^[\^~]?(\d+\.\d+\.\d+)$/)?.[1] ?? null;
  } catch {
    return null;
  }
};

export const createUpgrades = <P extends Lite>(deps: Deps<P>) => {
  const file = join(deps.dataDir, "upgrade.json");
  const compatDir = join(deps.dataDir, COMPAT_ID);
  const template = join(deps.hubDir, "templates", "project");
  let state: State = { failed: {}, projects: {} };
  try {
    state = { ...state, ...readJson(file) };
  } catch {
    /* first run */
  }
  const save = () => writeFileSync(file, JSON.stringify(state, null, 2));
  state.approved ??= projectVersion(template) ?? undefined;

  const sh = async (cmd: string[], cwd: string, timeoutMs = 300_000) => {
    const proc = Bun.spawn(cmd, { cwd, env: deps.env, stdout: "pipe", stderr: "pipe" });
    const timer = setTimeout(() => proc.kill(), timeoutMs);
    const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    const code = await proc.exited;
    clearTimeout(timer);
    return { code, out: out + err };
  };

  // ───────────── registry ─────────────

  const published = new Map<string, Promise<Set<string>>>();
  /** Versions of a package on npm (cached for the hub's lifetime per check). */
  const versionsOf = (pkg: string) => {
    if (!published.has(pkg))
      published.set(
        pkg,
        fetch(`https://registry.npmjs.org/${pkg}`, { headers: { accept: "application/vnd.npm.install-v1+json" }, signal: AbortSignal.timeout(20_000) })
          .then((r) => (r.ok ? r.json() : { versions: {} }))
          .then((m: { versions?: Record<string, unknown> }) => new Set(Object.keys(m.versions ?? {})))
          .catch(() => new Set<string>()),
      );
    return published.get(pkg)!;
  };

  /** The newest stable release that's at least a day old (or latest immediately when forced via retest). */
  const pickTarget = async (allowFresh = false) => {
    const r = await fetch("https://registry.npmjs.org/remotion", { signal: AbortSignal.timeout(20_000) });
    if (!r.ok) throw new Error(`npm registry: ${r.status}`);
    const m = (await r.json()) as { "dist-tags": { latest: string }; time: Record<string, string> };
    const latest = m["dist-tags"].latest;
    state.latest = latest;
    state.checkedAt = Date.now();
    if (allowFresh && /^\d+\.\d+\.\d+$/.test(latest)) return latest;
    const ok = Object.entries(m.time)
      .filter(([v, t]) => /^\d+\.\d+\.\d+$/.test(v) && cmp(v, latest) <= 0 && Date.now() - Date.parse(t) >= DAY)
      .map(([v]) => v)
      .sort(cmp);
    return ok.at(-1) ?? null;
  };

  // ───────────── one project ─────────────

  const pm = (dir: string) => (existsSync(join(dir, "bun.lock")) || existsSync(join(dir, "bun.lockb")) ? "bun" : existsSync(join(dir, "pnpm-lock.yaml")) ? "pnpm" : existsSync(join(dir, "yarn.lock")) ? "yarn" : "npm");
  const LOCKS = ["package.json", "bun.lock", "bun.lockb", "package-lock.json", "pnpm-lock.yaml", "yarn.lock"];

  /**
   * Move every remotion / @remotion/* dependency to `to` and install. Packages
   * that don't exist at `to` (retired ones) are left alone. Rolls back on failure.
   */
  const upgradeDir = async (dir: string, to: string, opts: { lockfileOnly?: boolean } = {}) => {
    const pkgFile = join(dir, "package.json");
    const pkg = readJson(pkgFile);
    let changed = 0;
    for (const field of ["dependencies", "devDependencies"] as const) {
      for (const [name, v] of Object.entries((pkg[field] ?? {}) as Record<string, string>)) {
        if (!isRemotionPkg(name) || !/^[\^~]?\d+\.\d+\.\d+$/.test(v) || v.replace(/^[\^~]/, "") === to) continue;
        if (!(await versionsOf(name)).has(to)) continue;
        pkg[field][name] = to;
        changed++;
      }
    }
    if (!changed) return { changed: false };
    const backup = new Map(LOCKS.filter((f) => existsSync(join(dir, f))).map((f) => [f, readFileSync(join(dir, f))]));
    writeFileSync(pkgFile, JSON.stringify(pkg, null, 2) + "\n");
    const manager = pm(dir);
    const cmd =
      manager === "bun"
        ? ["bun", "install", ...(opts.lockfileOnly ? ["--lockfile-only"] : [])]
        : manager === "npm"
          ? ["npm", "install", "--no-audit", "--no-fund", ...(opts.lockfileOnly ? ["--package-lock-only"] : [])]
          : [manager, "install"];
    let r = await sh(cmd, dir);
    // npm's Arborist often trips ERESOLVE on peerOptional exact-version lockups when
    // bumping 25+ @remotion/* packages together; retry with --legacy-peer-deps.
    if (r.code !== 0 && manager === "npm" && /ERESOLVE|peer dependency/i.test(r.out)) {
      r = await sh([...cmd, "--legacy-peer-deps"], dir);
    }
    // Projects that also carry a package-lock.json: keep it in step so `npm ci` still works.
    if (r.code === 0 && manager === "bun" && existsSync(join(dir, "package-lock.json"))) {
      r = await sh(["npm", "install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund", "--legacy-peer-deps"], dir);
    }
    const installed = opts.lockfileOnly ? to : (() => {
      try {
        return readJson(join(dir, "node_modules/remotion/package.json")).version as string;
      } catch {
        return null;
      }
    })();
    if (r.code !== 0 || installed !== to) {
      for (const [f, buf] of backup) writeFileSync(join(dir, f), buf);
      if (!opts.lockfileOnly) await sh(cmd, dir); // put node_modules back as it was
      throw new Error(`${cmd.slice(0, 2).join(" ")} failed: ${r.out.trim().split("\n").slice(-6).join("\n")}`);
    }
    return { changed: true };
  };

  const upgradeProject = async (p: P, to: string) => {
    const from = projectVersion(p.path);
    if (!from || cmp(from, to) >= 0) return false;
    deps.log(`upgrade: ${p.id} ${from} → ${to}`);
    try {
      await upgradeDir(p.path, to);
      state.projects[p.id] = { at: Date.now(), from, to, ok: true };
      return true;
    } catch (e) {
      const why = (e as Error).message;
      state.projects[p.id] = { at: Date.now(), from, to, ok: false, why };
      deps.log(`upgrade: ${p.id} failed: ${why}`);
      return false;
    } finally {
      save();
    }
  };

  /** Should this project be upgraded now? (behind, allowed, and not failed at this version) */
  const due = (p: P) => {
    if (!deps.enabled() || !state.approved || p.missing || p.internal || p.noUpgrade) return false;
    const v = projectVersion(p.path);
    const last = state.projects[p.id];
    return !!v && cmp(v, state.approved) < 0 && !(last && !last.ok && last.to === state.approved);
  };

  // ───────────── the gate ─────────────

  const wav = (seconds: number) => {
    const rate = 8000;
    const n = rate * seconds;
    const b = Buffer.alloc(44 + n * 2);
    b.write("RIFF", 0);
    b.writeUInt32LE(36 + n * 2, 4);
    b.write("WAVEfmt ", 8);
    b.writeUInt32LE(16, 16);
    b.writeUInt16LE(1, 20);
    b.writeUInt16LE(1, 22);
    b.writeUInt32LE(rate, 24);
    b.writeUInt32LE(rate * 2, 28);
    b.writeUInt16LE(2, 32);
    b.writeUInt16LE(16, 34);
    b.write("data", 36);
    b.writeUInt32LE(n * 2, 40);
    return b;
  };

  /** A fresh project from the template at version `v`, with the timeline fixture. */
  const buildCompat = async (v: string) => {
    rmSync(compatDir, { recursive: true, force: true });
    cpSync(template, compatDir, { recursive: true });
    const fill = (f: string, map: Record<string, string>) => {
      let s = readFileSync(join(compatDir, f), "utf8");
      for (const [k, x] of Object.entries(map)) s = s.split(k).join(x);
      writeFileSync(join(compatDir, f), s);
    };
    fill("package.json", { __SLUG__: COMPAT_ID, __NAME__: "re.motion compatibility check" });
    fill("bun.lock", { __SLUG__: COMPAT_ID });
    const pkg = readJson(join(compatDir, "package.json"));
    for (const field of ["dependencies", "devDependencies"]) for (const name of Object.keys(pkg[field] ?? {})) if (isRemotionPkg(name)) pkg[field][name] = v;
    pkg.dependencies["@remotion/media"] = v;
    writeFileSync(join(compatDir, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
    const fixture = join(deps.hubDir, "scripts", "compat");
    cpSync(join(fixture, "Root.tsx"), join(compatDir, "src/Root.tsx"));
    cpSync(join(fixture, "Legacy.tsx"), join(compatDir, "src/Legacy.tsx"));
    writeFileSync(join(compatDir, "public/test-track.wav"), wav(12));
    const r = await sh(["bun", "install"], compatDir);
    if (r.code !== 0) throw new Error(`install ${v}: ${r.out.trim().split("\n").slice(-4).join("\n")}`);
  };

  const compatProject = () => deps.discover().find((p) => p.id === COMPAT_ID);

  const compatScriptMtime = () => {
    try {
      return Math.round(statSync(join(deps.hubDir, "scripts/studio-compat.mjs")).mtimeMs);
    } catch {
      return 0;
    }
  };

  /** Prove version `v` works with re.motion. Resolves with null, or why it doesn't. */
  const gate = async (v: string): Promise<string | null> => {
    deps.log(`upgrade: testing Remotion ${v}`);
    try {
      await buildCompat(v);
      const p = compatProject();
      if (!p) return "compat project not discovered";
      // Its own address, not re.motion/<page>: a composition name can belong to another project.
      const base = await deps.ensureStudio(p);
      const r = await sh(["node", join(deps.hubDir, "scripts/studio-compat.mjs"), compatDir, `${base}/Legacy`], deps.hubDir, 600_000);
      await deps.stopStudio(p).catch(() => 0);
      const last = r.out.trim().split("\n").at(-1) ?? "";
      deps.log(`upgrade: ${v} compat:\n${r.out.trim()}`);
      return r.code === 0 && last.startsWith("PASS") ? null : last || `exit ${r.code}`;
    } catch (e) {
      const p = compatProject();
      if (p) await deps.stopStudio(p).catch(() => 0);
      return (e as Error).message;
    } finally {
      // Always clean up the ~1.1 GB throwaway project, whether the gate passed or failed.
      rmSync(compatDir, { recursive: true, force: true });
    }
  };

  // ───────────── the loop ─────────────

  let running: Promise<unknown> | null = null;
  /** Check for a release, gate it, then upgrade every project that isn't in use. */
  const tick = (opts: { force?: boolean; retest?: boolean } = {}) =>
    (running ??= (async () => {
      if (!deps.enabled() && !opts.force) return;
      try {
        const target = await pickTarget(!!opts.retest);
        const mtime = compatScriptMtime();
        const prevFail = target ? state.failed[target] : undefined;
        // Re-test if explicitly requested or if studio-compat.mjs was updated since the failure.
        const skipFail = prevFail && !opts.retest && prevFail.compatMtime === mtime;
        if (target && (!state.approved || cmp(target, state.approved) > 0) && !skipFail) {
          const why = await gate(target);
          if (why) {
            state.failed[target] = { at: Date.now(), why, compatMtime: mtime };
            deps.log(`upgrade: Remotion ${target} not approved: ${why}`);
          } else {
            delete state.failed[target];
            await upgradeDir(template, target, { lockfileOnly: true });
            state.approved = target;
            deps.log(`upgrade: Remotion ${target} approved`);
          }
          save();
        }
      } catch (e) {
        deps.log(`upgrade: check failed: ${(e as Error).message}`);
      }
      if (opts.retest) {
        // Clear previous per-project failures at the approved version so retry re-attempts them.
        for (const [id, rec] of Object.entries(state.projects)) {
          if (!rec.ok && rec.to === state.approved) delete state.projects[id];
        }
      }
      for (const p of deps.discover()) {
        if (!due(p)) continue;
        if (await deps.running(p)) {
          if (await deps.busy(p)) continue; // in use: next tick, or on next open
          await deps.stopStudio(p).catch(() => 0);
        }
        await upgradeProject(p, state.approved!);
      }
      save();
    })().finally(() => (running = null)));

  return {
    tick,
    /** Called before a Studio starts: upgrade first if this project is behind. */
    beforeStart: async (p: P, log?: (line: string) => void) => {
      if (!due(p)) return;
      log?.(`Upgrading Remotion to ${state.approved}…`);
      await upgradeProject(p, state.approved!);
    },
    isRunning: () => !!running,
    status: () => ({ enabled: deps.enabled(), running: !!running, ...state }),
  };
};
