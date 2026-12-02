/**
 * Disk & process janitor: keeps re.motion's footprint flat. Runs when the hub
 * starts and every 6 hours; every action is logged, and GET /api/janitor runs
 * it on demand (with ?dry=1 to only report). It only ever touches scratch
 * created by re.motion or Remotion, never project sources, music or renders.
 *
 *   orphan chrome  chrome-headless-shell processes with ppid=1 older than 30m
 *   temp bundles   $TMPDIR/remotion-webpack-bundle-* and remotion-*-assets*
 *                  older than 2 h, never while a render is actively running
 *   browser cache  .data/browser/<ver> versions not used by any project
 *   compat dir     .data/re-motion-compat older than 2 h when no upgrade runs
 *   work leftovers .data/compose/*, .data/layers/work/* older than 1 day
 *   chat frames    .data/frames: kept 3 days and at most 60
 *   stale records  .data/layers/<id>.json and old .data/icons/*.png
 *   logs           .data/hub.log and .data/logs/*.log over 5 MB: keep last 1 MB
 *   history repos  `git gc` on .data/snapshots/*.git once a day
 */
import { closeSync, existsSync, openSync, readdirSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

type Deps = {
  dataDir: string;
  projectIds: () => string[];
  activeBrowserVersions?: () => Set<string>;
  activeIconFiles?: () => Set<string>;
  isRendering?: () => boolean;
  isUpgrading?: () => boolean;
  env: Record<string, string | undefined>;
};
type Report = {
  removed: { path: string; bytes: number; why: string }[];
  truncated: string[];
  gc: string[];
  reapedPids: number[];
  freedBytes: number;
  dry: boolean;
};

const H = 3600_000;
const size = (p: string): number => {
  try {
    const st = statSync(p);
    if (!st.isDirectory()) return st.size;
    return readdirSync(p).reduce((a, f) => a + size(join(p, f)), 0);
  } catch {
    return 0;
  }
};
const age = (p: string) => {
  try {
    return Date.now() - statSync(p).mtimeMs;
  } catch {
    return 0;
  }
};

/** Parse `ps` etime (`[[dd-]hh:]mm:ss`) into seconds. */
const parseEtime = (s: string): number => {
  const m = s.trim().match(/^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/);
  if (!m) return 0;
  return (Number(m[1] ?? 0) * 86400) + (Number(m[2] ?? 0) * 3600) + (Number(m[3] ?? 0) * 60) + Number(m[4] ?? 0);
};

export const createJanitor = (deps: Deps) => {
  let lastGc = 0;

  /** Reap chrome-headless-shell processes reparented to init (ppid=1) older than 30 min. */
  const reapOrphanBrowsers = (dry: boolean): number[] => {
    const out = Bun.spawnSync(["/bin/ps", "-axo", "pid=,ppid=,etime=,args="]).stdout.toString();
    const reaped: number[] = [];
    for (const line of out.split("\n")) {
      const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/);
      if (!m) continue;
      const pid = Number(m[1]);
      const ppid = Number(m[2]);
      const sec = parseEtime(m[3]);
      const cmd = m[4];
      if (ppid !== 1 || sec < 1800) continue;
      if (!cmd.includes("chrome-headless-shell")) continue;
      // Only reap Remotion / Puppeteer headless browsers, never user Chrome.
      if (!/remotion|puppeteer_dev_chrome_profile/i.test(cmd)) continue;
      if (!dry) {
        try {
          process.kill(pid, "SIGTERM");
        } catch {}
      }
      reaped.push(pid);
    }
    if (!dry && reaped.length) {
      setTimeout(() => {
        for (const pid of reaped) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {}
        }
      }, 2500);
    }
    return reaped;
  };

  /** True only when an actual Remotion render or probe is currently running (not orphaned browsers). */
  const renderRunning = () => {
    if (deps.isRendering?.()) return true;
    return Bun.spawnSync(["/usr/bin/pgrep", "-f", "remotion (render|still)|render-probe"]).exitCode === 0;
  };

  const run = async (opts: { dry?: boolean } = {}): Promise<Report> => {
    const dry = !!opts.dry;
    const r: Report = { removed: [], truncated: [], gc: [], reapedPids: [], freedBytes: 0, dry };
    const drop = (path: string, why: string) => {
      const bytes = size(path);
      if (!dry) rmSync(path, { recursive: true, force: true });
      r.removed.push({ path, bytes, why });
      r.freedBytes += bytes;
    };

    // Reap orphaned chrome-headless-shell processes (ppid=1, >30 min old).
    r.reapedPids = reapOrphanBrowsers(dry);

    // Remotion's temp bundles (left by every bundle()/render).
    if (!renderRunning()) {
      const tmp = tmpdir();
      for (const f of readdirSync(tmp)) {
        if (!/^remotion-(webpack-bundle-|v[\d.]+-assets)/.test(f)) continue;
        const p = join(tmp, f);
        if (age(p) > 2 * H) drop(p, "Remotion temp bundle older than 2 h");
      }
    }

    // Stale shared browser versions in .data/browser/ not used by any discovered project.
    const browserDir = join(deps.dataDir, "browser");
    if (existsSync(browserDir) && deps.activeBrowserVersions && !renderRunning() && !deps.isUpgrading?.()) {
      const keep = deps.activeBrowserVersions();
      for (const f of readdirSync(browserDir)) {
        if (keep.has(f)) continue;
        const p = join(browserDir, f);
        if (age(p) > H) drop(p, `unused shared Chrome version (${f})`);
      }
    }

    // Stale compat test project left behind by a failed/interrupted upgrade gate.
    const compatDir = join(deps.dataDir, "re-motion-compat");
    if (existsSync(compatDir) && !deps.isUpgrading?.() && age(compatDir) > 2 * H) {
      drop(compatDir, "leftover upgrade compatibility fixture");
    }

    // Crash leftovers of compose / layers jobs.
    for (const dir of [join(deps.dataDir, "compose"), join(deps.dataDir, "layers", "work")]) {
      if (!existsSync(dir)) continue;
      for (const f of readdirSync(dir)) {
        const p = join(dir, f);
        if (age(p) > 24 * H) drop(p, "job work folder older than 1 day");
      }
    }

    // Frames attached to Studio chats: 3 days, at most 60.
    const frames = join(deps.dataDir, "frames");
    if (existsSync(frames)) {
      const files = readdirSync(frames)
        .map((f) => ({ p: join(frames, f), t: statSync(join(frames, f)).mtimeMs }))
        .sort((a, b) => b.t - a.t);
      files.forEach((f, i) => {
        if (i >= 60 || Date.now() - f.t > 72 * H) drop(f.p, "chat frame older than 3 days (or beyond the newest 60)");
      });
    }

    // Stale generated home-screen icons (old thumbKeys).
    const iconsDir = join(deps.dataDir, "icons");
    if (existsSync(iconsDir) && deps.activeIconFiles) {
      const keep = deps.activeIconFiles();
      for (const f of readdirSync(iconsDir)) {
        if (!keep.has(f) && age(join(iconsDir, f)) > 24 * H) drop(join(iconsDir, f), "superseded project icon");
      }
    }

    // Records for projects that no longer exist.
    const ids = new Set(deps.projectIds());
    const layers = join(deps.dataDir, "layers");
    if (existsSync(layers)) {
      for (const f of readdirSync(layers)) {
        const m = f.match(/^(.+)\.json$/);
        if (m && !ids.has(m[1])) drop(join(layers, f), "layers record of a project that no longer exists");
      }
    }

    // Logs: keep the last 1 MB of anything over 5 MB.
    const logs = [
      join(deps.dataDir, "hub.log"),
      ...(existsSync(join(deps.dataDir, "logs")) ? readdirSync(join(deps.dataDir, "logs")).map((f) => join(deps.dataDir, "logs", f)) : []),
    ];
    for (const l of logs) {
      const n = size(l);
      if (n <= 5 * 1024 * 1024) continue;
      if (!dry) {
        const keep = 1024 * 1024;
        const fd = openSync(l, "r");
        const buf = Buffer.alloc(keep);
        readSync(fd, buf, 0, keep, n - keep);
        closeSync(fd);
        const text = buf.toString("utf8");
        writeFileSync(l, `[janitor ${new Date().toISOString()}: trimmed ${Math.round(n / 1048576)} MB log to its last 1 MB]\n` + text.slice(text.indexOf("\n") + 1));
      }
      r.truncated.push(l);
      r.freedBytes += n - 1024 * 1024;
    }

    // Undo-history repos: pack loose objects daily.
    const snaps = join(deps.dataDir, "snapshots");
    if (!dry && existsSync(snaps) && Date.now() - lastGc > 24 * H) {
      lastGc = Date.now();
      for (const f of readdirSync(snaps)) {
        if (!f.endsWith(".git")) continue;
        const before = size(join(snaps, f));
        const p = Bun.spawnSync(["git", `--git-dir=${join(snaps, f)}`, "gc", "--quiet", "--prune=now"], { env: deps.env });
        if (p.exitCode === 0) {
          const saved = before - size(join(snaps, f));
          r.gc.push(`${f}: ${Math.round(saved / 1024)} KB`);
          if (saved > 0) r.freedBytes += saved;
        }
      }
    }

    const mb = (b: number) => `${(b / 1048576).toFixed(1)} MB`;
    if (r.removed.length || r.truncated.length || r.gc.length || r.reapedPids.length)
      console.log(
        `janitor${dry ? " (dry run)" : ""}: freed ${mb(r.freedBytes)} · removed ${r.removed.length} · reaped ${r.reapedPids.length} orphan browser(s) · trimmed ${r.truncated.length} log(s) · gc ${r.gc.length} repo(s)`,
      );
    return r;
  };

  const start = () => {
    setTimeout(() => run().catch((e) => console.error("janitor:", (e as Error).message)), 30_000);
    setInterval(() => run().catch((e) => console.error("janitor:", (e as Error).message)), 6 * H);
  };
  return { run, start };
};

export type Janitor = ReturnType<typeof createJanitor>;
