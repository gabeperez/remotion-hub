/**
 * Agent conversations (Claude Code, Codex) linked to projects, so a project
 * card can offer "resume the chat that built this".
 *
 * A session belongs to a project when its log references the project folder
 * often enough (working-directory changes, file edits, commands). Logs are
 * large, so each file is parsed once and cached by size + mtime.
 */
import { existsSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const HOME = homedir();
const CLAUDE_DIR = join(HOME, ".claude/projects");
const CODEX_DIR = join(HOME, ".codex/sessions");

export type AgentSession = {
  agent: "claude" | "codex";
  id: string;
  title: string;
  lastPrompt: string;
  startedAt: number | null;
  lastActive: number;
  /** Where the session was launched; `claude --resume` must run from here. */
  launchCwd: string;
  webUrl: string | null;
  turns: number;
  mentions: number;
};

type Parsed = Omit<AgentSession, "mentions"> & { text: null };

/**
 * Parser state per log, advanced line by line. Logs only ever grow (append),
 * so each refresh reads just the new bytes, in chunks: memory stays at one
 * chunk no matter how big the transcripts get (they reach 100+ MB; reading
 * them whole spiked the hub to 2 GB at startup).
 */
type LineState = {
  agent: "claude" | "codex";
  id: string;
  launchCwd: string;
  startedAt: number | null;
  title: string;
  bridge: string;
  firstPrompt: string;
  lastPrompt: string;
  turns: number;
};
type CacheEntry = {
  offset: number; // bytes consumed (complete lines only)
  mtime: number;
  st: LineState;
  meta: Parsed | null;
  mentions: Map<string, number>;
};
const cache = new Map<string, CacheEntry>();
const CHUNK = 4 * 1024 * 1024;

// The index survives restarts (offsets + parser state + mention counts), so a
// hub start reads only what was appended since, not ~1 GB of transcripts.
let indexPath: string | null = null;
export const persistSessionsIndex = (path: string) => {
  indexPath = path;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, { offset: number; mtime: number; st: LineState; mentions: [string, number][] }>;
    for (const [file, e] of Object.entries(raw)) cache.set(file, { offset: e.offset, mtime: e.mtime, st: e.st, meta: toMeta(e.st, e.mtime), mentions: new Map(e.mentions) });
  } catch {
    /* first run: full scan */
  }
};
const saveIndex = () => {
  if (!indexPath) return;
  const out: Record<string, unknown> = {};
  for (const [file, e] of cache) {
    const st = { ...e.st, firstPrompt: e.st.firstPrompt.slice(0, 200), lastPrompt: e.st.lastPrompt.slice(0, 400) };
    out[file] = { offset: e.offset, mtime: e.mtime, st, mentions: [...e.mentions] };
  }
  writeFileSync(`${indexPath}.tmp`, JSON.stringify(out));
  renameSync(`${indexPath}.tmp`, indexPath);
};
// Scanning is garbage-heavy (split lines of multi-MB logs); collect as we go so
// the first scan doesn't balloon the hub's memory before the GC catches up.
let sinceGc = 0;
const maybeGc = (bytes: number) => {
  sinceGc += bytes;
  if (sinceGc > 48 * 1024 * 1024) {
    sinceGc = 0;
    Bun.gc(true);
  }
};

const clean = (s: string) =>
  s
    .replace(/<[^>]+>[\s\S]*?<\/[^>]+>/g, " ") // injected <system-reminder>… blocks
    .replace(/\s+/g, " ")
    .trim();

const textOf = (content: unknown): string => {
  if (typeof content === "string") return content;
  if (Array.isArray(content))
    return content
      .map((c) => (typeof c === "string" ? c : c?.type === "text" ? c.text : ""))
      .filter(Boolean)
      .join(" ");
  return "";
};

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const mentionRes = new Map<string, RegExp>();
/** Occurrences of `path` as a whole path (not a prefix of a longer folder name). */
const countMentions = (text: string, path: string) => {
  let re = mentionRes.get(path);
  if (!re) mentionRes.set(path, (re = new RegExp(`${escapeRe(path)}(?=[/"'\\s\\\\,)]|$)`, "g")));
  re.lastIndex = 0;
  return (text.match(re) ?? []).length;
};

