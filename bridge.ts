/**
 * Studio bridge: chat with Claude Code from inside Remotion Studio, with the
 * live Studio state (timeline, selection, playhead, compositions) as tools.
 *
 *   Studio page ──ws /bridge/ws──▶ hub ──http /mcp/:id──▶ Claude Code
 *
 * - Each project's src/studio-bridge.ts gives Studio a `document.modelContext`
 *   so Studio registers its WebMCP tools, then loads /bridge/client.js (the
 *   chat panel + tool relay).
 * - /mcp/:id is a minimal streamable-HTTP MCP server that mirrors those tools
 *   (plus render_frame) for any Claude Code session, in the panel or a terminal.
 * - Chat messages run `claude -p` in the project folder, resuming one session
 *   per project, and stream back to the panel.
 *
 * Only pages served from localhost/127.0.0.1 may open the socket, and the MCP
 * endpoint rejects any request carrying a non-local Origin, so other websites
 * can't reach either.
 */
import type { Server, ServerWebSocket } from "bun";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, watch, writeFileSync, type FSWatcher } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { resolveStack } from "./editor/stackmap";
import { applyPreset, clipAt, clipSource, editAnyText, inspect, insertClip, mediaKind, retimeClip, setClip, setText, splitClip } from "./editor/ops";
import { ensureDeps, ensureOverlaysRendered, supportsInteractive } from "./editor/setup";
import { renameAfterTextEdit } from "./editor/layers";
import { findMusicTargets, replaceMusicSrc } from "./editor/music-use";
import type { Snapshots } from "./snapshots";
import type { Proof } from "./proof";
import type { HubSettings } from "./settings";
import type { Music } from "./music";

type WatchRule = { files: string[]; run: string };
type ProjectLite = { id: string; path: string; name: string; port?: number; missing?: boolean; watch?: WatchRule[] };
type Tool = { name: string; description?: string; inputSchema?: unknown };
type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: Timer };
type Peer = { ws: ServerWebSocket<WsData>; project: ProjectLite; tools: Tool[]; pending: Map<number, Pending>; active: number };
type WsData = { projectId: string };
type ChatImg = { url: string; caption: string };
type ChatMsg = { role: "user" | "assistant"; text: string; tools?: string[]; images?: ChatImg[]; error?: string; checkpoint?: number; files?: number };
type Chat = { sessionId?: string; proc?: ReturnType<typeof Bun.spawn>; activeReply?: ChatMsg; history: ChatMsg[] };

export type BridgeDeps = {
  hubPort: number;
  dataDir: string;
  env: Record<string, string | undefined>;
  discover: () => ProjectLite[];
  remotionBin: (projectPath: string) => string;
  claudeBin: () => string | undefined;
  /** On the public host (re.motion): the project a Studio page path belongs to. */
  pageProject: (req: Request, pagePath: string) => ProjectLite | undefined;
  /** Browser-facing host names of the hub (re.motion, this Mac's tailnet name). */
  publicHosts: () => string[];
  /** Checkpoints under every chat turn and editor op (undo / redo / restore). */
  snapshots: Snapshots;
  /** Spelling and grammar for on-screen copy (American English). */
  proof: Proof;
  /** Hub-wide settings (text edit mode, layers), pushed to every tab. */
  settings: HubSettings;
  /** Compose Track + the per-project music library (public/music). */
  music: Music;
  /** Runs inside a chat turn's checkpoint after Claude edits code (e.g. applying layers). */
  afterChat?: (p: ProjectLite) => Promise<unknown>;
  /** Set a composition + frame as the launcher cover thumbnail and re-render it. */
  setThumbFrame?: (projectId: string, composition: string, frame: number) => Promise<unknown>;
};

const LOOPBACK_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;
const CLIENT_JS = join(import.meta.dir, "bridge-client.js");

