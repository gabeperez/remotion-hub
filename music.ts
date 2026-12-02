/**
 * Compose Track: a soundtrack for any composition, cut to its scenes, saved as
 * its own music file in the project's library (public/music/).
 *
 * The panel sends the composition's timeline (Studio's get_sequences), a vibe
 * prompt and options. The hub:
 *   1. finds the scenes: the group of sibling sequences that tiles the video
 *      (TransitionSeries / Series children), and the tempo that puts the cuts
 *      on the beat;
 *   2. writes a Lyria RealTime cue sheet from them (build → drop → sections →
 *      peak → outro) and records several takes (scripts/lyria-score.ts);
 *   3. cuts the takes to picture (scripts/lyria-edit.py): best take per scene,
 *      splices on the cuts, energy arc, a half beat of air and an impact on the
 *      drop, a swell into the last scene, fade out;
 *   4. saves public/music/<name>.wav (for Studio) + .mp3 (to share) + .json.
 * Progress goes to every open tab of the project over the bridge socket.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

export type Seq = { sequenceId: string; name: string; type: string; parentSequenceId: string | null; depth: number; startFrame: number; durationInFrames: number };
export type Scene = { id: string; name: string; from: number; to: number };
export const ROLES = ["build", "drop", "main", "breakdown", "peak", "outro"] as const;
export type Role = (typeof ROLES)[number];
/** The music brief: written by the user, or by Claude from the project's context. */
export type MusicPlan = {
  title: string;
  summary: string;
  /** What the model saw in the frames (palette, type, pace). */
  visual: string;
  /** The core Lyria prompt: genre, mood, instruments, production. */
  style: string;
  bpm: number;
  avoid: string[];
  scenes: { id: string; name: string; from: number; to: number; role: Role; energy: number; drums: boolean; bass: boolean; prompt: string; why: string }[];
  source: "auto" | "user";
  model?: string;
  createdAt: string;
};
export type ComposeArgs = {
  composition: string;
  fps: number;
  durationInFrames: number;
  sequences: Seq[];
  prompt: string;
  title?: string;
  bpm?: number;
  takes?: number;
  warp?: boolean;
  /** A reviewed brief (Auto): per-scene roles, energy and directions. */
  plan?: MusicPlan;
};
export type BriefArgs = {
  composition: string;
  fps: number;
  durationInFrames: number;
  width: number;
  height: number;
  sequences: Seq[];
  /** On-screen text per scene id (if known), or samples the panel read while seeking. */
  sceneText?: Record<string, string[]>;
  textSamples?: { frame: number; texts: string[] }[];
  /** Optional nudge from the user ("darker", "no EDM", "lo-fi"). */
  hint?: string;
};
export type Track = { file: string; mp3?: string; title: string; prompt: string; composition: string; bpm: number; seconds: number; createdAt: string; scenes: number; engine: string };
export type MusicJob = {
  id: string;
  projectId: string;
  composition: string;
  title: string;
  status: "running" | "done" | "error";
  step: string;
  progress: number;
  track?: Track;
  error?: string;
  startedAt: number;
};

type Deps = {
  /** Path to the claude CLI (for Auto briefs). */
  claudeBin: () => string | undefined;
  hubDir: string;
  dataDir: string;
  env: Record<string, string | undefined>;
  send: (projectId: string, msg: unknown) => void;
};