const freshState = (agent: "claude" | "codex"): LineState => ({ agent, id: "", launchCwd: "", startedAt: null, title: "", bridge: "", firstPrompt: "", lastPrompt: "", turns: 0 });

const claudeLine = (st: LineState, line: string) => {
  if (!st.launchCwd) {
    const m = line.match(/"cwd":"((?:[^"\\]|\\.)*)"/);
    if (m) st.launchCwd = JSON.parse(`"${m[1]}"`);
  }
  if (!st.startedAt) {
    const m = line.match(/"timestamp":"([^"]+)"/);
    if (m) st.startedAt = Date.parse(m[1]);
  }
  if (line.includes('"type":"ai-title"')) {
    try {
      st.title = JSON.parse(line).aiTitle ?? st.title;
    } catch {}
  } else if (line.includes('"type":"bridge-session"')) {
    const m = line.match(/"bridgeSessionId":"([^"]+)"/);
    if (m) st.bridge = m[1];
  } else if (line.includes('"type":"user"') && line.includes('"promptSource":"typed"')) {
    try {
      const d = JSON.parse(line);
      st.id ||= d.sessionId;
      const t = clean(textOf(d.message?.content));
      if (t) {
        st.firstPrompt ||= t;
        st.lastPrompt = t;
        st.turns++;
      }
    } catch {}
  }
  if (!st.id) {
    const m = line.match(/"sessionId":"([0-9a-f-]{36})"/);
    if (m) st.id = m[1];
  }
};

const codexLine = (st: LineState, line: string) => {
  if (line.includes('"type":"session_meta"')) {
    try {
      const p = JSON.parse(line).payload;
      st.id = p.id ?? p.session_id;
      st.launchCwd = p.cwd;
      st.startedAt = Date.parse(p.timestamp);
    } catch {}
  } else if (line.includes('"type":"user_message"')) {
    try {
      const t = clean(textOf(JSON.parse(line).payload?.message));
      if (t) {
        st.firstPrompt ||= t;
        st.lastPrompt = t;
        st.turns++;
      }
    } catch {}
  }
};

const toMeta = (st: LineState, mtime: number): Parsed | null => {
  if (!st.id || (st.agent === "claude" && st.turns === 0)) return null;
  return st.agent === "claude"
    ? {
        agent: "claude",
        id: st.id,
        title: st.title || st.firstPrompt.slice(0, 80),
        lastPrompt: st.lastPrompt,
        startedAt: st.startedAt,
        lastActive: mtime,
        launchCwd: st.launchCwd || HOME,
        // Remote-control bridge id cse_X ↔ web session session_X.
        webUrl: st.bridge.startsWith("cse_") ? `https://claude.ai/code/session_${st.bridge.slice(4)}` : null,
        turns: st.turns,
        text: null,
      }
    : {
        agent: "codex",
        id: st.id,
        title: st.firstPrompt.slice(0, 80) || "Codex session",
        lastPrompt: st.lastPrompt,
        startedAt: st.startedAt,
        lastActive: mtime,
        launchCwd: st.launchCwd || HOME,
        webUrl: null,
        turns: st.turns,
        text: null,
      };
};

