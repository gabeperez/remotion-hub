/**
 * Render queue for the launcher: render any composition without opening Studio.
 *
 * Jobs run one at a time (a Remotion render already uses every core), stream
 * progress from the CLI's "Rendered n/N" / "Encoded n/N" lines, and end with a
 * macOS notification. Kinds:
 *   video   `remotion render <comp>` with the project's own config and output name
 *   share   the video, then a small fast-start H.264 copy (<name>-share.mp4)
 *   poster  `remotion still` of one frame to out/<comp>-poster.png
 */
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { extname, isAbsolute, join } from "node:path";

export type RenderKind = "video" | "share" | "poster";
export type RenderJob = {
  id: number;
  projectId: string;
  projectName: string;
  projectPath: string;
  composition: string;
  kind: RenderKind;
  frame?: number;
  status: "queued" | "running" | "done" | "error" | "canceled";
  stage: string;
  progress: number;
  outputs: string[];
  error?: string;
  queuedAt: number;
  startedAt?: number;
  finishedAt?: number;
};

type Deps = {
  dataDir: string;
  env: Record<string, string | undefined>;
  remotionBin: (projectPath: string) => string;
};

// ANSI colors and any other control characters (progress bars use a few).
const strip = (s: string) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");

export const createRenders = (deps: Deps) => {
  const path = join(deps.dataDir, "renders.json");
  const jobs: RenderJob[] = (() => {
    try {
      // Anything unfinished when the hub stopped didn't finish.
      return (JSON.parse(readFileSync(path, "utf8")) as RenderJob[]).map((j) =>
        j.status === "queued" || j.status === "running" ? { ...j, status: "error", error: "Hub restarted during the render" } : j,
      );
    } catch {
      return [];
    }
  })();
  const save = () => writeFileSync(path, JSON.stringify(jobs.slice(-40), null, 1));
  let current: { job: RenderJob; proc: ReturnType<typeof Bun.spawn> } | null = null;

  const notify = (title: string, text: string) =>
    Bun.spawn(["/usr/bin/osascript", "-e", `display notification ${JSON.stringify(text)} with title ${JSON.stringify(title)}`], {
      stdout: "ignore",
      stderr: "ignore",
    });

  /** Run a command, feeding each output line (split on \r and \n) to onLine. */
  const exec = async (job: RenderJob, cmd: string[], onLine: (l: string) => void) => {
    const proc = Bun.spawn(cmd, { cwd: job.projectPath, env: deps.env, stdout: "pipe", stderr: "pipe" });
    current = { job, proc };
    const tail: string[] = [];
    const pump = async (stream: ReadableStream<Uint8Array>) => {
      const dec = new TextDecoder();
      let buf = "";
      for await (const chunk of stream) {
        buf += dec.decode(chunk, { stream: true });
        const parts = buf.split(/[\r\n]+/);
        buf = parts.pop() ?? "";
        for (const raw of parts) {
          const l = strip(raw).trim();
          if (!l) continue;
          tail.push(l);
          if (tail.length > 12) tail.shift();
          onLine(l);
        }
      }
      if (buf.trim()) onLine(strip(buf).trim());
    };
    await Promise.all([pump(proc.stdout), pump(proc.stderr)]);
    const code = await proc.exited;
    current = null;
    if (job.status === "canceled") throw new Error("Canceled");
    if (code !== 0) throw new Error(tail.slice(-6).join("\n") || `exited with ${code}`);
  };

  const abs = (job: RenderJob, p: string) => (isAbsolute(p) ? p : join(job.projectPath, p));

  const renderVideo = async (job: RenderJob) => {
    let output = "";
    job.stage = "Bundling";
    await exec(job, [deps.remotionBin(job.projectPath), "render", job.composition], (l) => {
      const r = l.match(/Rendered\s+(\d+)\/(\d+)/);
      const e = l.match(/Encoded\s+(\d+)\/(\d+)/);
      if (r) (job.stage = "Rendering"), (job.progress = 0.05 + 0.85 * (+r[1] / +r[2]));
      else if (e) (job.stage = "Encoding"), (job.progress = Math.max(job.progress, 0.9 + 0.1 * (+e[1] / +e[2])));
      else if (/Bundl/i.test(l)) job.stage = "Bundling";
      else if (/Getting compositions|Composition/i.test(l) && job.progress < 0.05) job.stage = "Preparing";
      const out = l.match(/^\+\s+(\S.*?\.\w{2,4})\s+[\d.]+\s*[KMG]?B\b/) ?? l.match(/^Output\s+(\S.*\.\w{2,4})$/);
      if (out) output = out[1];
    });
    if (!output || !existsSync(abs(job, output))) throw new Error("Render finished but its output file wasn't found.");
    job.outputs.push(abs(job, output));
    return abs(job, output);
  };

  const makeShare = async (job: RenderJob, src: string) => {
    if (![".mp4", ".mov", ".webm", ".mkv"].includes(extname(src).toLowerCase())) return;
    job.stage = "Share copy";
    const dst = src.replace(/\.[^.]+$/, "-share.mp4");
    let durationS = 0;
    await exec(
      job,
      ["ffmpeg", "-y", "-i", src, "-c:v", "libx264", "-crf", "26", "-preset", "slow", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", dst],
      (l) => {
        const d = l.match(/Duration:\s*(\d+):(\d+):([\d.]+)/);
        if (d) durationS = +d[1] * 3600 + +d[2] * 60 + +d[3];
        const t = l.match(/time=(\d+):(\d+):([\d.]+)/);
        if (t && durationS) job.progress = 0.9 + 0.1 * Math.min(1, (+t[1] * 3600 + +t[2] * 60 + +t[3]) / durationS);
      },
    );
    job.outputs.push(dst);
  };

  const renderPoster = async (job: RenderJob) => {
    job.stage = "Rendering still";
    const out = join("out", `${job.composition}-poster.png`);
    await exec(job, [deps.remotionBin(job.projectPath), "still", job.composition, out, `--frame=${job.frame ?? 0}`], () => {
      job.progress = Math.min(0.95, job.progress + 0.05);
    });
    job.outputs.push(abs(job, out));
  };

  let pumping = false;
  const pump = async () => {
    if (pumping) return;
    pumping = true;
    try {
      for (let job = jobs.find((j) => j.status === "queued"); job; job = jobs.find((j) => j.status === "queued")) {
        job.status = "running";
        job.startedAt = Date.now();
        job.progress = 0;
        save();
        try {
          if (job.kind === "poster") await renderPoster(job);
          else {
            const video = await renderVideo(job);
            if (job.kind === "share") await makeShare(job, video);
          }
          job.status = "done";
          job.progress = 1;
          job.stage = "Done";
          const size = job.outputs.map((o) => `${(statSync(o).size / 1e6).toFixed(1)} MB`).join(" + ");
          notify("re.motion · render done", `${job.projectName} · ${job.composition} (${size})`);
        } catch (e) {
          if (job.status !== "canceled") {
            job.status = "error";
            job.error = (e as Error).message.slice(-1200);
            notify("re.motion · render failed", `${job.projectName} · ${job.composition}`);
          }
        } finally {
          job.finishedAt = Date.now();
          save();
        }
      }
    } finally {
      pumping = false;
    }
  };

  /** Kill a subprocess and all of its descendants (e.g. chrome-headless-shell). */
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
        const p = stack.pop()!;
        targets.push(p);
        for (const c of kids.get(p) ?? []) stack.push(c);
      }
      for (const pid of targets.reverse()) {
        try {
          process.kill(pid, "SIGTERM");
        } catch {}
      }
      setTimeout(() => {
        for (const pid of targets) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {}
        }
      }, 2500);
    } catch {
      try {
        process.kill(rootPid, "SIGTERM");
      } catch {}
    }
  };

  let nextId = (jobs.at(-1)?.id ?? 0) + 1;
  return {
    list: () => jobs.slice(-30).reverse(),
    enqueue: (p: { id: string; name: string; path: string }, composition: string, kind: RenderKind, frame?: number) => {
      const job: RenderJob = {
        id: nextId++,
        projectId: p.id,
        projectName: p.name,
        projectPath: p.path,
        composition,
        kind,
        frame,
        status: "queued",
        stage: "Queued",
        progress: 0,
        outputs: [],
        queuedAt: Date.now(),
      };
      jobs.push(job);
      save();
      pump();
      return job;
    },
    cancel: (id: number) => {
      const job = jobs.find((j) => j.id === id);
      if (!job || (job.status !== "queued" && job.status !== "running")) return false;
      job.status = "canceled";
      job.stage = "Canceled";
      if (current?.job === job) killTree(current.proc.pid);
      save();
      return true;
    },
    get: (id: number) => jobs.find((j) => j.id === id),
    /** True while a render for this project is queued or running (keeps its Studio alive). */
    busy: (projectId: string) => jobs.some((j) => j.projectId === projectId && (j.status === "queued" || j.status === "running")),
    anyRunning: () => !!current || jobs.some((j) => j.status === "running"),
    clearFinished: () => {
      const keep = jobs.filter((j) => j.status === "queued" || j.status === "running");
      jobs.length = 0;
      jobs.push(...keep);
      save();
    },
  };
};

export type Renders = ReturnType<typeof createRenders>;