/** The sibling sequences that tile the whole video best: those are the scenes. */
export const detectScenes = (seqs: Seq[], total: number): Scene[] => {
  const byParent = new Map<string, Seq[]>();
  for (const s of seqs) {
    if (s.type && s.type !== "sequence") continue; // audio/video clips aren't scenes
    const k = s.parentSequenceId ?? "root";
    byParent.set(k, [...(byParent.get(k) ?? []), s]);
  }
  let best: Seq[] = [];
  let bestScore = 0;
  for (const kids of byParent.values()) {
    const sorted = [...kids].sort((a, b) => a.startFrame - b.startFrame);
    // Distinct, mostly back-to-back segments.
    const segs = sorted.filter((s, i) => i === 0 || s.startFrame >= sorted[i - 1].startFrame + 1);
    if (segs.length < 2) continue;
    const covered = segs.reduce((a, s) => a + Math.min(s.durationInFrames, total), 0) / total;
    const overlaps = segs.some((s, i) => i > 0 && s.startFrame < segs[i - 1].startFrame + segs[i - 1].durationInFrames - 20);
    if (covered < 0.8 || covered > 1.3 || overlaps) continue;
    const score = segs.length * covered;
    if (score > bestScore) {
      best = segs;
      bestScore = score;
    }
  }
  if (!best.length) return [{ id: "all", name: "Whole video", from: 0, to: total }];
  const cuts = best.map((s) => Math.max(0, Math.min(total, s.startFrame)));
  cuts[0] = 0;
  return best.map((s, i) => ({
    id: `s${i + 1}`,
    name: s.name.replace(/^<|>$/g, ""),
    from: cuts[i],
    to: i + 1 < best.length ? cuts[i + 1] : total,
  })).filter((s) => s.to - s.from >= 3);
};

/** The tempo (80–160 BPM) that puts the most cuts on the beat; 120 if none fits. */
export const fitBpm = (scenes: Scene[], fps: number) => {
  const cuts = scenes.slice(1).map((s) => s.from);
  if (cuts.length < 2) return { bpm: 120, fit: 0 };
  let best = { bpm: 120, fit: -1 };
  for (let bpm = 80; bpm <= 160; bpm++) {
    const beat = (fps * 60) / bpm;
    const on = cuts.filter((c) => {
      const r = c % beat;
      return Math.min(r, beat - r) <= 1.01;
    }).length / cuts.length;
    const score = on - Math.abs(bpm - 120) / 2000; // tie-break toward 120
    if (score > best.fit) best = { bpm, fit: score };
  }
  return best.fit >= 0.7 ? { bpm: best.bpm, fit: best.fit } : { bpm: 120, fit: best.fit };
};

/** Energy role per scene: short opener = build, last = outro, ~70% in = peak, first full scene = drop. */
const roles = (scenes: Scene[], fps: number) => {
  const total = scenes[scenes.length - 1].to;
  return scenes.map((s, i) => {
    const mid = (s.from + s.to) / 2 / total;
    if (i === 0 && s.to - s.from <= fps * 3 && scenes.length > 2) return "build";
    if (i === scenes.length - 1 && scenes.length > 2) return "outro";
    if (i === (scenes[0].to - scenes[0].from <= fps * 3 ? 1 : 0)) return "drop";
    if (mid > 0.6 && mid < 0.85) return "peak";
    return "main";
  });
};

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "track";