/** Complete lines in [from, to), read in CHUNK-sized pieces. Returns the offset after the last complete line. */
const eachLine = async (file: string, from: number, to: number, onLine: (line: string) => void) => {
  const f = Bun.file(file);
  let pos = from;
  let carry = "";
  let consumed = from;
  while (pos < to) {
    const end = Math.min(to, pos + CHUNK);
    const buf = new Uint8Array(await f.slice(pos, end).arrayBuffer());
    pos = end;
    // Decode up to the last newline in this piece; the rest waits for the next piece.
    const nl = buf.lastIndexOf(10);
    if (nl < 0) {
      carry += new TextDecoder().decode(buf);
      continue;
    }
    const text = carry + new TextDecoder().decode(buf.subarray(0, nl));
    carry = new TextDecoder().decode(buf.subarray(nl + 1));
    consumed = pos - (buf.length - nl - 1);
    for (const line of text.split("\n")) if (line) onLine(line);
    maybeGc(buf.length);
  }
  return consumed;
};

const listFiles = () => {
  const out: { file: string; agent: "claude" | "codex" }[] = [];
  if (existsSync(CLAUDE_DIR))
    for (const dir of readdirSync(CLAUDE_DIR, { withFileTypes: true })) {
      if (!dir.isDirectory()) continue;
      const d = join(CLAUDE_DIR, dir.name);
      for (const f of readdirSync(d)) if (f.endsWith(".jsonl")) out.push({ file: join(d, f), agent: "claude" });
    }
  const walk = (d: string, depth: number) => {
    if (depth > 4 || !existsSync(d)) return;
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p, depth + 1);
      else if (e.name.endsWith(".jsonl")) out.push({ file: p, agent: "codex" });
    }
  };
  walk(CODEX_DIR, 0);
  return out;
};

let scanning: Promise<void> | null = null;

/** Parse what's new in each log and count mentions of each project path. */
export const refreshSessions = (projectPaths: string[]) =>
  (scanning ??= (async () => {
    try {
      const seen = new Set<string>();
      let readAny = false;
      for (const { file, agent } of listFiles()) {
        seen.add(file);
        let size: number;
        let mtime: number;
        try {
          const st = statSync(file);
          size = st.size;
          mtime = st.mtimeMs;
        } catch {
          continue;
        }
        let e = cache.get(file);
        // Rewritten or truncated (not an append): start over.
        if (e && size < e.offset) e = undefined;
        if (!e) {
          e = { offset: 0, mtime, st: freshState(agent), meta: null, mentions: new Map() };
          cache.set(file, e);
        }
        // A project path never counted in this file: count it over what's already been read.
        const missing = projectPaths.filter((p) => !e!.mentions.has(p));
        if (missing.length && e.offset > 0) {
          const counts = new Map(missing.map((p) => [p, 0]));
          await eachLine(file, 0, e.offset, (line) => {
            for (const p of missing) if (line.includes(p)) counts.set(p, counts.get(p)! + countMentions(line, p));
          });
          for (const [p, n] of counts) e.mentions.set(p, n);
          readAny = true;
        } else for (const p of missing) e.mentions.set(p, 0);
        if (size === e.offset && e.mtime === mtime) continue;
        const entry = e;
        readAny = true;
        entry.offset = await eachLine(file, entry.offset, size, (line) => {
          (agent === "claude" ? claudeLine : codexLine)(entry.st, line);
          for (const p of projectPaths) if (line.includes(p)) entry.mentions.set(p, (entry.mentions.get(p) ?? 0) + countMentions(line, p));
        });
        entry.mtime = mtime;
        entry.meta = toMeta(entry.st, mtime);
      }
      // Logs that were deleted.
      for (const f of cache.keys()) if (!seen.has(f)) cache.delete(f);
      if (readAny) {
        saveIndex();
        Bun.gc(true); // hand the scan's garbage back before the next request
      }
    } finally {
      scanning = null;
    }
  })());

/**
 * Match a session to a project while filtering out home-dir mega-sessions that
 * mention dozens of repos in passing (e.g. directory listings or audits).
 */
