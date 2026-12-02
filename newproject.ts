/**
 * New Project, the re.motion way: no download, no reinstall.
 *
 * templates/project is a ready Remotion project (the same 37 packages at the
 * same versions as every other project, plus its bun.lock), already wired for
 * re.motion: font cache first, Studio panel, a starter scene of editable
 * Interactive layers. Creating a project:
 *   1. copies the template into ~/code/<slug> and fills in name/format;
 *   2. `bun install --frozen-lockfile`: every package is APFS-cloned from
 *      Bun's shared cache (copy-on-write: ~10 MB of real disk, no network);
 *   3. links Remotion's headless Chrome to the shared copy;
 *   4. `git init` + first commit.
 * Discovery picks the folder up on the next listing; the launcher opens it.
 */
import { cpSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bridgeProject, shareBrowser } from "./editor/setup";

export const FORMATS: Record<string, { width: number; height: number; label: string }> = {
  "16:9": { width: 1920, height: 1080, label: "Landscape 1920×1080" },
  "9:16": { width: 1080, height: 1920, label: "Vertical 1080×1920" },
  "1:1": { width: 1080, height: 1080, label: "Square 1080×1080" },
  "4:5": { width: 1080, height: 1350, label: "Portrait 1080×1350" },
};

const TEMPLATE = join(import.meta.dir, "templates", "project");

export const slugify = (name: string) =>
  name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);

export const createProject = async (
  a: { name: string; format?: string; seconds?: number; fps?: number },
  opts: { codeRoot: string; env: Record<string, string | undefined>; hubPort: number },
) => {
  const name = String(a.name ?? "").trim().slice(0, 60);
  const base = slugify(name);
  if (!base) throw new Error("Give the project a name.");
  const fmt = FORMATS[a.format ?? "16:9"] ?? FORMATS["16:9"];
  const fps = [24, 25, 30, 50, 60].includes(Number(a.fps)) ? Number(a.fps) : 30;
  const seconds = Math.min(600, Math.max(1, Number(a.seconds) || 30));
  let slug = base;
  for (let n = 2; existsSync(join(opts.codeRoot, slug)); n++) slug = `${base}-${n}`;
  const dir = join(opts.codeRoot, slug);
  const timings: Record<string, number> = {};
  const time = async <T>(label: string, fn: () => T | Promise<T>) => {
    const t = performance.now();
    const r = await fn();
    timings[label] = Math.round(performance.now() - t);
    return r;
  };
  const run = async (cmd: string[]) => {
    const p = Bun.spawn(cmd, { cwd: dir, env: opts.env, stdout: "pipe", stderr: "pipe" });
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    if ((await p.exited) !== 0) throw new Error(`${cmd.slice(0, 2).join(" ")} failed: ${(err || out).trim().slice(-300)}`);
    return out;
  };

  await time("copy template", () => {
    cpSync(TEMPLATE, dir, { recursive: true });
    const fill = (file: string, map: Record<string, string>) => {
      const p = join(dir, file);
      let s = readFileSync(p, "utf8");
      for (const [k, v] of Object.entries(map)) s = s.split(k).join(v);
      writeFileSync(p, s);
    };
    const esc = (s: string) => s.replace(/[\\"]/g, "\\$&");
    fill("package.json", { __SLUG__: slug, __NAME__: esc(name) });
    fill("bun.lock", { __SLUG__: slug });
    fill("src/Root.tsx", {
      // Remotion folder names: letters, digits, CJK and "-" only.
      __FOLDER__: name.replace(/\s+/g, "-").replace(/[^A-Za-z0-9\-\u3040-\u30ff\u4e00-\u9fff]/g, "").replace(/-+/g, "-").replace(/^-|-$/g, "") || "Project",
      __NAME__: esc(name),
      __FRAMES__: String(Math.round(seconds * fps)),
      __FPS__: String(fps),
      __WIDTH__: String(fmt.width),
      __HEIGHT__: String(fmt.height),
    });
  });
  // No network: the lockfile pins every version and each package comes out of Bun's cache.
  const installOut = await time("install (clone from cache)", () => run(["bun", "install", "--frozen-lockfile"]));
  await time("share Chrome", () => shareBrowser(dir));
  await time("wire re.motion", () => bridgeProject(dir, slug, opts.hubPort));
  await time("git init", async () => {
    await run(["git", "init", "-q"]);
    await run(["git", "add", "-A"]);
    await run(["git", "commit", "-q", "-m", `New project: ${name} (${fmt.label}, ${seconds}s @ ${fps}fps), made in re.motion`]);
  });
  return {
    id: slug,
    path: dir,
    name,
    format: fmt.label,
    timings,
    totalMs: Object.values(timings).reduce((x, y) => x + y, 0),
    packages: Number(installOut.match(/(\d+) packages installed/)?.[1] ?? 0),
  };
};
