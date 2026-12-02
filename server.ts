/**
 * re.motion — a local launcher for Remotion Studio.
 *
 * Lists every Remotion project (auto-discovered + projects.json), starts the
 * right Studio on demand, and redirects the browser to it. Studios run
 * detached, so they survive hub restarts; the hub re-adopts them by port.
 *
 *   GET  /                    launcher page
 *   GET  /<id>[/<comp>]       start that project's Studio and jump straight in
 *   GET  /api/projects        project list + status
 *   POST /api/open/:id        ensure running → { url }
 *   POST /api/stop/:id        stop that Studio
 *   POST /api/refresh/:id     re-read compositions + re-render thumbnail
 *   POST /api/reveal/:id      show in Finder     POST /api/editor/:id  open in Cursor
 *   POST /api/forget/:id      drop a missing project from history
 *   GET  /api/log/:id         tail of a Studio's startup log (boot overlay)
 *   GET  /api/sessions/:id    Claude Code / Codex conversations that worked on it
 *   POST /api/resume/:id?agent=&session=   reopen one in Terminal
 *   POST /api/new-session/:id               fresh `claude` in the project folder
 *   GET  /api/proof/:id       spelling/grammar issue count for on-screen copy
 *   GET  /api/renders         render queue (newest first)
 *   POST /api/render/:id?composition=&kind=video|share|poster   queue a render
 *   POST /api/job/:jobId/(cancel|open|reveal)                  act on a render
 *   GET  /thumb/:id           cached poster frame
 *   GET  /bridge/client.js    Studio chat panel + tool relay (see bridge.ts)
 *   WS   /bridge/ws           Studio ↔ hub socket (localhost origins only)
 *   POST /mcp/:id             MCP server mirroring that project's live Studio
 *
 * POSTs require the `x-hub: 1` header. Browsers can't send custom headers
 * cross-site without a CORS preflight this server never grants, so other
 * sites can't drive the hub.
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, join, resolve } from "node:path";
import type { Server } from "bun";
import { createBridge } from "./bridge";
import { createSnapshots } from "./snapshots";
import { createRenders, type RenderKind } from "./renders";
import { createProof } from "./proof";
import { startTailnetDns } from "./dns";
import { createSettings } from "./settings";
import { createMusic } from "./music";
import { createProject, FORMATS } from "./newproject";
import { createJanitor } from "./janitor";
import { COMPAT_ID, createUpgrades, projectVersion } from "./upgrade";
import { createLayersJobs } from "./editor/layers-job";
import { bridgeProject, ensureKit } from "./editor/setup";
import { agentAvailable, findBin, findSession, openInTerminal, persistSessionsIndex, refreshSessions, resumeCommand, sessionsByProject, sessionsFor } from "./sessions";

const PORT = Number(process.env.HUB_PORT ?? 4480);
const HOME = homedir();
const HUB_DIR = import.meta.dir;
const DATA = join(HUB_DIR, ".data");
const LOGS = join(DATA, "logs");
const THUMBS = join(DATA, "thumbs");
const LAUNCH = join(DATA, "launch");
for (const d of [DATA, LOGS, THUMBS, LAUNCH]) mkdirSync(d, { recursive: true });

// launchd starts us with a bare PATH; Remotion needs node from nvm.
const nodeBin = (() => {
  const base = join(HOME, ".nvm/versions/node");
  if (!existsSync(base)) return null;
  const v = readdirSync(base)
    .filter((x) => x.startsWith("v"))
    .sort((a, b) => Bun.semver.order(a.slice(1), b.slice(1)))
    .pop();
  return v ? join(base, v, "bin") : null;
})();
const ENV = {
  ...process.env,
  PATH: [nodeBin, join(HOME, ".bun/bin"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"]
    .filter(Boolean)
    .join(":"),
};

// ───────────────────────── config + state ─────────────────────────

type ProjectConfig = {
  name?: string;
  description?: string;
  port?: number;
  defaultComposition?: string;
  thumbnail?: { composition?: string; frame?: number };
  accent?: string;
  hidden?: boolean;
  /** Keep this project on its current Remotion version (no auto-upgrade). */
  noUpgrade?: boolean;
  /** Commands to run when files change, e.g. re-sync the cut and music after a Studio edit. */
  watch?: { files: string[]; run: string }[];
};
type Config = {
  roots: string[];
  extraPaths: string[];
  projects: Record<string, ProjectConfig>;
  /** Stop a Studio after this many minutes with no tab open (0 = never). Default 120. */
  idleStopMinutes?: number;
  /** Most Studios running at once (default 3); 0 = no cap. */
  maxStudios?: number;
  /** Where + New creates projects (default ~/code). Always watched, even if not in roots. */
  newProjectDir?: string;
};
type Composition = { id: string; fps: number; width: number; height: number; frames: number };
type ProjectState = {
  /** History: where the project lived and what it was called when last seen. */
  path?: string;
  name?: string;
  firstSeen?: number;
  port?: number;
  pid?: number;
  lastOpened?: number;
  lastSeenRunning?: number;
  /** Most recent first: compositions opened from the hub. */
  recent?: { composition: string | null; at: number }[];
  compositions?: Composition[];
  compKey?: string;
  thumbKey?: string;
  /** Set when the idle watchdog stopped this Studio; cleared when it starts again. */
  autoStoppedAt?: number;
};
type State = { projects: Record<string, ProjectState> };

const expand = (p: string) => (p.startsWith("~") ? join(HOME, p.slice(1)) : resolve(p));
const readJson = <T>(path: string, fallback: T): T => {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return fallback;
  }
};
const CONFIG_PATH = join(HUB_DIR, "projects.json");
let configCache: { mtime: number; cfg: Config } | null = null;
const loadConfig = (): Config => {
  try {
    const mtime = statSync(CONFIG_PATH).mtimeMs;
    if (configCache && configCache.mtime === mtime) return configCache.cfg;
    const cfg = readJson<Config>(CONFIG_PATH, { roots: ["~/code"], extraPaths: [], projects: {} });
    configCache = { mtime, cfg };
    return cfg;
  } catch {
    return { roots: ["~/code"], extraPaths: [], projects: {} };
  }
};
const saveConfig = (cfg: Config) => {
  writeFileSync(`${CONFIG_PATH}.tmp`, JSON.stringify(cfg, null, 2) + "\n");
  renameSync(`${CONFIG_PATH}.tmp`, CONFIG_PATH);
  configCache = null;
  invalidateDiscover();
};

const STATE_PATH = join(DATA, "state.json");
const state = readJson<State>(STATE_PATH, { projects: {} });
let stateDirty = false;
let stateTimer: Timer | null = null;
const flushState = () => {
  if (!stateDirty) return;
  stateDirty = false;
  if (stateTimer) {
    clearTimeout(stateTimer);
    stateTimer = null;
  }
  writeFileSync(`${STATE_PATH}.tmp`, JSON.stringify(state, null, 2));
  renameSync(`${STATE_PATH}.tmp`, STATE_PATH);
};
const saveState = (immediate = false) => {
  stateDirty = true;
  if (immediate) return flushState();
  if (!stateTimer) stateTimer = setTimeout(flushState, 250);
};
process.on("SIGTERM", () => { flushState(); process.exit(0); });
process.on("SIGINT", () => { flushState(); process.exit(0); });
const ps = (id: string) => (state.projects[id] ??= {});

// ───────────────────────── discovery ─────────────────────────

type Project = ProjectConfig & { id: string; path: string; name: string; missing?: boolean; internal?: boolean };

const isRemotionProject = (dir: string) => {
  const pkg = readJson<{ dependencies?: Record<string, string>; devDependencies?: Record<string, string> } | null>(
    join(dir, "package.json"),
    null,
  );
  return !!(pkg?.dependencies?.remotion || pkg?.devDependencies?.remotion);
};

const prettify = (slug: string) =>
  slug
    .split(/[-_]+/)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");

let discoverCache: { at: number; cfgMtime: number; list: Project[] } | null = null;
let compIndex = new Map<string, { p: Project; comp: string }[]>();
const rebuildCompIndex = (list: Project[]) => {
  const next = new Map<string, { p: Project; comp: string }[]>();
  for (const p of list) {
    if (p.missing) continue;
    for (const c of state.projects[p.id]?.compositions ?? []) {
      const k = c.id.toLowerCase();
      const arr = next.get(k);
      if (arr) arr.push({ p, comp: c.id });
      else next.set(k, [{ p, comp: c.id }]);
    }
  }
  compIndex = next;
};
const invalidateDiscover = () => {
  discoverCache = null;
};