const matchProject = (e: CacheEntry, projectPath: string, allPaths: string[]): { direct: boolean; mentions: number } | null => {
  if (!e.meta) return null;
  const cwd = e.meta.launchCwd;
  const direct = cwd === projectPath || cwd.startsWith(projectPath + "/");
  const n = e.mentions.get(projectPath) ?? 0;
  if (direct) return { direct: true, mentions: Math.max(n, 1) };
  if (n < 5) return null;
  let total = 0;
  let distinct = 0;
  for (const p of allPaths) {
    const c = e.mentions.get(p) ?? 0;
    if (c > 0) {
      total += c;
      distinct++;
    }
  }
  if (distinct > 2 && n / Math.max(1, total) < 0.35) return null;
  return { direct: false, mentions: n };
};

/** Sessions that worked on `projectPath`, most recently active first. */
export const sessionsFor = async (projectPath: string, allPaths: string[], limit = 5): Promise<AgentSession[]> => {
  await refreshSessions(allPaths);
  const out: (AgentSession & { _direct: boolean })[] = [];
  for (const e of cache.values()) {
    const m = matchProject(e, projectPath, allPaths);
    if (m && e.meta) out.push({ ...e.meta, mentions: m.mentions, _direct: m.direct });
  }
  return out
    .sort((a, b) => Number(b._direct) - Number(a._direct) || b.lastActive - a.lastActive)
    .slice(0, limit)
    .map(({ _direct, ...s }) => s);
};

/** Batch lookup for every project in one refresh pass (avoids N+1 requests from the launcher). */
export const sessionsByProject = async (projects: { id: string; path: string }[], limit = 5): Promise<Record<string, AgentSession[]>> => {
  const allPaths = projects.map((p) => p.path);
  await refreshSessions(allPaths);
  const byId: Record<string, (AgentSession & { _direct: boolean })[]> = {};
  for (const p of projects) byId[p.id] = [];
  for (const e of cache.values()) {
    if (!e.meta) continue;
    for (const p of projects) {
      const m = matchProject(e, p.path, allPaths);
      if (m) byId[p.id].push({ ...e.meta, mentions: m.mentions, _direct: m.direct });
    }
  }
  const result: Record<string, AgentSession[]> = {};
  for (const p of projects) {
    result[p.id] = byId[p.id]
      .sort((a, b) => Number(b._direct) - Number(a._direct) || b.lastActive - a.lastActive)
      .slice(0, limit)
      .map(({ _direct, ...s }) => s);
  }
  return result;
};

export const findSession = (agent: string, id: string) => {
  for (const e of cache.values()) if (e.meta && e.meta.agent === agent && e.meta.id === id) return e.meta;
  return null;
};

// ───────────────────────── launching ─────────────────────────

const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

export const findBin = (name: string) =>
  [join(HOME, ".local/bin", name), `/opt/homebrew/bin/${name}`, `/usr/local/bin/${name}`, join(HOME, ".bun/bin", name)].find(
    existsSync,
  ) ?? null;

export const resumeCommand = (s: Pick<AgentSession, "agent" | "id" | "launchCwd">) => {
  const bin = s.agent === "claude" ? "claude --resume" : "codex resume";
  return `cd ${q(s.launchCwd)} && ${bin} ${s.id}`;
};

export const agentAvailable = (agent: "claude" | "codex") => !!findBin(agent);

/**
 * Open a new Terminal window running `command`. A .command file needs no
 * Automation permission (unlike AppleScript), and runs in a login shell so
 * PATH matches the user's own terminal.
 */
export const openInTerminal = async (dir: string, name: string, command: string) => {
  const file = join(dir, `${name.replace(/[^\w.-]/g, "_")}.command`);
  const bins = [join(HOME, ".local/bin"), "/opt/homebrew/bin", join(HOME, ".bun/bin")].join(":");
  await Bun.write(
    file,
    `#!/bin/zsh -l\n# Written by re.motion. Safe to delete.\nexport PATH=${q(bins)}:$PATH\nclear\n${command}\n`,
  );
  await Bun.spawn(["/bin/chmod", "700", file]).exited;
  await Bun.spawn(["/usr/bin/open", "-a", "Terminal", file]).exited;
};