export const createBridge = (deps: BridgeDeps) => {
  /** Pages allowed to use the bridge: loopback Studios, and the hub's own public names. */
  const isLocalOrigin = (origin: string | null) => {
    if (!origin) return false;
    if (LOOPBACK_ORIGIN.test(origin)) return true;
    try {
      return deps.publicHosts().includes(new URL(origin).hostname.toLowerCase());
    } catch {
      return false;
    }
  };
  // Every open Studio tab of a project stays connected. Chat events go to all of
  // them; Studio tool calls go to the tab the user touched most recently.
  const tabs = new Map<string, Set<Peer>>();
  const peers = {
    get: (id: string): Peer | undefined => {
      let best: Peer | undefined;
      for (const p of tabs.get(id) ?? []) if (!best || p.active > best.active) best = p;
      return best;
    },
  };
  const chatsPath = join(deps.dataDir, "chats.json");
  const saved = (() => {
    try {
      return JSON.parse(readFileSync(chatsPath, "utf8")) as Record<string, string>;
    } catch {
      return {} as Record<string, string>;
    }
  })();
  // Transcripts survive hub restarts, so a reply that finished while no tab was
  // connected is there when one reconnects.
  const historyPath = join(deps.dataDir, "chat-history.json");
  const savedHistory = (() => {
    try {
      return JSON.parse(readFileSync(historyPath, "utf8")) as Record<string, ChatMsg[]>;
    } catch {
      return {} as Record<string, ChatMsg[]>;
    }
  })();
  const chats = new Map<string, Chat>();
  /** When the last Studio tab of a project disconnected (for idle auto-stop). */
  const lastTabGone = new Map<string, number>();
  const chatFor = (id: string) => {
    let c = chats.get(id);
    if (!c) chats.set(id, (c = { sessionId: saved[id], history: savedHistory[id] ?? [] }));
    return c;
  };
  const persist = () => {
    const out: Record<string, string> = {};
    const hist: Record<string, ChatMsg[]> = { ...savedHistory };
    for (const [id, c] of chats) {
      if (c.sessionId) out[id] = c.sessionId;
      hist[id] = c.history.slice(-60);
    }
    writeFileSync(chatsPath, JSON.stringify({ ...saved, ...out }, null, 2));
    writeFileSync(historyPath, JSON.stringify(hist));
  };

  let nextCall = 1;
  const callStudio = (peer: Peer, name: string, input: unknown, timeoutMs = 30_000) =>
    new Promise<unknown>((resolve, reject) => {
      const id = nextCall++;
      const timer = setTimeout(() => {
        peer.pending.delete(id);
        reject(new Error(`Studio didn't answer ${name} within ${timeoutMs / 1000}s`));
      }, timeoutMs);
      peer.pending.set(id, { resolve, reject, timer });
      peer.ws.send(JSON.stringify({ type: "call", id, name, input: input ?? {} }));
    });

  deps.settings.onChange((settings) => {
    const text = JSON.stringify({ type: "settings", settings });
    for (const set of tabs.values()) for (const p of set) p.ws.send(text);
  });
  const send = (id: string, msg: unknown) => {
    const text = JSON.stringify(msg);
    for (const p of tabs.get(id) ?? []) p.ws.send(text);
  };
  const checkpointsMsg = (id: string) => {
    const { list, undo, redo } = deps.snapshots.list(id);
    const byId = new Map(list.map((c) => [c.id, c]));
    return {
      type: "checkpoints",
      list: list.slice(-25).reverse().map(({ before, after, ...c }) => c),
      undo: undo && { id: undo, label: byId.get(undo)!.label, files: byId.get(undo)!.files.length },
      redo: redo && { id: redo, label: byId.get(redo)!.label },
    };
  };
  const sendCheckpoints = (id: string) => send(id, checkpointsMsg(id));

  // ───────────── hub-side tools ─────────────

  const renderFrame = async (p: ProjectLite, peer: Peer | undefined, args: { composition?: string; frame?: number; scale?: number }) => {
    let comp = args.composition;
    let frame = args.frame;
    if ((!comp || frame === undefined) && peer) {
      const c = (await callStudio(peer, "get_composition", {})) as { compositionName?: string; currentFrame?: number };
      comp ??= c.compositionName ?? undefined;
      frame ??= c.currentFrame ?? 0;
    }
    if (!comp) throw new Error("No composition given and none is open in Studio.");
    const fileName = `${p.id}-${Date.now()}.jpeg`;
    const out = join(deps.dataDir, "frames", fileName);
    mkdirSync(join(deps.dataDir, "frames"), { recursive: true });
    const scale = Math.min(1, Math.max(0.1, args.scale ?? 0.5));
    const proc = Bun.spawn(
      [deps.remotionBin(p.path), "still", comp, out, `--frame=${frame ?? 0}`, `--scale=${scale}`, "--image-format=jpeg", "--log=error"],
      { cwd: p.path, env: deps.env, stdout: "pipe", stderr: "pipe" },
    );
    const code = await proc.exited;
    if (code !== 0 || !existsSync(out)) {
      throw new Error(`remotion still failed: ${(await new Response(proc.stderr).text()).slice(-800)}`);
    }
    const caption = `${comp} · frame ${frame ?? 0}`;
    const imgUrl = `/bridge/frame/${encodeURIComponent(fileName)}`;
    const active = chats.get(p.id)?.activeReply;
    if (active) {
      (active.images ??= []).push({ url: imgUrl, caption });
      send(p.id, { type: "ev", kind: "image", url: imgUrl, caption });
    }
    const data = Buffer.from(await Bun.file(out).arrayBuffer()).toString("base64");
    return [
      { type: "image", data, mimeType: "image/jpeg" },
      { type: "text", text: `${comp} · frame ${frame ?? 0} · scale ${scale}` },
    ];
  };

  const HUB_TOOLS: Tool[] = [
    {
      name: "render_frame",
      description:
        "Render one frame of a composition to an image so you can SEE it (uses `remotion still`, takes a few seconds). Defaults to the composition and frame currently open in Studio. Use it before and after visual edits.",
      inputSchema: {
        type: "object",
        properties: {
          composition: { type: "string", description: "Composition id. Defaults to the one open in Studio." },
          frame: { type: "integer", description: "Frame number. Defaults to the Studio playhead." },
          scale: { type: "number", description: "0.1–1, default 0.5." },
        },
        additionalProperties: false,
      },
    },
    {
      name: "studio_status",
      description: "Whether this project's Studio is open in a browser and connected to the bridge.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
    },
  ];

  // ───────────── MCP (streamable HTTP, JSON responses) ─────────────

  const mcp = async (req: Request, projectId: string) => {
    const origin = req.headers.get("origin");
    if (origin && !isLocalOrigin(origin)) return new Response("Forbidden", { status: 403 });
    if (req.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { allow: "POST" } });
    const p = deps.discover().find((x) => x.id === projectId && !x.missing);
    if (!p) return Response.json({ error: "Unknown project" }, { status: 404 });

    const body = await req.json().catch(() => null);
    if (!body) return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, { status: 400 });
    const handle = async (m: { id?: number | string; method: string; params?: any }) => {
      const ok = (result: unknown) => ({ jsonrpc: "2.0", id: m.id, result });
      const peer = peers.get(p.id);
      switch (m.method) {
        case "initialize":
          return ok({
            protocolVersion: m.params?.protocolVersion ?? "2025-06-18",
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: "remotion-studio", version: "0.1.0" },
            instructions: `Live bridge to Remotion Studio for "${p.name}" (${p.path}). Tools read and steer the Studio open in the user's browser: timeline sequences, selection, playhead, compositions, guides. render_frame shows you a frame.`,
          });
        case "ping":
          return ok({});
        case "tools/list":
          return ok({
            tools: [...HUB_TOOLS, ...(peer?.tools ?? [])].map((t) => ({
              name: t.name,
              description: t.description ?? "",
              inputSchema: t.inputSchema ?? { type: "object", properties: {} },
            })),
          });
        case "tools/call": {
          const name = m.params?.name as string;
          const args = m.params?.arguments ?? {};
          try {
            if (name === "studio_status") {
              const text = peer
                ? `Connected: Studio for ${p.name} is open (${peer.tools.length} tools).`
                : `Not connected: open ${p.name} in Remotion Studio in a browser (re.motion).`;
              return ok({ content: [{ type: "text", text }] });
            }
            if (name === "render_frame") return ok({ content: await renderFrame(p, peer, args) });
            if (!peer) throw new Error(`Studio for ${p.name} isn't open in a browser. Open it via re.motion, then retry.`);
            const value = await callStudio(peer, name, args);
            return ok({ content: [{ type: "text", text: JSON.stringify(value, null, 1) }] });
          } catch (e) {
            return ok({ content: [{ type: "text", text: (e as Error).message }], isError: true });
          }
        }
        default:
          if (m.id === undefined) return null; // notification
          return { jsonrpc: "2.0", id: m.id, error: { code: -32601, message: `Method not found: ${m.method}` } };
      }
    };
    const msgs = Array.isArray(body) ? body : [body];
    const replies = (await Promise.all(msgs.map(handle))).filter(Boolean);
    if (replies.length === 0) return new Response(null, { status: 202 });
    return Response.json(Array.isArray(body) ? replies : replies[0]);
  };

  // ───────────── chat runner ─────────────

  const summarizeTool = (name: string, input: any): string => {
    const short = (s: string) => s.replace(/^.*\/(src|public|scripts)\//, "$1/");
    if (input?.file_path) return `${name} ${short(String(input.file_path))}`;
    if (name === "Bash" && input?.command) return `$ ${String(input.command).slice(0, 80)}`;
    if (name.startsWith("mcp__remotion-studio__")) {
      const t = name.replace("mcp__remotion-studio__", "");
      const arg = input && Object.keys(input).length ? ` ${JSON.stringify(input).slice(0, 60)}` : "";
      return `studio · ${t}${arg}`;
    }
    if (input?.pattern) return `${name} ${String(input.pattern).slice(0, 60)}`;
    return name;
  };

  const system = (p: ProjectLite) =>
    [
      `You are chatting with the user through a small panel inside Remotion Studio for the project "${p.name}" at ${p.path}.`,
      "The user sees the Studio live: every file edit hot-reloads in front of them, so make changes directly instead of proposing them.",
      "Each message includes a <studio_context> block with the open composition, playhead frame and current selection (with source location). \"This\", \"here\" and \"the selected thing\" refer to it.",
      "Use the remotion-studio MCP tools to read the timeline (get_sequences), outlines/geometry (get_outlines), seek (seek_to_frame) or select things. Call render_frame to look at a frame before and after a visual change, and seek_to_frame to show the user the result.",
      "Write Studio-editable markup (Remotion's interactivity rules) so the user can keep editing on the canvas: each visible element a named <Interactive.Div>/<Img name>, literal inline styles, animations as inline interpolate(frame, [literal frames], [literal values], { easing: Easing.bezier(...) }) on opacity/scale/translate/rotate, orientation-specific values on plain wrapper divs, never .map() for clips a user may edit, and don't register a scene component itself as a <Composition> (it would collapse its layers).",
      "Keep replies short and plain: the panel is narrow. Say what you changed and where, in a sentence or two.",
    ].join("\n");

  const runChat = async (projectId: string, text: string, context: unknown) => {
    const p = deps.discover().find((x) => x.id === projectId && !x.missing);
    const bin = deps.claudeBin();
    const chat = chatFor(projectId);
    if (!p || !bin) {
      send(projectId, { type: "ev", kind: "error", text: !bin ? "claude CLI not found" : "Unknown project" });
      return;
    }
    if (chat.proc) {
      send(projectId, { type: "ev", kind: "error", text: "Still working on the last message. Stop it first." });
      return;
    }
    const mcpConfig = join(deps.dataDir, `mcp-${p.id}.json`);
    writeFileSync(
      mcpConfig,
      JSON.stringify({ mcpServers: { "remotion-studio": { type: "http", url: `http://127.0.0.1:${deps.hubPort}/mcp/${p.id}` } } }),
    );
    const prompt = `<studio_context>\n${JSON.stringify(context ?? {}, null, 1)}\n</studio_context>\n\n${text}`;
    const args = [
      bin,
      "-p",
      prompt,
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
      "--permission-mode",
      "bypassPermissions",
      "--mcp-config",
      mcpConfig,
      "--strict-mcp-config",
      "--append-system-prompt",
      system(p),
      ...(chat.sessionId ? ["--resume", chat.sessionId] : []),
    ];
    const startedAt = Date.now();
    chat.history.push({ role: "user", text });
    const reply: ChatMsg = { role: "assistant", text: "", tools: [] };
    chat.history.push(reply);
    send(projectId, { type: "ev", kind: "start" });
    persist();

    await deps.snapshots.around(p.id, p.path, "chat", text.slice(0, 120), async () => {
      const out = await streamChat(p, projectId, chat, reply, args);
      // Same checkpoint as the chat, so one undo reverts both.
      await deps.afterChat?.(p).catch((e) => console.error(`afterChat ${p.id}:`, (e as Error).message));
      return out;
    });
    // Link the reply to the change it made, so the panel can offer "Undo this".
    const cps = deps.snapshots.list(p.id);
    const last = cps.list.at(-1);
    if (last && last.kind === "chat" && last.at >= startedAt) {
      reply.checkpoint = last.id;
      reply.files = last.files.length;
      send(projectId, { type: "ev", kind: "checkpoint", checkpoint: last.id, files: last.files.length });
    }
    persist();
    sendCheckpoints(p.id);
  };

  const streamChat = async (p: ProjectLite, projectId: string, chat: Chat, reply: ChatMsg, args: string[]) => {
    const proc = Bun.spawn(args, { cwd: p.path, env: deps.env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    chat.proc = proc;
    chat.activeReply = reply;
    let gotResult = false;
    let buf = "";
    const decoder = new TextDecoder();
    const handleLine = (line: string) => {
      let e: any;
      try {
        e = JSON.parse(line);
      } catch {
        return;
      }
      if (e.type === "system" && e.subtype === "init" && e.session_id) {
        chat.sessionId = e.session_id;
        persist();
      } else if (e.type === "stream_event" && e.event?.type === "content_block_delta" && e.event.delta?.type === "text_delta") {
        reply.text += e.event.delta.text;
        send(projectId, { type: "ev", kind: "text", text: e.event.delta.text });
      } else if (e.type === "stream_event" && e.event?.type === "message_start" && reply.text && !reply.text.endsWith("\n\n")) {
        reply.text += "\n\n";
        send(projectId, { type: "ev", kind: "text", text: "\n\n" });
      } else if (e.type === "assistant") {
        for (const block of e.message?.content ?? []) {
          if (block.type === "tool_use") {
            const s = summarizeTool(block.name, block.input);
            reply.tools!.push(s);
            send(projectId, { type: "ev", kind: "tool", text: s });
          }
        }
      } else if (e.type === "result") {
        gotResult = true;
        if (e.session_id) chat.sessionId = e.session_id;
        persist();
        if (e.is_error) reply.error = String(e.result ?? e.subtype);
        send(projectId, {
          type: "ev",
          kind: "done",
          error: e.is_error ? String(e.result ?? e.subtype) : undefined,
          cost: e.total_cost_usd,
          seconds: Math.round((e.duration_ms ?? 0) / 1000),
        });
      }
    };
    const reader = proc.stdout.getReader();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        handleLine(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
      }
    }
    if (buf.trim()) handleLine(buf);
    const code = await proc.exited;
    chat.proc = undefined;
    chat.activeReply = undefined;
    persist();
    if (!gotResult) {
      const err = (await new Response(proc.stderr).text()).trim().slice(-600) || `claude exited with code ${code}`;
      reply.error = err;
      send(projectId, { type: "ev", kind: "done", error: err });
    }
  };

  // ───────────── editor ops (Insert / Animate / Clip tabs) ─────────────

  const probeFrames = async (root: string, rel: string, fps: number) => {
    const kind = mediaKind(rel);
    if (kind === "image") return 90;
    const proc = Bun.spawn(
      ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", join(root, "public", rel)],
      { env: deps.env, stdout: "pipe", stderr: "pipe" },
    );
    const out = (await new Response(proc.stdout).text()).trim();
    await proc.exited;
    const sec = Number(out);
    return Number.isFinite(sec) && sec > 0 ? Math.max(1, Math.floor(sec * fps)) : 150;
  };

  const listAssets = (root: string) => {
    const pub = join(root, "public");
    const out: { path: string; kind: string; size: number }[] = [];
    const walk = (dir: string, rel: string, depth: number) => {
      if (depth > 3 || !existsSync(dir)) return;
      for (const f of readdirSync(dir, { withFileTypes: true })) {
        if (f.name.startsWith(".")) continue;
        const r = rel ? `${rel}/${f.name}` : f.name;
        if (f.isDirectory()) {
          if (!["score", "sfx", "fonts"].includes(f.name)) walk(join(dir, f.name), r, depth + 1);
        } else {
          const kind = mediaKind(f.name);
          if (kind) out.push({ path: r, kind, size: statSync(join(dir, f.name)).size });
        }
      }
    };
    walk(pub, "", 0);
    // Uploads (public/media) first, then everything else.
    return out.sort((a, b) => Number(!a.path.startsWith("media/")) - Number(!b.path.startsWith("media/")) || a.path.localeCompare(b.path));
  };

  const waitForFile = async (abs: string, timeoutMs: number) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      if (existsSync(abs) && statSync(abs).size > 2) return true;
      await Bun.sleep(1000);
    }
    return false;
  };

  /** A timeline clip's source location from its stacks (its own, then its parents'), via the Studio's source map. */
  const locate = async (p: ProjectLite, a: any) => {
    if (a.file || !Array.isArray(a.stacks)) return a;
    if (!p.port) throw new Error("This project's Studio isn't running.");
    for (const s of a.stacks) {
      const loc = typeof s === "string" && (await resolveStack(s, p.port));
      if (loc) return { ...a, ...loc };
    }
    throw new Error("Couldn't find this clip in the source.");
  };

  const runOp = async (p: ProjectLite, op: string, a: any): Promise<unknown> => {
    const root = p.path;
    switch (op) {
      case "inspect":
        return inspect(root, a);
      case "assets":
        return listAssets(root);
      case "insert": {
        if (!supportsInteractive(root)) throw new Error("Canvas editing needs Remotion 4.0.475 or newer. Run `npx remotion upgrade` in this project.");
        if (a.kind === "media" && a.durationInFrames === undefined) a.durationInFrames = await probeFrames(root, a.value, a.comp.fps);
        // Packages the new clip needs, at the project's Remotion version. A fresh
        // install means Studio must restart before its bundle can load them.
        const needs =
          a.kind === "captions" ? ["@remotion/captions"] : a.kind === "media" && mediaKind(a.value) !== "image" ? ["@remotion/media"] : [];
        const installed = await ensureDeps(root, needs, deps.env);
        const wired = await ensureOverlaysRendered(root, a.comp.id);
        const r = await insertClip(root, a);
        return { ...r, restart: installed, wired };
      }
      case "editText":
        return editAnyText(root, a).then(async (r) => {
          const file = (r as { file?: string }).file;
          if (file && typeof a.oldText === "string" && typeof a.newText === "string")
            await renameAfterTextEdit(join(root, file), a.oldText, a.newText).catch(() => 0);
          return r;
        });
      case "compose":
        return deps.music.compose(p, a);
      case "musicBrief":
        return deps.music.brief(p, a);
      case "musicList":
        return { tracks: deps.music.list(root), jobs: deps.music.jobs(p.id), brief: a.composition ? deps.music.lastBrief(p.id, String(a.composition)) : null };
      case "musicTargets":
        return findMusicTargets(root, a.compStack);
      case "musicReplace": {
        const f = deps.music.trackFile(root, String(a.file ?? ""));
        if (!f) throw new Error("That track isn't in the library any more.");
        return replaceMusicSrc(root, String(a.target), `music/${f.split("/").pop()}`);
      }
      case "musicDelete":
        return deps.music.remove(root, String(a.file ?? ""));
      case "musicReveal": {
        const f = deps.music.trackFile(root, String(a.file ?? ""));
        if (!f) throw new Error("That track isn't in the library any more.");
        Bun.spawn(["/usr/bin/open", "-R", f]);
        return { revealed: true };
      }
      case "preset":
        return applyPreset(root, a);
      case "setText":
        return setText(root, a);
      case "setClip":
        return setClip(root, a);
      case "clipAt":
        return locate(p, a).then((x) => clipAt(root, x), (e) => ({ ok: false, reason: e.message }));
      case "splitClip":
        return splitClip(root, await locate(p, a));
      case "retimeClip":
        return retimeClip(root, await locate(p, a));
      case "captionsTarget": {
        const src = clipSource(root, a);
        const out = src.path.replace(/\.[^.]+$/, "") + "-captions.json";
        return { ...src, output: out, exists: existsSync(join(root, "public", out)) };
      }
      case "pickFolder": {
        // Native macOS folder picker, starting where the output currently points.
        const current = String(a.current || "out/video.mp4");
        let start = resolve(root, dirname(current));
        while (!existsSync(start) && start !== dirname(start)) start = dirname(start);
        const script = [
          "tell me to activate",
          `POSIX path of (choose folder with prompt "Save the render in…" default location (POSIX file ${JSON.stringify(start)}))`,
        ];
        const proc = Bun.spawn(["/usr/bin/osascript", ...script.flatMap((l) => ["-e", l])], { stdout: "pipe", stderr: "pipe" });
        const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
        if ((await proc.exited) !== 0) {
          if (/-128|cancel/i.test(err)) return { canceled: true };
          throw new Error(`Folder picker failed: ${err.trim()}`);
        }
        const dir = out.trim().replace(/\/$/, "");
        // Studio rejects these in output names; say so instead of failing at render time.
        if (/[?*+%:]/.test(dir) || dir.split("/").some((seg) => seg.startsWith("."))) {
          throw new Error("Studio can't save into that folder (its path has a hidden folder or one of ? * + % :). Pick another.");
        }
        const rel = relative(root, dir);
        const inside = rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
        return { dir: inside ? rel : dir };
      }
      case "proof":
        return deps.proof.check(p.id, root);
      case "proofFix":
        return deps.proof.fix(root, a, p.id);
      case "proofIgnore":
        return deps.proof.ignore(p.id, String(a.id)), { ok: true };
      case "proofAddWords":
        for (const w of (a.words as string[]) ?? []) deps.proof.addWord(w);
        return { ok: true };
      case "setThumbFrame": {
        if (!deps.setThumbFrame) throw new Error("Thumbnail update isn't configured.");
        return deps.setThumbFrame(p.id, String(a.composition ?? ""), Math.max(0, Math.round(Number(a.frame) || 0)));
      }
      case "openInEditor": {
        const file = join(root, String(a.file));
        if (!file.startsWith(join(root, "src"))) throw new Error("Only files in src/.");
        const cursor = ["/usr/local/bin/cursor", "/opt/homebrew/bin/cursor"].find(existsSync);
        const args = cursor ? [cursor, "-g", `${file}:${Number(a.line) || 1}:${Number(a.col) || 1}`] : ["/usr/bin/open", file];
        await Bun.spawn(args, { env: deps.env, stdout: "ignore", stderr: "ignore" }).exited;
        return { ok: true };
      }
      case "waitFile":
        return { ok: await waitForFile(join(root, "public", String(a.path)), Number(a.timeoutMs ?? 240_000)) };
      default:
        throw new Error(`Unknown op ${op}`);
    }
  };

  // ───────────── uploads (drop a file onto Studio) ─────────────

  const upload = async (req: Request, p: ProjectLite, rawName: string) => {
    const ext = extname(rawName).toLowerCase();
    if (!mediaKind(rawName)) return Response.json({ error: `Unsupported file type ${ext}` }, { status: 400 });
    const base = basename(rawName, extname(rawName)).replace(/[^\w.-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "clip";
    const dir = join(p.path, "public", "media");
    mkdirSync(dir, { recursive: true });
    let name = `${base}${ext}`;
    for (let i = 2; existsSync(join(dir, name)); i++) name = `${base}-${i}${ext}`;
    await Bun.write(join(dir, name), req);
    return Response.json({ path: `media/${name}`, kind: mediaKind(name) });
  };

  // ───────────── watchers (scene timing → music) ─────────────

  const watchers = new Map<string, FSWatcher>();
  const running = new Set<string>();
  const timers = new Map<string, Timer>();
  const runRule = (p: ProjectLite, rule: WatchRule) => {
    const key = `${p.id}:${rule.run}`;
    clearTimeout(timers.get(key));
    timers.set(
      key,
      setTimeout(async () => {
        if (running.has(key)) return runRule(p, rule);
        running.add(key);
        try {
          const proc = Bun.spawn(["/bin/sh", "-c", rule.run], { cwd: p.path, env: deps.env, stdout: "pipe", stderr: "pipe" });
          const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
          const code = await proc.exited;
          const text = (out + err).trim().split("\n").slice(-3).join(" · ");
          send(p.id, { type: "notice", text: code === 0 ? text : `${rule.run} failed: ${text}`, error: code !== 0 });
        } finally {
          running.delete(key);
        }
      }, 700),
    );
  };
  const refreshWatchers = () => {
    for (const p of deps.discover()) {
      if (p.missing || !p.watch) continue;
      for (const rule of p.watch) {
        for (const rel of rule.files) {
          const abs = join(p.path, rel);
          const key = `${p.id}:${abs}`;
          if (watchers.has(key) || !existsSync(abs)) continue;
          try {
            watchers.set(key, watch(abs, () => runRule(p, rule)));
          } catch {
            /* file vanished; next refresh retries */
          }
        }
      }
    }
  };
  refreshWatchers();
  setInterval(refreshWatchers, 30_000);

  // ───────────── routes + websocket ─────────────

  /** The project of the Studio page making this request (by its port, or on re.motion by its page). */
  const projectForRequest = (req: Request) => {
    const origin = req.headers.get("origin");
    if (!origin || !isLocalOrigin(origin)) return undefined;
    const o = new URL(origin);
    if (deps.publicHosts().includes(o.hostname.toLowerCase())) {
      let page = new URL(req.url).searchParams.get("page");
      if (!page) {
        try {
          page = new URL(req.headers.get("referer") ?? "").pathname;
        } catch {
          page = "/";
        }
      }
      return deps.pageProject(req, page);
    }
    const port = Number(o.port);
    return deps.discover().find((p) => !p.missing && p.port === port);
  };

  /** Returns a Response, `undefined` for an accepted WS upgrade, or null if not ours. */
  const route = async (req: Request, server: Server, parts: string[]): Promise<Response | undefined | null> => {
    if (parts[0] === "mcp" && parts[1]) return mcp(req, parts[1]);
    if (parts[0] !== "bridge") return null;
    if (parts[1] === "client.js") {
      return new Response(Bun.file(CLIENT_JS), {
        headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" },
      });
    }
    // Rendered chat frames shown inline in the panel: /bridge/frame/<file>
    if (parts[1] === "frame" && parts[2] && req.method === "GET") {
      const f = basename(parts[2]);
      if (!/^[\w.-]+\.jpe?g$/i.test(f)) return new Response("Not found", { status: 404 });
      const abs = join(deps.dataDir, "frames", f);
      if (!existsSync(abs)) return new Response("Not found", { status: 404 });
      return new Response(Bun.file(abs), {
        headers: { "content-type": "image/jpeg", "cache-control": "public, max-age=86400", "access-control-allow-origin": "*" },
      });
    }
    // A library track, to play or download: /bridge/music/<projectId>/<file>[?download=1]
    if (parts[1] === "music" && parts[2] && parts[3] && req.method === "GET") {
      const p = deps.discover().find((x) => x.id === parts[2]);
      const f = p && deps.music.trackFile(p.path, parts[3]);
      if (!f) return new Response("Not found", { status: 404 });
      const dl = new URL(req.url).searchParams.has("download");
      return new Response(Bun.file(f), {
        headers: {
          "content-type": f.endsWith(".mp3") ? "audio/mpeg" : "audio/wav",
          "access-control-allow-origin": "*",
          ...(dl ? { "content-disposition": `attachment; filename="${basename(f)}"` } : {}),
        },
      });
    }
    if (parts[1] === "upload") {
      // Cross-origin from the Studio page: allow only a known project's own origin.
      const origin = req.headers.get("origin");
      const p = projectForRequest(req);
      if (!p) return new Response("Unknown Studio origin", { status: 403 });
      const cors = {
        "access-control-allow-origin": origin!,
        "access-control-allow-methods": "POST",
        "access-control-allow-headers": "content-type",
        vary: "origin",
      };
      if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
      if (req.method !== "POST") return new Response("Method not allowed", { status: 405, headers: cors });
      const res = await upload(req, p, new URL(req.url).searchParams.get("name") ?? "clip");
      for (const [k, v] of Object.entries(cors)) res.headers.set(k, v);
      return res;
    }
    if (parts[1] === "ws") {
      const p = projectForRequest(req);
      if (!p) return new Response("Unknown Studio origin", { status: 403 });
      return server.upgrade(req, { data: { projectId: p.id } satisfies WsData }) ? undefined : new Response("Upgrade failed", { status: 400 });
    }
    return new Response("Not found", { status: 404 });
  };

  const websocket = {
    open(ws: ServerWebSocket<WsData>) {
      const p = deps.discover().find((x) => x.id === ws.data.projectId)!;
      if (!tabs.has(p.id)) tabs.set(p.id, new Set());
      tabs.get(p.id)!.add({ ws, project: p, tools: [], pending: new Map(), active: Date.now() });
      const chat = chatFor(p.id);
      ws.send(JSON.stringify({ type: "hello", project: { id: p.id, name: p.name }, history: chat.history, busy: !!chat.proc, hasSession: !!chat.sessionId }));
      ws.send(JSON.stringify(checkpointsMsg(p.id)));
      ws.send(JSON.stringify({ type: "settings", settings: deps.settings.get() }));
    },
    message(ws: ServerWebSocket<WsData>, raw: string | Buffer) {
      const peer = [...(tabs.get(ws.data.projectId) ?? [])].find((p) => p.ws === ws);
      if (!peer) return;
      let m: any;
      try {
        m = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (m.type === "focus") {
        peer.active = Date.now();
      } else if (m.type === "settings" && m.patch && typeof m.patch === "object") {
        deps.settings.set(m.patch); // broadcast by the onChange hook below
      } else if (m.type === "tools" && Array.isArray(m.tools)) {
        peer.tools = m.tools;
      } else if (m.type === "result") {
        const pend = peer.pending.get(m.id);
        if (!pend) return;
        clearTimeout(pend.timer);
        peer.pending.delete(m.id);
        if (m.ok) pend.resolve(m.value);
        else pend.reject(new Error(String(m.error ?? "Studio tool failed")));
      } else if (m.type === "chat" && typeof m.text === "string" && m.text.trim()) {
        peer.active = Date.now();
        runChat(ws.data.projectId, m.text.trim(), m.context).catch((e) =>
          send(ws.data.projectId, { type: "ev", kind: "done", error: (e as Error).message }),
        );
      } else if (m.type === "op" && typeof m.op === "string") {
        peer.active = Date.now();
        const MUTATING = new Set(["insert", "editText", "preset", "setText", "setClip", "splitClip", "retimeClip", "proofFix", "musicReplace"]);
        const label =
          m.op === "proofFix"
            ? `Spelling: “${String(m.args?.text ?? "").slice(m.args?.offset ?? 0, (m.args?.offset ?? 0) + (m.args?.length ?? 0))}” → “${m.args?.replacement}”`
            : m.op === "splitClip"
              ? `Split ${m.args?.label ?? "clip"}`
              : m.op === "retimeClip"
                ? `${m.args?.move ? "Move" : "Trim"} ${m.args?.label ?? "clip"}`
                : `${m.op}${m.args?.kind ? ` ${m.args.kind}` : ""}${m.args?.preset ? ` ${m.args.preset}` : ""}`;
        const exec = () => runOp(peer.project, m.op, m.args ?? {});
        (MUTATING.has(m.op) ? deps.snapshots.around(peer.project.id, peer.project.path, "op", label, exec) : exec())
          .finally(() => MUTATING.has(m.op) && sendCheckpoints(peer.project.id))
          .then(
          (value) => ws.send(JSON.stringify({ type: "opResult", id: m.id, ok: true, value })),
          (e) => ws.send(JSON.stringify({ type: "opResult", id: m.id, ok: false, error: (e as Error).message })),
        );
      } else if (m.type === "undo" || m.type === "redo" || m.type === "restore") {
        peer.active = Date.now();
        const { id, path } = peer.project;
        const job =
          m.type === "undo"
            ? deps.snapshots.undo(id, path, typeof m.checkpoint === "number" ? m.checkpoint : undefined)
            : m.type === "redo"
              ? deps.snapshots.redo(id, path)
              : deps.snapshots.restore(id, path, Number(m.checkpoint));
        job.then(
          (cp) => {
            const verb = m.type === "undo" ? "Undid" : m.type === "redo" ? "Redid" : "Restored";
            send(id, { type: "notice", text: `${verb}: ${cp.label} (${cp.files.length} file${cp.files.length === 1 ? "" : "s"})`, ok: true });
            sendCheckpoints(id);
          },
          (e) => ws.send(JSON.stringify({ type: "notice", text: (e as Error).message, error: true })),
        );
      } else if (m.type === "checkpoints") {
        ws.send(JSON.stringify(checkpointsMsg(ws.data.projectId)));
      } else if (m.type === "stop") {
        chatFor(ws.data.projectId).proc?.kill();
      } else if (m.type === "reset") {
        const chat = chatFor(ws.data.projectId);
        chat.proc?.kill();
        chat.sessionId = undefined;
        chat.history = [];
        delete saved[ws.data.projectId];
        delete savedHistory[ws.data.projectId];
        persist();
        send(ws.data.projectId, { type: "hello", project: { id: peer.project.id, name: peer.project.name }, history: [], busy: false, hasSession: false });
      }
    },
    close(ws: ServerWebSocket<WsData>) {
      const set = tabs.get(ws.data.projectId);
      const peer = [...(set ?? [])].find((p) => p.ws === ws);
      if (!peer) return;
      for (const pend of peer.pending.values()) {
        clearTimeout(pend.timer);
        pend.reject(new Error("Studio tab closed"));
      }
      set!.delete(peer);
      if (set!.size === 0) lastTabGone.set(ws.data.projectId, Date.now());
    },
  };

  /** What the idle auto-stop needs to know about a project's Studio tabs. */
  const activity = (id: string) => {
    const set = tabs.get(id) ?? new Set<Peer>();
    let lastActive = 0;
    for (const p of set) lastActive = Math.max(lastActive, p.active);
    return { tabs: set.size, lastActive, lastTabGone: lastTabGone.get(id) ?? 0, chatBusy: !!chats.get(id)?.proc };
  };

  return { route, websocket, activity, send };
};