const discover = (force = false): Project[] => {
  const cfgMtime = (() => {
    try { return statSync(CONFIG_PATH).mtimeMs; } catch { return 0; }
  })();
  if (!force && discoverCache && discoverCache.cfgMtime === cfgMtime && Date.now() - discoverCache.at < 10_000) {
    return discoverCache.list;
  }
  const cfg = loadConfig();
  const dirs = new Set<string>();
  for (const root of new Set([...cfg.roots, cfg.newProjectDir ?? "~/code"].map(expand))) {
    if (!existsSync(root)) continue;
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const dir = join(root, entry.name);
      if (isRemotionProject(dir)) dirs.add(dir);
    }
  }
  for (const p of cfg.extraPaths.map(expand)) if (isRemotionProject(p)) dirs.add(p);
  // The upgrade gate's throwaway project (upgrade.ts), while one exists: never listed.
  const compat = join(DATA, COMPAT_ID);
  if (isRemotionProject(compat)) dirs.add(compat);
  // History: anything opened before stays listed, even outside the roots.
  const missing: string[] = [];
  for (const [id, s] of Object.entries(state.projects)) {
    if (id === COMPAT_ID || !s.path || [...dirs].some((d) => basename(d) === id)) continue;
    if (existsSync(s.path) && isRemotionProject(s.path)) dirs.add(s.path);
    else if (s.lastOpened) missing.push(id);
  }

  const used = new Set(Object.values(cfg.projects).map((p) => p.port).filter(Boolean));
  const out: Project[] = [];
  let mutated = false;
  for (const dir of dirs) {
    const id = basename(dir);
    const c = cfg.projects[id] ?? {};
    if (c.hidden) continue;
    const s = ps(id);
    if (!c.port && !s.port) {
      let port = 3100;
      const taken = new Set([...used, ...Object.values(state.projects).map((x) => x.port)]);
      while (taken.has(port)) port++;
      s.port = port;
      mutated = true;
    }
    const name = c.name ?? prettify(id);
    if (s.path !== dir) { s.path = dir; mutated = true; }
    if (s.name !== name) { s.name = name; mutated = true; }
    if (!s.firstSeen) { s.firstSeen = Date.now(); mutated = true; }
    out.push({ ...c, id, path: dir, name, port: c.port ?? s.port, ...(dir === compat ? { internal: true } : {}) });
  }
  for (const id of missing) {
    const s = ps(id);
    out.push({ id, path: s.path!, name: s.name ?? prettify(id), port: s.port, missing: true });
  }
  if (mutated) saveState();
  discoverCache = { at: Date.now(), cfgMtime, list: out };
  rebuildCompIndex(out);
  return out;
};

const findProject = (id: string) => {
  const all = discover();
  return all.find((p) => p.id === id) ?? all.find((p) => p.id.toLowerCase() === id.toLowerCase());
};

const recordOpen = (p: Project, composition: string | null) => {
  const s = ps(p.id);
  const now = Date.now();
  s.lastOpened = now;
  s.recent = [{ composition, at: now }, ...(s.recent ?? []).filter((r) => r.composition !== composition)].slice(0, 6);
  saveState();
};

// ───────────────────────── activity + git ─────────────────────────

/** Kill a process and all its descendants (prevents orphaned chrome-headless-shell). */
const killTree = (rootPid: number) => {
  try {
    const out = Bun.spawnSync(["/bin/ps", "-axo", "pid=,ppid="]).stdout.toString();
    const kids = new Map<number, number[]>();
    for (const line of out.split("\n")) {
      const m = line.trim().match(/^(\d+)\s+(\d+)$/);
      if (!m) continue;
      const list = kids.get(+m[2]) ?? [];
      list.push(+m[1]);
      kids.set(+m[2], list);
    }
    const targets: number[] = [];
    const stack = [rootPid];
    while (stack.length) {
      const pid = stack.pop()!;
      targets.push(pid);
      for (const c of kids.get(pid) ?? []) stack.push(c);
    }
    for (const pid of targets.reverse()) {
      try { process.kill(pid, "SIGTERM"); } catch {}
    }
    setTimeout(() => {
      for (const pid of targets) {
        try { process.kill(pid, "SIGKILL"); } catch {}
      }
    }, 2500);
  } catch {
    try { process.kill(rootPid, "SIGTERM"); } catch {}
  }
};

const run = async (cmd: string[], cwd: string, timeoutMs = 120_000) => {
  const proc = Bun.spawn(cmd, { cwd, env: ENV, stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => killTree(proc.pid), timeoutMs);
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  clearTimeout(timer);
  return { code: await proc.exited, out, err };
};

/** Newest mtime among the files people actually edit. */
const lastActivity = (dir: string) => {
  let newest = 0;
  const walk = (d: string, depth: number) => {
    if (depth > 4) return;
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.name.startsWith(".") || e.name === "node_modules" || e.name === "out") continue;
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p, depth + 1);
      else newest = Math.max(newest, statSync(p).mtimeMs);
    }
  };
  for (const sub of ["src", "public"]) if (existsSync(join(dir, sub))) walk(join(dir, sub), 0);
  return newest || statSync(dir).mtimeMs;
};

type GitInfo = { hash: string; subject: string; at: number } | null;
const gitCache = new Map<string, { key: string; at: number; val: GitInfo }>();
const gitHead = async (dir: string): Promise<GitInfo> => {
  const gitDir = join(dir, ".git");
  if (!existsSync(gitDir)) return null;
  let key = "";
  try {
    const h = statSync(join(gitDir, "HEAD")).mtimeMs;
    const log = existsSync(join(gitDir, "logs/HEAD")) ? statSync(join(gitDir, "logs/HEAD")).mtimeMs : 0;
    key = `${h}:${log}`;
  } catch {}
  const hit = gitCache.get(dir);
  if (hit && hit.key === key && Date.now() - hit.at < 30_000) return hit.val;
  const r = await run(["git", "log", "-1", "--format=%h|%s|%ct"], dir, 5000);
  let val: GitInfo = null;
  if (r.code === 0 && r.out.trim()) {
    const [hash, subject, ts] = r.out.trim().split("|");
    val = { hash, subject, at: Number(ts) * 1000 };
  }
  gitCache.set(dir, { key, at: Date.now(), val });
  return val;
};

// ───────────────────────── compositions + thumbnails ─────────────────────────

const remotionBin = (dir: string) => join(dir, "node_modules/.bin/remotion");

const pending = new Map<string, Promise<unknown>>();
const once = <T>(key: string, fn: () => Promise<T>): Promise<T> => {
  const existing = pending.get(key) as Promise<T> | undefined;
  if (existing) return existing;
  const p = fn().finally(() => pending.delete(key));
  pending.set(key, p);
  return p;
};

/** Cheap fingerprint of the code that defines compositions. */
const sourceKey = (dir: string) => `${Math.round(lastActivity(dir))}`;

const loadCompositions = (p: Project, force = false) =>
  once(`comp:${p.id}`, async () => {
    const s = ps(p.id);
    const key = sourceKey(p.path);
    if (!force && s.compositions && s.compKey === key) return s.compositions;
    if (!existsSync(remotionBin(p.path))) return [];
    const r = await run([remotionBin(p.path), "compositions"], p.path);
    const comps: Composition[] = [];
    for (const line of r.out.split("\n")) {
      const m = line.match(/^(\S+)\s+(\d+)\s+(\d+)x(\d+)\s+(\d+)/);
      if (m) comps.push({ id: m[1], fps: +m[2], width: +m[3], height: +m[4], frames: +m[5] });
    }
    if (comps.length) {
      s.compositions = comps;
      s.compKey = key;
      saveState();
      if (discoverCache) rebuildCompIndex(discoverCache.list);
    }
    return comps;
  });

const thumbPath = (id: string) => join(THUMBS, `${id}.jpg`);
const thumbSourceKey = (p: Project, edited?: number) =>
  `${Math.round(edited ?? lastActivity(p.path))}-${p.thumbnail?.composition ?? ""}-${p.thumbnail?.frame ?? ""}`;