export const createMusic = (deps: Deps) => {
  const jobs = new Map<string, MusicJob>();
  let geminiKey: string | null = null;

  /** GEMINI_API_KEY lives in ~/.zshrc; the hub runs under launchd without it. Read it once, never logged. */
  const key = async () => {
    if (geminiKey) return geminiKey;
    if (deps.env.GEMINI_API_KEY) return (geminiKey = deps.env.GEMINI_API_KEY);
    const p = Bun.spawn(["/bin/zsh", "-ic", 'print -r -- "@@K@@${GEMINI_API_KEY}@@E@@"'], { stdout: "pipe", stderr: "ignore", stdin: "ignore" });
    const out = await new Response(p.stdout).text();
    await p.exited;
    const m = out.match(/@@K@@(.*?)@@E@@/);
    if (!m?.[1]) throw new Error("GEMINI_API_KEY isn't set in ~/.zshrc, so Lyria can't be reached.");
    return (geminiKey = m[1]);
  };

  const libDir = (root: string) => join(root, "public", "music");

  const list = (root: string): Track[] => {
    const dir = libDir(root);
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((f) => f.endsWith(".json"))
      .map((f) => {
        try {
          return JSON.parse(readFileSync(join(dir, f), "utf8")) as Track;
        } catch {
          return null;
        }
      })
      .filter((t): t is Track => !!t && existsSync(join(dir, basename(t.file))))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  };

  const remove = (root: string, file: string) => {
    const name = basename(file).replace(/\.(wav|mp3|json)$/, "");
    if (!/^[\w.-]+$/.test(name)) throw new Error("Bad track name");
    for (const ext of ["wav", "mp3", "json"]) rmSync(join(libDir(root), `${name}.${ext}`), { force: true });
    return { removed: name };
  };

  const run = async (cmd: string[], env: Record<string, string | undefined>, onLine?: (l: string) => void, cwd = deps.hubDir) => {
    const p = Bun.spawn(cmd, { cwd, env, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
    let tail = "";
    let full = ""; // whole stdout (capped), for commands whose answer is their output
    const pump = async (s: ReadableStream<Uint8Array>, isOut = false) => {
      const dec = new TextDecoder();
      let buf = "";
      for await (const chunk of s as unknown as AsyncIterable<Uint8Array>) {
        buf += dec.decode(chunk, { stream: true });
        const lines = buf.split("\n");
        buf = lines.pop() ?? "";
        for (const l of lines) {
          tail = (tail + "\n" + l).slice(-2000);
          if (isOut && full.length < 4_000_000) full += l + "\n";
          onLine?.(l);
        }
      }
      if (isOut && buf) full += buf;
    };
    await Promise.all([pump(p.stdout, true), pump(p.stderr)]);
    const code = await p.exited;
    if (code !== 0) throw new Error(tail.trim().split("\n").slice(-3).join(" ") || `exit ${code}`);
    return full;
  };

  // ── Auto brief: Claude writes the music direction from the project's context ──
  const briefDir = join(deps.dataDir, "briefs");
  const briefPath = (projectId: string, comp: string) => join(briefDir, `${projectId}--${comp.replace(/[^\w.-]/g, "_")}.json`);
  const lastBrief = (projectId: string, comp: string): MusicPlan | null => {
    try {
      return JSON.parse(readFileSync(briefPath(projectId, comp), "utf8"));
    } catch {
      return null;
    }
  };
  const saveBrief = (projectId: string, comp: string, plan: MusicPlan) => {
    mkdirSync(briefDir, { recursive: true });
    writeFileSync(briefPath(projectId, comp), JSON.stringify(plan, null, 2));
  };

  const BRIEF_SCHEMA = {
    type: "object",
    additionalProperties: false,
    required: ["title", "summary", "visual", "style", "bpm", "avoid", "scenes"],
    properties: {
      title: { type: "string", description: "Short track name, max 60 chars" },
      summary: { type: "string", description: "One sentence: what the video promotes and how the music should make it feel" },
      visual: { type: "string", description: "Max 35 words: what you SAW in the frame images (palette, typography, motion/pace, overall look) that shaped the music" },
      style: { type: "string", description: "The core music prompt, 25-70 words: genre, mood, key instruments, production texture, energy. Instrumental. No artist names." },
      bpm: { type: "integer", description: "Tempo. Keep the detected tempo when the cuts sit on its beat grid." },
      avoid: { type: "array", items: { type: "string" }, description: "Up to 6 things the music must not do (e.g. vocals, cheesy brass, dubstep wobble)" },
      scenes: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["id", "role", "energy", "drums", "bass", "prompt", "why"],
          properties: {
            id: { type: "string", description: "Scene id exactly as given" },
            role: { type: "string", enum: [...ROLES] },
            energy: { type: "number", description: "0 (near silence) to 1 (peak)" },
            drums: { type: "boolean" },
            bass: { type: "boolean" },
            prompt: { type: "string", description: "What the music does in this scene, max 25 words, added to the style prompt" },
            why: { type: "string", description: "Max 15 words: the visual/story reason" },
          },
        },
      },
    },
  };

  /** Structural checks on the model's plan; returns problems (empty = valid). */
  const checkPlan = (raw: any, scenes: Scene[]): string[] => {
    const errs: string[] = [];
    if (!raw || typeof raw !== "object") return ["not an object"];
    if (typeof raw.style !== "string" || raw.style.trim().split(/\s+/).length < 8) errs.push("style must be a descriptive prompt of at least 8 words");
    if (typeof raw.title !== "string" || !raw.title.trim()) errs.push("title is empty");
    if (typeof raw.visual !== "string" || raw.visual.trim().split(/\s+/).length < 5) errs.push("visual must describe what the frame images show");
    if (!Number.isInteger(raw.bpm) || raw.bpm < 60 || raw.bpm > 200) errs.push("bpm must be an integer from 60 to 200");
    if (!Array.isArray(raw.scenes)) return [...errs, "scenes missing"];
    const ids = scenes.map((s) => s.id);
    const got = raw.scenes.map((x: any) => x?.id);
    if (got.length !== ids.length || ids.some((id, i) => got[i] !== id)) errs.push(`scenes must be exactly [${ids.join(", ")}] in that order (got [${got.join(", ")}])`);
    for (const x of raw.scenes) {
      if (!ROLES.includes(x?.role)) errs.push(`scene ${x?.id}: role must be one of ${ROLES.join("/")}`);
      if (typeof x?.energy !== "number" || x.energy < 0 || x.energy > 1) errs.push(`scene ${x?.id}: energy must be 0..1`);
      if (typeof x?.prompt !== "string") errs.push(`scene ${x?.id}: prompt missing`);
    }
    if (/\b(feat\.|in the style of)\b/i.test(raw.style ?? "")) errs.push("no artist references in style");
    return errs;
  };

  const brief = (project: { id: string; path: string; name: string; description?: string }, a: BriefArgs) => {
    const bin = deps.claudeBin();
    if (!bin) throw new Error("Claude Code isn't installed, so Auto can't write a brief. Describe the music instead.");
    const running = [...jobs.values()].find((j) => j.projectId === project.id && j.status === "running");
    if (running) throw new Error("This project is already composing. Wait for it to finish.");
    const id = `b${Date.now().toString(36)}`;
    const job: MusicJob = { id, projectId: project.id, composition: a.composition, title: "Music brief", status: "running", step: "Reading the timeline", progress: 0.05, startedAt: Date.now() };
    jobs.set(id, job);
    const push = (patch: Partial<MusicJob> & { plan?: MusicPlan }) => {
      Object.assign(job, patch);
      deps.send(project.id, { type: "music", job, kind: "brief", plan: patch.plan });
    };
    push({});
    (async () => {
      const work = join(deps.dataDir, "compose", id);
      mkdirSync(work, { recursive: true });
      try {
        const scenes = detectScenes(a.sequences ?? [], a.durationInFrames);
        const { bpm, fit } = fitBpm(scenes, a.fps);
        const sec = (f: number) => Math.round((f / a.fps) * 100) / 100;
        // On-screen text the panel sampled while seeking, assigned to scenes (deduplicated).
        const sceneText: Record<string, string[]> = { ...(a.sceneText ?? {}) };
        for (const smp of a.textSamples ?? []) {
          const sc = scenes.find((x) => smp.frame >= x.from && smp.frame < x.to);
          if (!sc) continue;
          const list = (sceneText[sc.id] ??= []);
          for (const t of smp.texts ?? []) {
            const clean = String(t).replace(/\s+/g, " ").trim();
            if (clean && !list.includes(clean)) list.push(clean);
          }
        }

        // 1. One small frame from the middle of each scene, so the model sees the video.
        push({ step: `Rendering ${scenes.length} scene frames`, progress: 0.15 });
        const mids = scenes.map((s) => Math.round((s.from + s.to) / 2));
        await run(["node", "scripts/scene-frames.mjs", project.path, a.composition, work, mids.join(","), "--width=480"], deps.env).catch((e) => {
          console.error("scene frames:", (e as Error).message); // the brief still works from text alone
        });
        const framesOk = mids.map((m) => existsSync(join(work, `${m}.jpg`)));

        // 2. A compact, factual context pack. The model can read more project files itself (read-only).
        const readme = ["README.md", "readme.md"].map((f) => join(project.path, f)).find(existsSync);
        const pkg = (() => {
          try {
            return JSON.parse(readFileSync(join(project.path, "package.json"), "utf8"));
          } catch {
            return {};
          }
        })();
        const ctx = {
          project: { name: project.name, description: project.description || pkg.description || "", folder: project.path },
          readmeExcerpt: readme ? readFileSync(readme, "utf8").slice(0, 1200) : null,
          composition: { id: a.composition, seconds: sec(a.durationInFrames), fps: a.fps, size: `${a.width}x${a.height}`, orientation: a.height > a.width ? "vertical" : a.height === a.width ? "square" : "landscape" },
          tempo: { detectedBpm: bpm, cutsOnBeatGrid: fit >= 0.7, note: fit >= 0.7 ? `Every scene cut lands on a ${bpm} BPM beat: keep ${bpm} so the music changes on the cuts.` : "Cuts aren't on a regular beat grid; choose a tempo that suits the pacing." },
          scenes: scenes.map((s, i) => ({
            id: s.id,
            name: s.name,
            start: sec(s.from),
            end: sec(s.to),
            seconds: sec(s.to - s.from),
            onScreenText: (sceneText[s.id] ?? []).slice(0, 8).map((t) => t.slice(0, 140)),
            frameImage: framesOk[i] ? join(work, `${mids[i]}.jpg`) : null,
          })),
          userHint: a.hint?.trim() || null,
        };
        writeFileSync(join(work, "context.json"), JSON.stringify(ctx, null, 2));

        const instructions = `You are the music director for a short promo video made in Remotion. Write the brief for an AI music generator (Google Lyria RealTime: instrumental only, steered live by a text style prompt plus per-section changes; drums and bass can be switched off per section).

Read context.json in ${work}. Then LOOK at every scene's frameImage (use the Read tool on each path) to understand the visual style, pacing and what is being promoted. You may read a few project files (e.g. src/Root.tsx, theme/brand files) if it helps, but stay brief: this should take a minute, not ten.

Decide:
- style: ONE strong music prompt (genre, mood, specific instruments, production texture) that fits the brand and visuals. Instrumental. No artist names, no copyrighted song references.
- bpm: keep the detected tempo when the cuts are on its beat grid.
- per scene, in the given order with the given ids: role (build/drop/main/breakdown/peak/outro), energy 0..1, whether drums and bass play, a short direction that serves what happens on screen, and why.
Good structure: a short build before the first real scene, the drop on the first big reveal, lighter breakdowns under dense UI or reading-heavy text, the peak on the most exciting moment (often ~2/3 in), an outro under the end card. A very short opening scene (<3 s) is usually the build.
${ctx.userHint ? `The user asked for: "${ctx.userHint}". Honor it.` : ""}
Return only the structured result.`;

        push({ step: "Claude is watching the scenes and writing the brief", progress: 0.35 });
        const ask = async (extra = "") => {
          const out = await run(
            [bin, "-p", instructions + extra, "--output-format", "json", "--json-schema", JSON.stringify(BRIEF_SCHEMA), "--model", "sonnet",
             "--tools", "Read,Glob,Grep", "--add-dir", work, "--setting-sources", "", "--strict-mcp-config", "--no-session-persistence",
             "--max-budget-usd", "1"],
            { ...deps.env },
            undefined,
            project.path,
          );
          const env = JSON.parse(out.trim().split("\n").filter(Boolean).pop() ?? "{}");
          const plan = env.structured_output ?? (() => {
            try {
              return JSON.parse(String(env.result ?? "").replace(/^\s*\`\`\`(json)?|\`\`\`\s*$/g, ""));
            } catch {
              return null;
            }
          })();
          return { plan, cost: env.total_cost_usd as number | undefined };
        };
        let { plan: raw, cost } = await ask();
        let errs = checkPlan(raw, scenes);
        if (errs.length) {
          push({ step: "Fixing the brief", progress: 0.75 });
          ({ plan: raw, cost } = await ask(`\n\nYour previous answer had these problems; fix them:\n- ${errs.join("\n- ")}`));
          errs = checkPlan(raw, scenes);
        }
        if (errs.length) throw new Error(`Claude's brief didn't check out: ${errs.slice(0, 3).join("; ")}`);
        const clamp = (n: number) => Math.round(Math.min(1, Math.max(0, n)) * 100) / 100;
        const plan: MusicPlan = {
          title: String(raw.title).slice(0, 60),
          summary: String(raw.summary ?? "").slice(0, 240),
          visual: String(raw.visual ?? "").slice(0, 300),
          style: String(raw.style).replace(/\s+/g, " ").slice(0, 600),
          bpm: raw.bpm,
          avoid: (raw.avoid ?? []).slice(0, 6).map((x: unknown) => String(x).slice(0, 60)),
          scenes: scenes.map((s, i) => {
            const x = raw.scenes[i];
            return { id: s.id, name: s.name, from: s.from, to: s.to, role: x.role, energy: clamp(x.energy), drums: !!x.drums, bass: !!x.bass, prompt: String(x.prompt).slice(0, 220), why: String(x.why ?? "").slice(0, 140) };
          }),
          source: "auto",
          model: `Claude Sonnet${cost ? ` · $${cost.toFixed(3)}` : ""}`,
          createdAt: new Date().toISOString(),
        };
        saveBrief(project.id, a.composition, plan);
        push({ status: "done", step: "Brief ready", progress: 1, plan });
      } catch (e) {
        push({ status: "error", step: "Failed", error: (e as Error).message.slice(0, 400) });
      } finally {
        rmSync(work, { recursive: true, force: true });
      }
    })();
    return job;
  };

  const compose = (project: { id: string; path: string }, a: ComposeArgs) => {
    const running = [...jobs.values()].find((j) => j.projectId === project.id && j.status === "running");
    if (running) throw new Error("A track is already being composed for this project.");
    if (!a.prompt?.trim() && !a.plan?.style) throw new Error("Describe the music first (genre, mood, instruments), or let Auto write a brief.");
    const id = `${Date.now().toString(36)}`;
    const title = (a.title?.trim() || a.plan?.title || `${a.composition} · ${(a.prompt || "").trim().split(/[,.]/)[0]}`).slice(0, 80);
    const job: MusicJob = { id, projectId: project.id, composition: a.composition, title, status: "running", step: "Reading the timeline", progress: 0.02, startedAt: Date.now() };
    jobs.set(id, job);
    const push = (patch: Partial<MusicJob>) => {
      Object.assign(job, patch);
      deps.send(project.id, { type: "music", job });
    };
    push({});

    (async () => {
      const work = join(deps.dataDir, "compose", id);
      mkdirSync(work, { recursive: true });
      try {
        const plan = a.plan && Array.isArray(a.plan.scenes) && a.plan.scenes.length ? a.plan : null;
        const scenes: Scene[] = plan ? plan.scenes.map((s) => ({ id: s.id, name: s.name, from: s.from, to: s.to })) : detectScenes(a.sequences ?? [], a.durationInFrames);
        const detected = fitBpm(scenes, a.fps);
        const bpm = a.bpm ?? plan?.bpm ?? detected.bpm;
        const fit = a.bpm || plan ? Math.max(detected.fit, 0.7) : detected.fit;
        const seconds = a.durationInFrames / a.fps;
        if (seconds + 16 > 590) throw new Error("Compose works up to about 9½ minutes (Lyria sessions end at 10).");
        const takes = Math.max(2, Math.min(a.takes ?? 6, Math.floor(420 / (seconds + 14))));
        const role: string[] = plan ? plan.scenes.map((s) => s.role) : roles(scenes, a.fps);
        const vibe = (plan?.style ?? a.prompt).trim().replace(/\s+/g, " ").slice(0, 600);
        const t = (f: number) => f / a.fps;
        const firstDrop = scenes[role.indexOf("drop")] ?? scenes[Math.min(1, scenes.length - 1)] ?? scenes[0];

        // Cue sheet for the live performance.
        const cue = (r: string) =>
          r === "build"
            ? { prompts: [{ text: `${vibe}, filtered build-up intro, rising riser, anticipation`, weight: 1 }], config: { density: 0.3, brightness: 0.5, muteDrums: true, muteBass: true } }
            : r === "drop"
              ? { prompts: [{ text: `${vibe}, full energy drop, driving`, weight: 1 }], config: { density: 0.85, brightness: 0.75, muteDrums: false, muteBass: false } }
              : r === "peak"
                ? { prompts: [{ text: `${vibe}, peak energy, euphoric, biggest moment`, weight: 1 }], config: { density: 1, brightness: 0.9, muteDrums: false, muteBass: false } }
                : r === "outro"
                  ? { prompts: [{ text: `${vibe}, gentle outro, final chord ringing out`, weight: 1 }], config: { density: 0.25, brightness: 0.5, muteDrums: true, muteBass: true } }
                  : { prompts: [{ text: vibe, weight: 1 }], config: { density: 0.7, brightness: 0.7, muteDrums: false, muteBass: false } };
        // A brief's scenes carry their own direction, energy and instrumentation.
        const planCue = (i: number) => {
          const x = plan!.scenes[i];
          const e = x.energy;
          return {
            prompts: [{ text: `${vibe}${x.prompt ? `, ${x.prompt}` : ""}`, weight: 1 }],
            config: { density: Math.round((0.15 + 0.85 * e) * 100) / 100, brightness: Math.round((0.4 + 0.5 * e) * 100) / 100, muteDrums: !x.drums, muteBass: !x.bass },
          };
        };
        const cues = scenes.map((s, i) => ({ at: i === 0 ? -10 : t(s.from), ...(plan ? planCue(i) : cue(role[i])) }));
        writeFileSync(join(work, "cues.json"), JSON.stringify({ bpm, duration: seconds, preroll: 10, configLead: 1.25, promptLead: 4, cues }, null, 2));

        // Record takes.
        push({ step: `Recording ${takes} takes with Lyria (${bpm} BPM, ${scenes.length} scenes)`, progress: 0.05 });
        const env = { ...deps.env, GEMINI_API_KEY: await key() };
        let done = 0;
        await run(["bun", "scripts/lyria-score.ts", join(work, "cues.json"), work, `--takes=${takes}`, `--seed=${Math.floor(Math.random() * 1e6)}`], env, (l) => {
          if (/^take \d+/.test(l) || / ok · |FAILED/.test(l)) {
            done = Math.min(takes, done + (/ ok · |FAILED/.test(l) ? 1 : 0));
            push({ step: `Recording takes with Lyria: ${done}/${takes}`, progress: 0.05 + 0.8 * (done / takes) });
          }
        });
        const recorded = readdirSync(work).filter((f) => /^take-\d+\.wav$/.test(f));
        if (!recorded.length) throw new Error("Lyria didn't return any takes. Try again in a minute.");

        // Cut to picture.
        push({ step: "Cutting the best takes to your scenes", progress: 0.88 });
        const energy: Record<string, [number, number]> = { build: [0.55, 0], drop: [1.1, 1], main: [1.0, 1], breakdown: [0.8, 1], peak: [1.25, 1], outro: [0.5, 0] };
        const gains: Record<string, number | [number, number]> = { build: [0.35, 0.9], peak: 1.12, outro: 0.9 };
        const total = a.durationInFrames;
        const edit = {
          fps: a.fps,
          bpm,
          out: "mix.wav",
          switchCost: 0.35,
          alignBeats: true,
          warp: !!a.warp,
          takes: recorded,
          scenes: scenes.map((s, i) => {
            const x = plan?.scenes[i];
            const target = x ? [0.5 + 0.75 * x.energy, x.drums ? 1 : 0] : (energy[role[i]] ?? energy.main);
            const g = gains[role[i]];
            return { id: s.id, from: s.from, to: s.to, energy: target[0], drums: target[1], ...(g !== undefined ? { gain: g } : {}) };
          }),
          air: firstDrop.from > 0 ? [firstDrop.from] : [],
          fx: [
            ...(firstDrop.from > 0 ? [{ at: firstDrop.from, kind: "riser", len: Math.min(1.4, t(firstDrop.from) + 0.01), gain: 0.32 }, { at: firstDrop.from, kind: "impact", gain: 0.38 }] : []),
            ...(scenes.length > 2 ? [{ at: scenes[scenes.length - 1].from, kind: "swell", len: 1.0, gain: 0.4 }] : []),
          ],
          fade: { from: Math.max(0, total - Math.round(a.fps * 2.5)), to: total },
        };
        writeFileSync(join(work, "edit.json"), JSON.stringify(edit, null, 2));
        await run(["python3", "scripts/lyria-edit.py", join(work, "edit.json")], env);

        // Save to the project's library.
        push({ step: "Saving to your music library", progress: 0.95 });
        const lib = libDir(project.path);
        mkdirSync(lib, { recursive: true });
        const d = new Date();
        const two = (n: number) => String(n).padStart(2, "0");
        const stamp = `${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}`; // local time
        let name = `${slug(title)}-${stamp}`;
        for (let n = 2; existsSync(join(lib, `${name}.wav`)); n++) name = `${slug(title)}-${stamp}-${n}`;
        const wav = join(lib, `${name}.wav`);
        writeFileSync(wav, readFileSync(join(work, "mix.wav")));
        await run(["ffmpeg", "-y", "-loglevel", "error", "-i", wav, "-codec:a", "libmp3lame", "-b:a", "256k", join(lib, `${name}.mp3`)], deps.env).catch(() => "");
        const track: Track = {
          file: `music/${name}.wav`,
          mp3: existsSync(join(lib, `${name}.mp3`)) ? `music/${name}.mp3` : undefined,
          title,
          prompt: vibe,
          composition: a.composition,
          bpm,
          seconds: Math.round(seconds * 10) / 10,
          createdAt: new Date().toISOString(),
          scenes: scenes.length,
          engine: `Lyria RealTime, ${recorded.length} takes cut to picture${plan ? ", Auto brief" : ""}${fit < 0.7 ? " (cuts aren't on a beat grid)" : ""}`,
        };
        writeFileSync(join(lib, `${name}.json`), JSON.stringify({ ...track, sceneList: scenes, cues: cues.length, ...(plan ? { brief: plan } : {}) }, null, 2));
        push({ status: "done", step: "Ready", progress: 1, track });
      } catch (e) {
        push({ status: "error", step: "Failed", error: (e as Error).message.slice(0, 400) });
      } finally {
        rmSync(work, { recursive: true, force: true });
      }
    })();
    return job;
  };

  const trackFile = (root: string, file: string) => {
    const f = basename(file);
    if (!/^[\w.-]+\.(wav|mp3)$/.test(f)) return null;
    const p = join(libDir(root), f);
    return existsSync(p) && statSync(p).isFile() ? p : null;
  };

  return { compose, brief, lastBrief, list, remove, trackFile, jobs: (projectId: string) => [...jobs.values()].filter((j) => j.projectId === projectId) };
};

export type Music = ReturnType<typeof createMusic>;