const renderThumb = (p: Project, force = false) =>
  once(`thumb:${p.id}`, async () => {
    const s = ps(p.id);
    const key = thumbSourceKey(p);
    if (!force && s.thumbKey === key && existsSync(thumbPath(p.id))) return true;
    const comps = await loadCompositions(p);
    const comp = comps.find((c) => c.id === p.thumbnail?.composition) ?? comps[0];
    if (!comp) return false;
    const frame = Math.min(p.thumbnail?.frame ?? Math.floor(comp.frames * 0.6), comp.frames - 1);
    const scale = Math.min(1, 540 / Math.max(comp.width, comp.height));
    const r = await run(
      [
        remotionBin(p.path),
        "still",
        comp.id,
        thumbPath(p.id),
        `--frame=${frame}`,
        `--scale=${scale.toFixed(3)}`,
        "--image-format=jpeg",
        "--log=error",
      ],
      p.path,
      180_000,
    );
    if (r.code === 0) {
      s.thumbKey = force ? `${key}-${Date.now()}` : key;
      saveState();
    }
    return r.code === 0;
  });

// ───────────────────────── studio lifecycle ─────────────────────────

const probe = async (port: number) => {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(400) });
    return r.ok && (await r.text()).includes("Remotion Studio");
  } catch {
    return false;
  }
};

const pidAlive = (pid?: number) => {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const logPath = (id: string) => join(LOGS, `${id}.log`);

/** Start (or adopt) the project's Studio. Resolves with its base URL. */
const ensureStudio = (p: Project) =>
  once(`open:${p.id}`, async () => {
    const s = ps(p.id);
    const port = p.port ?? s.port!;
    if (p.missing) throw new Error(`The project folder is gone (last seen at ${p.path}).`);
    if (!existsSync(remotionBin(p.path))) {
      throw new Error(`Dependencies missing. Run "npm i" in ${p.path}.`);
    }
    // Every project gets the Studio panel, chat and editor: install the bridge
    // on open. A Studio already running from before needs a restart to load it.
    const bridged = await bridgeProject(p.path, p.id, PORT).catch((e) => {
      console.error(`bridge setup failed for ${p.id}:`, (e as Error).message);
      return false;
    });
    if (bridged) await stopStudio(p).catch(() => 0);
    // "Every object is a layer": convert markup added since the last pass (or
    // queue the first, verified pass). Studio hot-reloads src edits by itself.
    if (settings.get().layers && !p.internal) {
      if (layersJobs.record(p.id)?.ok) await layersJobs.incremental(p).catch((e) => console.error(`layers ${p.id}:`, (e as Error).message));
      else void layersJobs.enqueue([p]);
    }
    // The creative kit, in the background: unimported packages don't touch the
    // Studio bundle, so this never blocks or reloads the Studio.
    if (!p.internal) ensureKit(p.path, { ...ENV, PATH: `${join(HOME, ".local/bin")}:${ENV.PATH}` })
      .then((r) => r.skipped.length && console.log(`kit for ${p.id}: skipped ${r.skipped.join(", ")}`))
      .catch((e) => console.error(`kit for ${p.id} failed:`, (e as Error).message));
    // Always ask Remotion to start: if this project's Studio is already up it
    // replies "Already running …N" and exits, which is how we adopt
    // Studios started outside the hub. A different project on our port makes
    // it pick the next free port, which "Server ready" reports.
    await makeRoomForStudio(p.id).catch((e) => console.error("studio cap:", (e as Error).message));
    const log = logPath(p.id);
    writeFileSync(log, "");
    // Behind on Remotion and not running: catch up first (shows in the boot overlay).
    if (!(await probe(port))) await upgrades.beforeStart(p, (line) => appendFileSync(log, line + "\n"));
    const cmd = `nohup ${JSON.stringify(remotionBin(p.path))} studio --no-open --port=${port} >> ${JSON.stringify(log)} 2>&1 & echo $!`;
    const r = await run(["/bin/sh", "-c", cmd], p.path, 10_000);
    const pid = Number(r.out.trim());

    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline) {
      await Bun.sleep(250);
      const text = readFileSync(log, "utf8");
      const ready = text.match(/Server ready - (?:Local: )?http:\/\/localhost:(\d+)/);
      // "on port N." up to 4.0.538, "at http://localhost:N" from 4.0.539.
      const already = text.match(/Already running (?:on port |at http:\/\/localhost:)(\d+)/);
      if (ready || already) {
        const actual = Number((ready ?? already)![1]);
        s.port = actual;
        if (ready) s.pid = pid;
        s.autoStoppedAt = undefined;
        saveState();
        // Wait for the first bundle so the redirect lands on a working page.
        while (Date.now() < deadline && !(await probe(actual))) await Bun.sleep(250);
        return `http://localhost:${actual}`;
      }
      if (!pidAlive(pid) && text.trim()) {
        throw new Error(text.split("\n").filter(Boolean).slice(-8).join("\n"));
      }
    }
    throw new Error("Studio took longer than 90 s to start. Check the log in .data/logs.");
  });

/** PIDs of `remotion studio` processes whose working directory is `dir`. */
const studioPids = async (dir: string) => {
  const r = await run(["/bin/ps", "-axo", "pid=,command="], HOME, 5000);
  const pids: number[] = [];
  for (const line of r.out.split("\n")) {
    const m = line.trim().match(/^(\d+)\s+(.*)$/);
    if (!m || !/remotion(\.js)?["']?\s+studio|remotion studio/.test(m[2])) continue;
    const cwd = await run(["/usr/sbin/lsof", "-a", "-d", "cwd", "-p", m[1], "-Fn"], HOME, 3000);
    const path = cwd.out.split("\n").find((l) => l.startsWith("n"))?.slice(1);
    if (path && resolve(path) === resolve(dir)) pids.push(Number(m[1]));
  }
  return pids;
};

const stopStudio = async (p: Project) => {
  const s = ps(p.id);
  const pids = new Set(await studioPids(p.path));
  if (s.pid && pidAlive(s.pid)) pids.add(s.pid);
  for (const pid of pids) killTree(pid);
  s.pid = undefined;
  saveState();
  return pids.size;
};

// ───────────────────────── API ─────────────────────────

const projectJson = async (p: Project) => {
  const s = ps(p.id);
  const port = s.port ?? p.port!;
  if (p.missing) {
    return {
      id: p.id, name: p.name, description: "", path: p.path.replace(HOME, "~"), accent: null, port,
      running: false, missing: true, lastOpened: s.lastOpened ?? null, lastSeenRunning: s.lastSeenRunning ?? null,
      lastEdited: null, git: null, compositions: s.compositions ?? null, defaultComposition: null, recent: s.recent ?? [],
      thumb: existsSync(thumbPath(p.id)) ? `/thumb/${p.id}?v=${s.thumbKey ?? "0"}` : null, thumbStale: false,
      thumbnail: p.thumbnail ?? null, noUpgrade: !!p.noUpgrade,
    };
  }
  const [running, git] = await Promise.all([probe(port), gitHead(p.path)]);
  if (running && Date.now() - (s.lastSeenRunning ?? 0) > 60_000) {
    s.lastSeenRunning = Date.now();
    saveState();
  }
  const edited = lastActivity(p.path);
  return {
    missing: false,
    lastSeenRunning: s.lastSeenRunning ?? null,
    recent: s.recent ?? [],
    id: p.id,
    name: p.name,
    description: p.description ?? "",
    path: p.path.replace(HOME, "~"),
    accent: p.accent ?? null,
    port,
    running,
    lastOpened: s.lastOpened ?? null,
    lastEdited: edited,
    git,
    compositions: s.compositions ?? null,
    defaultComposition: p.defaultComposition ?? null,
    thumbnail: p.thumbnail ?? null,
    noUpgrade: !!p.noUpgrade,
    thumb: existsSync(thumbPath(p.id)) ? `/thumb/${p.id}?v=${encodeURIComponent(s.thumbKey ?? "0")}` : null,
    thumbStale: !(s.thumbKey && s.thumbKey.startsWith(thumbSourceKey(p, edited))),
    autoStoppedAt: s.autoStoppedAt ?? null,
  };
};

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

const studioUrl = (base: string, p: Project, comp?: string) => {
  const target = comp ?? p.defaultComposition;
  return target ? `${base}/${encodeURIComponent(target)}` : base;
};


// ───────────── Studios on the hub's own domain: re.motion/<Composition> ─────────────
//
// On the public host (http://re.motion, via Caddy) a Studio is served at
// re.motion/<CompositionId> instead of localhost:<port>/<CompositionId>. The
// page picks its Studio by composition (case-insensitive: /pickstrailer works);
// the requests that page makes (/bundle.js, /api/…, /events) are routed by their
// Referer, so Studios for different projects can be open side by side. Anything
// ambiguous falls back to the last Studio opened on this host (a cookie).
const PUBLIC_HOST = "re.motion";

// Reachable from your other devices through Tailscale Serve at this Mac's
// tailnet name (https://<mac>.<tailnet>.ts.net). The name is read from the
// Tailscale app, never hard-coded, and only that exact name is trusted.
const TAILSCALE = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";
let tailnetHost = "";
let tailnetAddrs: { v4: string | null; v6: string | null } = { v4: null, v6: null };
const refreshTailnetHost = async () => {
  if (!existsSync(TAILSCALE)) return;
  try {
    // The app binary acts as a CLI only when TERM is set; launchd doesn't set it,
    // and without it the binary tries to launch the GUI and fails.
    const proc = Bun.spawn([TAILSCALE, "status", "--json"], { env: { ...process.env, TERM: "xterm-256color" }, stdout: "pipe", stderr: "ignore" });
    const d = JSON.parse(await new Response(proc.stdout).text());
    const next = String(d?.Self?.DNSName ?? "").replace(/\.$/, "").toLowerCase();
    const ips: string[] = d?.Self?.TailscaleIPs ?? [];
    tailnetAddrs = { v4: ips.find((ip) => ip.includes(".")) ?? null, v6: ips.find((ip) => ip.includes(":")) ?? null };
    if (next !== tailnetHost) console.log(`tailnet name: ${next || "(none)"}`);
    tailnetHost = next;
  } catch (e) {
    console.error("tailscale status failed:", (e as Error).message);
  }
};
refreshTailnetHost();
setInterval(refreshTailnetHost, 60_000);
/** Extra names other tailnet devices can type (answered by dns.ts via Tailscale split DNS). */
const tailnetNames = () => {
  try {
    return (JSON.parse(readFileSync(join(HUB_DIR, "projects.json"), "utf8")).tailnetNames as string[] | undefined) ?? [PUBLIC_HOST];
  } catch {
    return [PUBLIC_HOST];
  }
};
/** Host names that reach the hub from a browser (re.motion, the tailnet name, extra names). */
export const publicHosts = () =>
  [...new Set([PUBLIC_HOST, ...tailnetNames(), tailnetHost, tailnetHost.split(".")[0]].filter(Boolean).map((h) => h.toLowerCase()))];
if (process.env.ENABLE_TAILNET_DNS === "true") {
  startTailnetDns({ names: tailnetNames, addrs: () => tailnetAddrs });
}
/** Tailscale Serve and Caddy may pass the browser's host as X-Forwarded-Host. */
const requestHost = (req: Request) => (req.headers.get("x-forwarded-host") ?? req.headers.get("host") ?? "").split(":")[0].toLowerCase();
const STUDIO_COOKIE = "rm_studio";
const isPublicHost = (req: Request) => publicHosts().includes(requestHost(req));
const learnedPages = new Map<string, string>(); // lower-case first path segment → project id

const cookieProject = (req: Request) => req.headers.get("cookie")?.match(/(?:^|;\s*)rm_studio=([^;]+)/)?.[1];

const compositionOwners = (seg: string) => {
  if (!discoverCache) discover();
  return compIndex.get(seg) ?? [];
};

/** The Studio a page path belongs to (and the exact-case composition id, if known). */
const studioForPage = (req: Request, pagePath: string): { p: Project; comp: string | null } | null => {
  const seg = decodeURIComponent(pagePath.split("/").filter(Boolean)[0] ?? "").toLowerCase();
  const fromCookie = cookieProject(req);
  if (seg) {
    const owners = compositionOwners(seg);
    const pick = owners.length === 1 ? owners[0] : owners.find((o) => o.p.id === fromCookie);
    if (pick) return pick;
    const learned = learnedPages.get(seg);
    const lp = learned ? findProject(learned) : undefined;
    if (lp) return { p: lp, comp: null };
  }
  const cp = fromCookie ? findProject(fromCookie) : undefined;
  return cp && !cp.missing ? { p: cp, comp: null } : null;
};

const withStudioCookie = (res: Response, id: string) => {
  const h = new Headers(res.headers);
  h.append("set-cookie", `${STUDIO_COOKIE}=${id}; Path=/; SameSite=Lax`);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
};

const FONT_CACHE = join(DATA, "fontcache");
const FONT_HOSTS = new Set(["fonts.gstatic.com", "fonts.googleapis.com"]);
const fontInflight = new Map<string, Promise<boolean>>();
const fontCacheResponse = async (req: Request, url: URL) => {
  const cors = { "access-control-allow-origin": "*" };
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: { ...cors, "access-control-allow-headers": "*" } });
  const rest = url.pathname.slice("/fontcache/".length);
  const host = rest.split("/")[0];
  if (!FONT_HOSTS.has(host) || rest.includes("..")) return new Response("", { status: 404, headers: cors });
  const upstream = `https://${rest}${url.search}`;
  const key = new Bun.CryptoHasher("sha1").update(upstream).digest("hex");
  const body = join(FONT_CACHE, key);
  const meta = `${body}.type`;
  if (!existsSync(body)) {
    let job = fontInflight.get(key);
    if (!job) {
      job = (async () => {
        try {
          const r = await fetch(upstream, { signal: AbortSignal.timeout(20_000) });
          if (!r.ok) return false;
          mkdirSync(FONT_CACHE, { recursive: true });
          const buf = new Uint8Array(await r.arrayBuffer());
          writeFileSync(`${body}.tmp`, buf);
          writeFileSync(meta, r.headers.get("content-type") ?? "application/octet-stream");
          renameSync(`${body}.tmp`, body);
          return true;
        } catch {
          return false;
        } finally {
          fontInflight.delete(key);
        }
      })();
      fontInflight.set(key, job);
    }
    if (!(await job)) return new Response("", { status: 502, headers: cors });
  }
  return new Response(Bun.file(body), {
    headers: { ...cors, "content-type": readFileSync(meta, "utf8"), "cache-control": "public, max-age=31536000, immutable" },
  });
};

/** The origin the browser used (Tailscale Serve terminates HTTPS in front of us). */
const publicOrigin = (req: Request) => {
  const host = req.headers.get("x-forwarded-host") ?? req.headers.get("host") ?? new URL(req.url).host;
  const proto = req.headers.get("x-forwarded-proto") ?? new URL(req.url).protocol.replace(":", "");
  return `${proto}://${host}`;
};
const escAttr = (v: string) => v.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

/** Home Screen / bookmark metadata for a Studio page: project icon, name, share image. */
const studioHead = (req: Request, p: Project, comp: string) => {
  const o = publicOrigin(req);
  const title = `${comp} · ${p.name}`;
  const img = existsSync(thumbPath(p.id)) ? `${o}/thumb/${p.id}?v=${state.projects[p.id]?.thumbKey ?? "0"}` : `${o}/brand/og.png`;
  const icon = `/icon/${encodeURIComponent(p.id)}.png?v=${state.projects[p.id]?.thumbKey ?? "0"}`;
  return [
    `<title>${escAttr(title)} · re.motion</title>`,
    `<meta name="description" content="${escAttr(`${p.name} in Remotion Studio, via re.motion`)}">`,
    `<link rel="apple-touch-icon" href="${icon}">`,
    `<meta name="apple-mobile-web-app-capable" content="yes">`,
    `<meta name="mobile-web-app-capable" content="yes">`,
    `<meta name="apple-mobile-web-app-status-bar-style" content="black">`,
    `<meta name="apple-mobile-web-app-title" content="${escAttr(p.name)}">`,
    `<meta name="application-name" content="${escAttr(p.name)}">`,
    `<meta name="theme-color" content="#0c0d10">`,
    `<meta property="og:type" content="website">`,
    `<meta property="og:site_name" content="re.motion">`,
    `<meta property="og:title" content="${escAttr(title)}">`,
    `<meta property="og:description" content="Open ${escAttr(comp)} in Remotion Studio">`,
    `<meta property="og:image" content="${escAttr(img)}">`,
    `<meta property="og:url" content="${escAttr(`${o}/${encodeURIComponent(comp)}`)}">`,
    `<meta name="twitter:card" content="summary_large_image">`,
  ].join("");
};

/** A square Home Screen icon cut from the project's poster frame (cached per thumbnail). */
const projectIcon = async (id: string): Promise<string | null> => {
  if (!state.projects[id]) return null; // only known projects (also keeps paths inside .data)
  const src = thumbPath(id);
  if (!existsSync(src)) return null;
  const key = state.projects[id]?.thumbKey ?? "0";
  const dir = join(DATA, "icons");
  const out = join(dir, `${id}-${String(key).replace(/[^\w.-]/g, "")}.png`);
  if (existsSync(out)) return out;
  mkdirSync(dir, { recursive: true });
  const tmp = `${out}.tmp.jpg`;
  // Fill the square: scale the shorter side to 360, then centre-crop.
  const txt = (await run(["/usr/bin/sips", "-g", "pixelWidth", "-g", "pixelHeight", src], dir)).out;
  const w = Number(/pixelWidth: (\d+)/.exec(txt)?.[1] ?? 16);
  const h = Number(/pixelHeight: (\d+)/.exec(txt)?.[1] ?? 9);
  await run(["/usr/bin/sips", w >= h ? "--resampleHeight" : "--resampleWidth", "360", src, "--out", tmp], dir);
  await run(["/usr/bin/sips", "-c", "360", "360", tmp, "-s", "format", "png", "--out", out], dir);
  try { unlinkSync(tmp); } catch {}
  return existsSync(out) ? out : null;
};

const proxyToStudio = async (req: Request, server: Server, p: Project, comp?: string) => {
  const port = ps(p.id).port ?? p.port;
  const url = new URL(req.url);
  const origin = `http://127.0.0.1:${port}`;
  const headers = new Headers(req.headers);
  headers.delete("host");
  headers.delete("accept-encoding"); // plain bodies; nothing to re-encode
  // Studio's API expects its own origin.
  if (headers.has("origin")) headers.set("origin", origin);
  const ref = headers.get("referer");
  if (ref) headers.set("referer", ref.replace(/^https?:\/\/[^/]+/, origin));
  if (url.pathname === "/events") server.timeout(req, 0); // long-lived event stream
  const res = await fetch(`${origin}${url.pathname}${url.search}`, {
    method: req.method,
    headers,
    body: req.method === "GET" || req.method === "HEAD" ? undefined : req.body,
    redirect: "manual",
    // @ts-expect-error Bun streams request bodies
    duplex: "half",
  });
  const out = new Headers(res.headers);
  out.delete("content-encoding");
  out.delete("content-length");
  const loc = out.get("location");
  if (loc) out.set("location", loc.replace(/^https?:\/\/(localhost|127\.0\.0\.1):\d+/, ""));
  if (comp && res.ok && (out.get("content-type") ?? "").includes("text/html")) {
    // Only Studio's <title> is replaced. Its favicon link (#__remotion_favicon) must
    // stay: Studio's JS looks it up to show render progress and crashes without it.
    const html = (await res.text())
      .replace(/<title>[\s\S]*?<\/title>/i, "")
      .replace(/<head>/i, (h) => h + studioHead(req, p, comp));
    return new Response(html, { status: res.status, statusText: res.statusText, headers: out });
  }
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: out });
};

/** Route a request on the public host to a Studio, or return null to let the hub handle it. */
const routeToStudio = async (req: Request, server: Server, parts: string[]): Promise<Response | null> => {
  if (!isPublicHost(req)) return null;
  if (["bridge", "mcp", "thumb", "icon", "brand", "fontcache", "favicon.svg", "apple-touch-icon.png", "icon-512.png", "manifest.webmanifest"].includes(parts[0] ?? "")) return null;
  const url = new URL(req.url);
  // Chrome only sends Sec-Fetch-* to secure origins, and http://re.motion isn't
  // one, so a page load is also recognised by its Accept: text/html.
  const isPage =
    req.headers.get("sec-fetch-dest") === "document" ||
    (req.method === "GET" && (req.headers.get("accept") ?? "").includes("text/html"));
  if (isPage) {
    if (parts.length === 0 || findProject(parts[0])) return null; // launcher, or re.motion/<project>
    let hit = studioForPage(req, url.pathname);
    if (!hit || !hit.comp) {
      // Not indexed yet (a new composition): refresh every project's list once.
      await Promise.all(discover().filter((p) => !p.missing).map((p) => loadCompositions(p, true).catch(() => null)));
      hit = studioForPage(req, url.pathname) ?? hit;
    }
    if (!hit) return null;
    // Fix the case (re.motion/pickstrailer → /PicksTrailer) so Studio finds the composition.
    if (hit.comp && hit.comp !== parts[0]) {
      const rest = parts.slice(1).map(encodeURIComponent).join("/");
      return withStudioCookie(Response.redirect(`/${encodeURIComponent(hit.comp)}${rest ? `/${rest}` : ""}${url.search}`, 302), hit.p.id);
    }
    await ensureStudio(hit.p);
    learnedPages.set(parts[0].toLowerCase(), hit.p.id);
    // Automated checks (scripts/smoke.mjs) shouldn't reorder "recent" on the launcher.
    if (req.headers.get("x-rb-smoke") !== "1") recordOpen(hit.p, hit.comp ?? parts[0]);
    return withStudioCookie(await proxyToStudio(req, server, hit.p, hit.comp ?? parts[0]), hit.p.id);
  }
  // A request made by a page: route by the page that made it.
  let pagePath: string | null = null;
  try {
    const r = new URL(req.headers.get("referer") ?? "");
    if (r.host === url.host) pagePath = r.pathname;
  } catch {
    /* no referer */
  }
  if (pagePath === "/" || (pagePath && findProject(pagePath.split("/").filter(Boolean)[0] ?? ""))) return null; // the launcher's own calls
  const hit = studioForPage(req, pagePath ?? "/");
  return hit ? proxyToStudio(req, server, hit.p) : null;
};

/** Where to send the browser for a Studio: re.motion/<Composition> on the public host. */
const publicStudioPath = async (p: Project, comp?: string) => {
  let target = comp ?? p.defaultComposition ?? state.projects[p.id]?.compositions?.[0]?.id;
  // A project we haven't listed yet (e.g. just created): list its compositions
  // now. Never send a phone to localhost; fall back to re.motion/<project>.
  if (!target) target = (await loadCompositions(p).catch(() => []))[0]?.id;
  return `/${encodeURIComponent(target ?? p.id)}`;
};

const INDEX = join(HUB_DIR, "index.html");

const snapshots = createSnapshots(DATA, ENV);
const proof = createProof({ dataDir: DATA, env: ENV });

const settings = createSettings(DATA);
const layersJobs = createLayersJobs({ dataDir: DATA, snapshots, env: ENV });
settings.onChange((now, prev) => {
  if (now.layers && !prev.layers) {
    const all = discover().filter((p) => !p.missing && !p.internal && existsSync(remotionBin(p.path)));
    const fresh = all.filter((p) => !layersJobs.record(p.id)?.ok);
    for (const p of all.filter((x) => !fresh.includes(x))) void layersJobs.incremental(p).catch(() => 0);
    void layersJobs.enqueue(fresh);
  }
});

// After a restart, pick up projects that never got their verified pass.
if (settings.get().layers) {
  const pending = discover().filter((p) => !p.missing && !p.internal && existsSync(remotionBin(p.path)) && !layersJobs.record(p.id));
  if (pending.length) setTimeout(() => void layersJobs.enqueue(pending), 5_000);
}

// bridge is created below; music pushes progress through it.
let bridgeSend: (projectId: string, msg: unknown) => void = () => {};
const music = createMusic({ hubDir: HUB_DIR, dataDir: DATA, env: { ...ENV, PATH: `${join(HOME, ".local/bin")}:${ENV.PATH}` }, send: (id, m) => bridgeSend(id, m), claudeBin: () => findBin("claude") ?? undefined });

const updateProjectConfig = (id: string, patch: Partial<ProjectConfig>) => {
  const cfg = loadConfig();
  const prev = cfg.projects[id] ?? {};
  const next: ProjectConfig = { ...prev };
  if (patch.name !== undefined) {
    const v = String(patch.name).trim();
    if (v) next.name = v;
    else delete next.name;
  }
  if (patch.description !== undefined) {
    const v = String(patch.description).trim();
    if (v) next.description = v;
    else delete next.description;
  }
  if (patch.accent !== undefined) {
    const v = String(patch.accent).trim();
    if (/^#[0-9a-f]{3,8}$/i.test(v)) next.accent = v;
    else delete next.accent;
  }
  if (patch.defaultComposition !== undefined) {
    const v = String(patch.defaultComposition).trim();
    if (v) next.defaultComposition = v;
    else delete next.defaultComposition;
  }
  if (patch.thumbnail !== undefined) {
    if (patch.thumbnail && (patch.thumbnail.composition || patch.thumbnail.frame !== undefined)) {
      next.thumbnail = {
        ...(patch.thumbnail.composition ? { composition: String(patch.thumbnail.composition) } : {}),
        ...(patch.thumbnail.frame !== undefined && Number.isFinite(Number(patch.thumbnail.frame))
          ? { frame: Math.max(0, Math.round(Number(patch.thumbnail.frame))) }
          : {}),
      };
    } else delete next.thumbnail;
  }
  if (patch.noUpgrade !== undefined) {
    if (patch.noUpgrade) next.noUpgrade = true;
    else delete next.noUpgrade;
  }
  if (patch.hidden !== undefined) {
    if (patch.hidden) next.hidden = true;
    else delete next.hidden;
  }
  cfg.projects[id] = next;
  saveConfig(cfg);
  return next;
};

const bridge = createBridge({
  hubPort: PORT,
  snapshots,
  proof,
  dataDir: DATA,
  env: { ...ENV, PATH: `${join(HOME, ".local/bin")}:${ENV.PATH}` },
  discover,
  remotionBin,
  claudeBin: () => findBin("claude") ?? undefined,
  pageProject: (req, pagePath) => studioForPage(req, pagePath)?.p,
  publicHosts,
  settings,
  music,
  afterChat: async (p) => (settings.get().layers ? layersJobs.incremental(p) : null),
  setThumbFrame: async (projectId, composition, frame) => {
    const cur = findProject(projectId);
    if (!cur || cur.missing) throw new Error("Unknown project");
    updateProjectConfig(projectId, { thumbnail: { composition: composition || cur.defaultComposition, frame } });
    const fresh = findProject(projectId);
    if (fresh) await renderThumb(fresh, true);
    return { composition, frame };
  },
});
bridgeSend = bridge.send;

const renders = createRenders({ dataDir: DATA, env: ENV, remotionBin });

// ───────────── idle watchdog: stop Studios nobody is using ─────────────
//
// A Studio holds a bundler, a file watcher and hundreds of MB. Stop one when
// no tab has been open for idleStopMinutes (default 2 h), or when tabs are open
// but untouched for 4× that (a forgotten tab). Never while its chat or a render
// is running, or while Studio itself is rendering (its render children are
// alive). Any page load on re.motion boots it again in about a second.
const HUB_START = Date.now();
const studioIsRendering = async (dir: string) => {
  const pids = await studioPids(dir);
  if (!pids.length) return false;
  const r = await run(["/bin/ps", "-axo", "pid=,ppid=,comm="], HOME, 5000);
  const kids = new Map<number, { pid: number; comm: string }[]>();
  for (const line of r.out.split("\n")) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/);
    if (!m) continue;
    const list = kids.get(+m[2]) ?? [];
    list.push({ pid: +m[1], comm: m[3] });
    kids.set(+m[2], list);
  }
  const stack = [...pids];
  while (stack.length) {
    for (const k of kids.get(stack.pop()!) ?? []) {
      if (/chrome|headless|compositor|ffmpeg|ffprobe/i.test(k.comm)) return true;
      stack.push(k.pid);
    }
  }
  return false;
};
const idleSweep = async () => {
  // ~600 MB per idle Studio; reopening one takes a few seconds, so 45 min.
  const minutes = loadConfig().idleStopMinutes ?? 45;
  if (!minutes) return;
  const idleMs = minutes * 60_000;
  const now = Date.now();
  for (const p of discover()) {
    if (p.missing) continue;
    const s = ps(p.id);
    const port = s.port ?? p.port!;
    if (!(await probe(port))) continue;
    const a = bridge.activity(p.id);
    if (a.chatBusy || renders.busy(p.id)) continue;
    const touched = Math.max(HUB_START, s.lastOpened ?? 0, a.lastActive, a.lastTabGone);
    const idle = a.tabs === 0 ? now - touched >= idleMs : now - Math.max(HUB_START, a.lastActive) >= idleMs * 4;
    if (!idle || (await studioIsRendering(p.path))) continue;
    const stopped = await stopStudio(p).catch(() => 0);
    if (stopped) {
      s.autoStoppedAt = now;
      saveState();
      console.log(`idle: stopped ${p.id} (${a.tabs} tab(s), idle ${Math.round((now - touched) / 60_000)} min)`);
    }
  }
};
/**
 * Keep at most maxStudios (default 3) running: before booting another, stop
 * the least-recently-used Studio that has no open tab, no chat and no render.
 * Studios in use are never stopped, so the cap can be exceeded if all are busy.
 */
const makeRoomForStudio = async (except: string) => {
  const cap = loadConfig().maxStudios ?? 3;
  if (!cap) return;
  const running: { p: Project; used: number; busy: boolean }[] = [];
  for (const p of discover()) {
    if (p.missing || p.id === except) continue;
    const s = ps(p.id);
    if (!(await probe(s.port ?? p.port!))) continue;
    const a = bridge.activity(p.id);
    const busy = a.tabs > 0 || a.chatBusy || renders.busy(p.id) || (await studioIsRendering(p.path));
    running.push({ p, used: Math.max(s.lastOpened ?? 0, a.lastActive, a.lastTabGone), busy });
  }
  const idle = running.filter((r) => !r.busy).sort((a, b) => a.used - b.used);
  for (let over = running.length - (cap - 1); over > 0 && idle.length; over--) {
    const r = idle.shift()!;
    if (await stopStudio(r.p).catch(() => 0)) {
      ps(r.p.id).autoStoppedAt = Date.now();
      saveState();
      console.log(`studio cap ${cap}: stopped ${r.p.id} to make room for ${except}`);
    }
  }
};

// Remotion auto-upgrade (upgrade.ts): gate each release, then roll it out.
const upgrades = createUpgrades<Project>({
  hubDir: HUB_DIR,
  dataDir: DATA,
  env: ENV,
  enabled: () => settings.get().autoUpgrade,
  discover: () => discover(true),
  ensureStudio,
  stopStudio,
  running: (p) => probe(ps(p.id).port ?? p.port!),
  busy: async (p) => {
    const a = bridge.activity(p.id);
    return a.tabs > 0 || a.chatBusy || renders.busy(p.id) || (await studioIsRendering(p.path));
  },
  log: (m) => console.log(m),
});
setTimeout(() => void upgrades.tick(), 2 * 60_000);
setInterval(() => void upgrades.tick(), 60 * 60_000);

const janitor = createJanitor({
  dataDir: DATA,
  projectIds: () => discover().map((p) => p.id),
  activeBrowserVersions: () => {
    const keep = new Set<string>();
    const approved = upgrades.status().approved;
    if (approved) keep.add(approved);
    const tmplVer = projectVersion(join(HUB_DIR, "templates/project"));
    if (tmplVer) keep.add(tmplVer);
    for (const p of discover()) {
      if (p.missing) continue;
      const v = projectVersion(p.path);
      if (v) keep.add(v);
    }
    return keep;
  },
  activeIconFiles: () => {
    const keep = new Set<string>();
    for (const [id, s] of Object.entries(state.projects)) {
      const key = String(s.thumbKey ?? "0").replace(/[^\w.-]/g, "");
      keep.add(`${id}-${key}.png`);
    }
    return keep;
  },
  isRendering: () => renders.anyRunning() || layersJobs.anyRunning(),
  isUpgrading: () => upgrades.isRunning(),
  env: ENV,
});
janitor.start();

// IDLE_SWEEP_MS only exists for testing the watchdog quickly.
setInterval(() => idleSweep().catch((e) => console.error("idle sweep:", (e as Error).message)), Number(process.env.IDLE_SWEEP_MS ?? 5 * 60_000));

Bun.serve({
  hostname: "127.0.0.1",
  port: PORT,
  idleTimeout: 120,
  websocket: bridge.websocket,
  async fetch(req, server) {
    const url = new URL(req.url);
    const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);

    const studio = await routeToStudio(req, server, parts);
    if (studio) return studio;

    const bridged = await bridge.route(req, server, parts);
    if (bridged !== null) return bridged;

    if (req.method === "GET" && parts.length === 0) {
      // Link previews need absolute URLs, so the origin is filled in per request.
      const html = (await Bun.file(INDEX).text()).replaceAll("{{origin}}", escAttr(publicOrigin(req)));
      return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
    }
    if (req.method === "GET" && parts[0] === "favicon.svg") {
      return new Response(Bun.file(join(HUB_DIR, "favicon.svg")), { headers: { "content-type": "image/svg+xml" } });
    }
    // Home Screen app: icon + manifest (installable, opens full screen).
    const STATIC: Record<string, string> = {
      "apple-touch-icon.png": "image/png",
      "icon-512.png": "image/png",
      "manifest.webmanifest": "application/manifest+json",
    };
    if (req.method === "GET" && parts.length === 1 && STATIC[parts[0]]) {
      return new Response(Bun.file(join(HUB_DIR, parts[0])), { headers: { "content-type": STATIC[parts[0]], "cache-control": "max-age=3600" } });
    }

    // Remotion upgrades: GET status, POST (x-hub) to check and roll out now (upgrade.ts).
    if (parts[0] === "api" && parts[1] === "upgrade") {
      if (req.method === "POST") {
        if (req.headers.get("x-hub") !== "1") return json({ error: "Missing x-hub header" }, 403);
        void upgrades.tick({ force: true, retest: url.searchParams.has("retest") });
      }
      return json(upgrades.status());
    }
    // Disk janitor on demand: GET /api/janitor[?dry=1] (janitor.ts).
    if (req.method === "GET" && parts[0] === "api" && parts[1] === "janitor") {
      return json(await janitor.run({ dry: url.searchParams.has("dry") }));
    }
    // New Project: template + cloned packages, no download (newproject.ts).
    if (parts[0] === "api" && parts[1] === "new-project") {
      if (req.method === "GET") return json({ formats: FORMATS });
      if (req.method !== "POST" || req.headers.get("x-hub") !== "1") return json({ error: "POST with x-hub: 1" }, 403);
      try {
        const body = (await req.json()) as { name: string; format?: string; seconds?: number; fps?: number };
        const made = await createProject(body, { codeRoot: expand(loadConfig().newProjectDir ?? "~/code"), env: ENV, hubPort: PORT });
        invalidateDiscover();
        // A Studio left running from an earlier project with this name (deleted
        // folder, same slug) would be adopted by "open" and serve stale files.
        const prior = findProject(made.id);
        if (prior && ps(made.id).pid) await stopStudio(prior).catch(() => 0);
        console.log(`new project ${made.id} in ${made.totalMs} ms`, made.timings);
        return json(made);
      } catch (e) {
        return json({ error: (e as Error).message }, 400);
      }
    }
    // Re-run the verified layers pass for one project (after fixing whatever it reported).
    if (req.method === "POST" && parts[0] === "api" && parts[1] === "layers" && parts[2]) {
      if (req.headers.get("x-hub") !== "1") return json({ error: "Missing x-hub header" }, 403);
      const p = findProject(parts[2]);
      if (!p || p.missing) return json({ error: "Unknown project" }, 404);
      void layersJobs.enqueue([p], { force: true });
      return json({ queued: p.id });
    }
    if (parts[0] === "api" && parts[1] === "settings") {
      if (req.method === "POST") {
        if (req.headers.get("x-hub") !== "1") return json({ error: "Missing x-hub header" }, 403);
        try {
          settings.set(await req.json());
        } catch {
          return json({ error: "Expected JSON" }, 400);
        }
      }
      const layers = Object.fromEntries(
        discover().filter((p) => !p.missing && !p.internal).map((p) => [p.id, { ...layersJobs.status()[p.id], record: layersJobs.record(p.id) }]),
      );
      return json({ settings: settings.get(), layers, upgrade: upgrades.status() });
    }
    if (parts[0] === "api") {
      if (req.method === "GET" && parts[1] === "log" && parts[2]) {
        // Tail of a Studio's startup log, for the boot overlay.
        const f = Bun.file(logPath(parts[2].replace(/[^\w.-]/g, "")));
        const text = (await f.exists()) ? await f.text() : "";
        const lines = text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").split(/[\r\n]+/).map((l) => l.trim()).filter(Boolean);
        return json({ lines: lines.slice(-4) });
      }
      // Batch sessions endpoint: one scan for all projects instead of N parallel requests.
      if (req.method === "GET" && parts[1] === "sessions" && !parts[2]) {
        const active = discover().filter((x) => !x.missing && !x.internal);
        const map = await sessionsByProject(active.map((x) => ({ id: x.id, path: x.path })));
        const out: Record<string, unknown[]> = {};
        for (const [id, list] of Object.entries(map)) {
          out[id] = list.map((x) => ({
            ...x,
            command: resumeCommand(x),
            canLaunch: agentAvailable(x.agent),
            activeNow: Date.now() - x.lastActive < 3 * 60_000,
          }));
        }
        return json(out);
      }
      if (req.method === "GET" && parts[1] === "sessions" && parts[2]) {
        const all = discover();
        const p = all.find((x) => x.id === parts[2]);
        if (!p || p.missing) return json([]);
        const list = await sessionsFor(p.path, all.filter((x) => !x.missing).map((x) => x.path));
        return json(
          list.map((x) => ({
            ...x,
            command: resumeCommand(x),
            canLaunch: agentAvailable(x.agent),
            activeNow: Date.now() - x.lastActive < 3 * 60_000,
          })),
        );
      }
      if (req.method === "GET" && parts[1] === "proof" && parts[2]) {
        // Issue count for the launcher's Render menu (a nudge before rendering typos).
        const p = findProject(parts[2]);
        if (!p || p.missing) return json({ error: "Unknown project" }, 404);
        try {
          const r = await proof.check(p.id, p.path);
          return json({ count: r.issues.length, spelling: r.issues.filter((i) => i.category === "spelling").length, checkedStrings: r.checkedStrings });
        } catch (e) {
          return json({ error: (e as Error).message }, 503);
        }
      }
      if (req.method === "GET" && parts[1] === "host") {
        // Diagnostics for remote access: what the hub sees and whether it counts as its own name.
        return json({
          host: req.headers.get("host"),
          forwardedHost: req.headers.get("x-forwarded-host"),
          seenAs: requestHost(req),
          publicHosts: publicHosts(),
          isPublic: isPublicHost(req),
        });
      }
      if (req.method === "GET" && parts[1] === "renders") {
        return json(
          renders.list().map(({ projectPath, ...j }) => ({
            ...j,
            outputs: j.outputs.map((o) => o.replace(HOME, "~")),
            hasFile: !!(j.outputs.at(-1) && existsSync(j.outputs.at(-1)!)),
            fileExt: j.outputs.at(-1) ? extname(j.outputs.at(-1)!).toLowerCase() : "",
          })),
        );
      }
      // Download or stream a finished render output (works on phone over Tailscale and desktop).
      if (req.method === "GET" && parts[1] === "job" && parts[2] && parts[3] === "download") {
        const job = renders.get(Number(parts[2]));
        const idx = url.searchParams.has("index") ? Number(url.searchParams.get("index")) : -1;
        const file = job ? (idx >= 0 ? job.outputs[idx] : job.outputs.at(-1)) : undefined;
        if (!file || !existsSync(file)) return new Response("Output not found", { status: 404 });
        const ext = extname(file).toLowerCase();
        const mime =
          ext === ".mp4" ? "video/mp4" : ext === ".mov" ? "video/quicktime" : ext === ".webm" ? "video/webm" : ext === ".png" ? "image/png" : ext === ".jpg" || ext === ".jpeg" ? "image/jpeg" : "application/octet-stream";
        const inline = url.searchParams.has("inline");
        const disp = inline ? "inline" : `attachment; filename="${basename(file).replace(/"/g, "")}"`;
        const f = Bun.file(file);
        const total = f.size;
        const range = req.headers.get("range");
        if (range) {
          const m = range.match(/bytes=(\d*)-(\d*)/);
          if (m) {
            const start = m[1] ? Number(m[1]) : Math.max(0, total - Number(m[2] || 0));
            const end = m[2] ? Math.min(total - 1, Number(m[2])) : total - 1;
            if (start <= end && start < total) {
              return new Response(f.slice(start, end + 1), {
                status: 206,
                headers: {
                  "content-type": mime,
                  "content-disposition": disp,
                  "accept-ranges": "bytes",
                  "content-range": `bytes ${start}-${end}/${total}`,
                  "content-length": String(end - start + 1),
                },
              });
            }
          }
        }
        return new Response(f, {
          headers: {
            "content-type": mime,
            "content-disposition": disp,
            "accept-ranges": "bytes",
            "content-length": String(total),
          },
        });
      }
      if (req.method === "POST" && parts[1] === "job" && parts[2] && parts[3]) {
        if (req.headers.get("x-hub") !== "1") return json({ error: "Missing x-hub header" }, 403);
        const job = renders.get(Number(parts[2]));
        if (!job) return json({ error: "Unknown render" }, 404);
        if (parts[3] === "cancel") return json({ ok: renders.cancel(job.id) });
        if (parts[3] === "clear") return renders.clearFinished(), json({ ok: true });
        const file = job.outputs.at(-1);
        if (!file || !existsSync(file)) return json({ error: "Output not found" }, 404);
        if (parts[3] === "open") await run(["/usr/bin/open", file], HOME);
        if (parts[3] === "reveal") await run(["/usr/bin/open", "-R", file], HOME);
        return json({ ok: true });
      }
      if (req.method === "GET" && parts[1] === "projects") {
        const list = await Promise.all(discover().filter((p) => !p.internal).map(projectJson));
        return json(list);
      }
      if (req.method !== "POST") return json({ error: "Not found" }, 404);
      if (req.headers.get("x-hub") !== "1") return json({ error: "Missing x-hub header" }, 403);
      const p = parts[2] ? findProject(parts[2]) : undefined;
      if (!p) return json({ error: "Unknown project" }, 404);
      try {
        switch (parts[1]) {
          case "project": {
            const body = (await req.json().catch(() => null)) as Partial<ProjectConfig> | null;
            if (!body || typeof body !== "object") return json({ error: "Expected JSON" }, 400);
            const prevThumb = JSON.stringify(p.thumbnail ?? null);
            updateProjectConfig(p.id, body);
            const updated = findProject(p.id);
            if (!updated) return json({ hidden: true, id: p.id });
            if (JSON.stringify(updated.thumbnail ?? null) !== prevThumb && !updated.missing) {
              await renderThumb(updated, true);
            }
            return json(await projectJson(updated));
          }
          case "open": {
            const base = await ensureStudio(p);
            const comp = url.searchParams.get("composition") ?? undefined;
            recordOpen(p, comp ?? p.defaultComposition ?? null);
            if (isPublicHost(req)) return withStudioCookie(json({ url: await publicStudioPath(p, comp) }), p.id);
            return json({ url: studioUrl(base, p, comp) });
          }
          case "resume": {
            // Only sessions the scan found; never an arbitrary id or path.
            const agent = url.searchParams.get("agent") ?? "claude";
            const sess = findSession(agent, url.searchParams.get("session") ?? "");
            if (!sess) return json({ error: "Unknown session" }, 404);
            if (!agentAvailable(sess.agent)) return json({ error: `${sess.agent} CLI isn't installed` }, 400);
            await openInTerminal(LAUNCH, `resume-${sess.id}`, resumeCommand(sess));
            return json({ ok: true, command: resumeCommand(sess) });
          }
          case "new-session": {
            if (p.missing) return json({ error: "Project folder is missing" }, 400);
            const cmd = `cd '${p.path.replace(/'/g, `'\\''`)}' && claude`;
            await openInTerminal(LAUNCH, `new-${p.id}`, cmd);
            return json({ ok: true, command: cmd });
          }
          case "forget":
            delete state.projects[p.id];
            invalidateDiscover();
            saveState(true);
            return json({ ok: true });
          case "stop":
            return json({ stopped: await stopStudio(p) });
          case "render": {
            if (p.missing) return json({ error: "Project folder is missing" }, 400);
            const kind = (url.searchParams.get("kind") ?? "video") as RenderKind;
            if (!["video", "share", "poster"].includes(kind)) return json({ error: "Unknown render kind" }, 400);
            const comps = await loadCompositions(p);
            const comp = comps.find((c) => c.id === url.searchParams.get("composition")) ?? comps.find((c) => c.id === p.defaultComposition) ?? comps[0];
            if (!comp) return json({ error: "No compositions found" }, 400);
            const frame =
              kind === "poster"
                ? Math.min(comp.frames - 1, p.thumbnail?.composition === comp.id && p.thumbnail.frame !== undefined ? p.thumbnail.frame : Math.floor(comp.frames * 0.6))
                : undefined;
            return json(renders.enqueue(p, comp.id, kind, frame));
          }
          case "refresh":
            await loadCompositions(p, true);
            await renderThumb(p, true);
            return json(await projectJson(p));
          case "warm":
            // Background: compositions + thumbnail, then report.
            await loadCompositions(p);
            await renderThumb(p);
            return json(await projectJson(p));
          case "reveal":
            await run(["/usr/bin/open", "-R", join(p.path, "package.json")], HOME);
            return json({ ok: true });
          case "editor":
            await run(["/usr/bin/open", "-a", "Cursor", p.path], HOME);
            return json({ ok: true });
        }
      } catch (e) {
        return json({ error: (e as Error).message }, 500);
      }
      return json({ error: "Not found" }, 404);
    }

    // Google Fonts through a disk cache (see editor/templates/font-cache.ts.txt):
    // Studios on a phone, offline, or mid-render never depend on reaching Google.
    if ((req.method === "GET" || req.method === "OPTIONS") && parts[0] === "fontcache") {
      return fontCacheResponse(req, url);
    }
    if (req.method === "GET" && parts[0] === "brand" && parts.length === 2 && /^[\w@.-]+\.(png|svg)$/.test(parts[1])) {
      const f = Bun.file(join(HUB_DIR, "brand", parts[1]));
      return (await f.exists())
        ? new Response(f, { headers: { "content-type": parts[1].endsWith(".svg") ? "image/svg+xml" : "image/png", "cache-control": "max-age=86400" } })
        : new Response("", { status: 404 });
    }
    if (req.method === "GET" && parts[0] === "icon" && parts[1]?.endsWith(".png")) {
      const file = await projectIcon(parts[1].slice(0, -4)).catch(() => null);
      return new Response(Bun.file(file ?? join(HUB_DIR, "brand", "apple-touch-icon.png")), {
        headers: { "content-type": "image/png", "cache-control": file ? "max-age=31536000" : "no-cache" },
      });
    }
    if (req.method === "GET" && parts[0] === "thumb" && parts[1]) {
      const f = Bun.file(thumbPath(parts[1]));
      return (await f.exists())
        ? new Response(f, { headers: { "content-type": "image/jpeg", "cache-control": "max-age=31536000" } })
        : new Response("", { status: 404 });
    }

    // Deep link: re.motion/<project>[/<composition>] → straight into Studio.
    if (req.method === "GET" && parts.length >= 1) {
      const p = findProject(parts[0]);
      if (p) {
        try {
          const base = await ensureStudio(p);
          recordOpen(p, parts[1] ?? p.defaultComposition ?? null);
          if (isPublicHost(req)) return withStudioCookie(Response.redirect(await publicStudioPath(p, parts[1]), 302), p.id);
          return Response.redirect(studioUrl(base, p, parts[1]), 302);
        } catch (e) {
          return new Response(`Couldn't start ${p.name}:\n\n${(e as Error).message}`, { status: 500 });
        }
      }
    }
    return new Response("Not found", { status: 404 });
  },
});

console.log(`re.motion hub on http://127.0.0.1:${PORT}`);
// Warm the session index so the first card that asks gets an instant answer.
persistSessionsIndex(join(DATA, "sessions-index.json"));
refreshSessions(discover().filter((p) => !p.missing).map((p) => p.path)).then(() => console.log("session index ready"));
