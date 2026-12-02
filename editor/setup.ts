/**
 * Make any Remotion project editor-ready, automatically. The hub calls
 * `bridgeProject` whenever it opens a Studio, and the Insert ops call
 * `ensureOverlaysRendered` / `ensureDeps` on first use, so every project
 * gets the Studio panel, chat, Studio tools for Claude and canvas editing
 * without hand setup.
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import ts from "typescript";
import { applyEdits, ensureImportEdit, parse, writeFormatted, type Edit } from "./source";

const TEMPLATE = join(import.meta.dir, "templates/studio-bridge.ts.txt");
const FONT_TEMPLATE = join(import.meta.dir, "templates/font-cache.ts.txt");

/** The project's Remotion entry file (Config.setEntryPoint, else src/index.*). */
export const entryFile = (root: string) => {
  const cfg = ["remotion.config.ts", "remotion.config.js"].map((f) => join(root, f)).find(existsSync);
  const m = cfg && readFileSync(cfg, "utf8").match(/setEntryPoint\(\s*["'`]([^"'`]+)["'`]\s*\)/);
  if (m) return join(root, m[1]);
  return ["src/index.ts", "src/index.tsx", "src/index.js", "src/index.jsx"].map((f) => join(root, f)).find(existsSync) ?? null;
};

const importPath = (fromFile: string, toFile: string) => {
  let p = relative(dirname(fromFile), toFile).replace(/\.(tsx?|jsx?)$/, "");
  if (!p.startsWith(".")) p = `./${p}`;
  return p;
};

/**
 * Install the Studio bridge: src/studio-bridge.ts, a `connectStudioBridge()`
 * call in the entry file, and a .mcp.json entry for terminal Claude sessions.
 * Idempotent. Returns true if anything changed (a running Studio then needs a
 * restart, since its watcher can miss entry-file edits).
 */
export const bridgeProject = async (root: string, id: string, hubPort: number) => {
  let changed = false;
  const entry = entryFile(root);
  if (!entry) return false;
  const bridgeFile = join(dirname(entry), "studio-bridge.ts");
  if (!existsSync(bridgeFile)) {
    writeFileSync(bridgeFile, readFileSync(TEMPLATE, "utf8"));
    changed = true;
  } else {
    // Older installs hard-coded the loopback address, which a phone (Tailscale)
    // can't reach. One targeted line; Studio hot-reloads src files, no restart.
    const cur = readFileSync(bridgeFile, "utf8");
    const old = `    s.src = "http://127.0.0.1:4480/bridge/client.js";`;
    if (cur.includes(old)) {
      writeFileSync(
        bridgeFile,
        cur.replace(
          old,
          `    // Opened through the hub (re.motion, or this Mac's Tailscale name on a\n    // phone): load it from the same origin. A loopback Studio: the hub's port.\n    s.src = /^(localhost|127\\.0\\.0\\.1)$/.test(location.hostname)\n      ? "http://127.0.0.1:4480/bridge/client.js"\n      : \`\${location.origin}/bridge/client.js\`;`,
        ),
      );
    }
  }
  const { text, sf } = parse(entry);
  if (!text.includes("connectStudioBridge(") && text.includes("registerRoot")) {
    const lastImport = [...sf.statements].reverse().find(ts.isImportDeclaration);
    const at = lastImport ? lastImport.getEnd() : 0;
    // One edit, import first; called as a function because a bare side-effect
    // import can be tree-shaken.
    const spec = importPath(entry, bridgeFile);
    await writeFormatted(
      entry,
      applyEdits(text, [{ start: at, end: at, text: `\nimport { connectStudioBridge } from "${spec}";\n\nconnectStudioBridge();` }]),
    );
    changed = true;
  }
  if (await installFontCache(entry)) changed = true;
  shareBrowser(root);
  const mcpPath = join(root, ".mcp.json");
  const url = `http://127.0.0.1:${hubPort}/mcp/${id}`;
  let mcp: { mcpServers?: Record<string, unknown> } = {};
  try {
    mcp = JSON.parse(readFileSync(mcpPath, "utf8"));
  } catch {
    /* none yet */
  }
  const cur = mcp.mcpServers?.["remotion-studio"] as { url?: string } | undefined;
  if (cur?.url !== url) {
    mcp.mcpServers = { ...(mcp.mcpServers ?? {}), "remotion-studio": { type: "http", url } };
    writeFileSync(mcpPath, JSON.stringify(mcp, null, 2) + "\n");
  }
  return changed;
};

/**
 * One copy of Remotion's headless Chrome per Remotion version, shared by every
 * project: node_modules/.remotion becomes a symlink into the hub's data folder
 * (not ~/Library/Caches, which cleanup tools empty). Remotion downloads into
 * the symlinked folder the first time any project renders. A project's own
 * earlier download is moved in (or dropped if the shared copy exists). Never
 * touches a project while one of its renders is running.
 */
export const shareBrowser = (root: string) => {
  try {
    const pkg = join(root, "node_modules", "remotion", "package.json");
    if (!existsSync(pkg)) return;
    const ver = JSON.parse(readFileSync(pkg, "utf8")).version as string;
    const shared = join(import.meta.dir, "..", ".data", "browser", ver);
    const local = join(root, "node_modules", ".remotion");
    const st = lstatSync(local, { throwIfNoEntry: false });
    if (st?.isSymbolicLink()) {
      if (realpathSync(local) === realpathSync(shared)) return;
    }
    const busy = Bun.spawnSync(["/usr/bin/pgrep", "-f", `${root}.*remotion (render|still)`]).exitCode === 0;
    if (busy) return;
    mkdirSync(join(shared, ".."), { recursive: true });
    if (st?.isDirectory() && !st.isSymbolicLink()) {
      if (!existsSync(shared)) renameSync(local, shared);
      else rmSync(local, { recursive: true, force: true });
    } else if (st) {
      rmSync(local, { force: true });
    }
    mkdirSync(shared, { recursive: true });
    symlinkSync(shared, local);
  } catch (e) {
    console.error(`shareBrowser ${root}:`, (e as Error).message);
  }
};

/**
 * src/font-cache.ts, imported FIRST in the entry file (before Root pulls in
 * the theme and its loadFont() calls). The import is a used binding, not a
 * bare side-effect import, so bundlers can't drop it. Kept up to date with the
 * template.
 */
const installFontCache = async (entry: string) => {
  let changed = false;
  const file = join(dirname(entry), "font-cache.ts");
  const want = readFileSync(FONT_TEMPLATE, "utf8");
  if (!existsSync(file) || readFileSync(file, "utf8") !== want) {
    writeFileSync(file, want);
    changed = true;
  }
  const { text, sf } = parse(entry);
  const spec = importPath(entry, file);
  const first = sf.statements.find(ts.isImportDeclaration);
  const isFirst = first && ts.isStringLiteral(first.moduleSpecifier) && first.moduleSpecifier.text === spec;
  if (isFirst && text.includes("void fontCache")) return changed;
  // Drop any earlier (misplaced) import, then put it at the very top.
  const edits: Edit[] = [];
  for (const st of sf.statements) {
    if (ts.isImportDeclaration(st) && ts.isStringLiteral(st.moduleSpecifier) && st.moduleSpecifier.text === spec)
      edits.push({ start: st.getFullStart(), end: st.getEnd(), text: "" });
    if (ts.isExpressionStatement(st) && st.getText() === "void fontCache;") edits.push({ start: st.getFullStart(), end: st.getEnd(), text: "" });
  }
  const body = applyEdits(text, edits).replace(/^\s+/, "");
  await writeFormatted(
    entry,
    `// Must stay first: routes Google Fonts through the re.motion cache.\nimport { fontCache } from "${spec}";\n${body.trimEnd()}\n\nvoid fontCache;\n`,
  );
  return true;
};

// ───────────── overlay track wiring ─────────────

const allSrc = (root: string) => {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const f of readdirSync(d, { withFileTypes: true })) {
      if (f.name.startsWith(".") || f.name === "node_modules") continue;
      const p = join(d, f.name);
      if (f.isDirectory()) walk(p);
      else if (/\.(tsx|jsx)$/.test(f.name)) out.push(p);
    }
  };
  walk(join(root, "src"));
  return out;
};

const resolveImport = (fromFile: string, spec: string) => {
  const base = join(dirname(fromFile), spec);
  return [base, `${base}.tsx`, `${base}.ts`, `${base}.jsx`, `${base}.js`, join(base, "index.tsx"), join(base, "index.ts")].find(
    (p) => existsSync(p) && !p.endsWith("/"),
  );
};

/** File + component name registered as `<Composition|Still id="compId" component={X}>`. */
const findCompositionComponent = (root: string, compId: string) => {
  for (const file of allSrc(root)) {
    const text = readFileSync(file, "utf8");
    if (!text.includes(compId)) continue;
    const { sf } = parse(file, text);
    let found: string | null = null;
    const visit = (n: ts.Node) => {
      if ((ts.isJsxSelfClosingElement(n) || ts.isJsxOpeningElement(n)) && ["Composition", "Still"].includes(n.tagName.getText())) {
        const attrs = n.attributes.properties.filter(ts.isJsxAttribute);
        const id = attrs.find((a) => a.name.getText() === "id")?.initializer;
        const comp = attrs.find((a) => a.name.getText() === "component")?.initializer;
        const idText = id && ts.isStringLiteral(id) ? id.text : id && ts.isJsxExpression(id) && id.expression && ts.isStringLiteral(id.expression) ? id.expression.text : null;
        if (idText === compId && comp && ts.isJsxExpression(comp) && comp.expression && ts.isIdentifier(comp.expression)) found = comp.expression.text;
      }
      if (!found) ts.forEachChild(n, visit);
    };
    visit(sf);
    if (!found) continue;
    // Resolve the component's defining file through the registering file's imports.
    for (const st of sf.statements) {
      if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier)) continue;
      const nb = st.importClause?.namedBindings;
      if (nb && ts.isNamedImports(nb) && nb.elements.some((e) => e.name.text === found)) {
        const target = resolveImport(file, st.moduleSpecifier.text);
        if (target) return { file: target, name: found as string };
      }
    }
    return { file, name: found as string };
  }
  return null;
};

/** The outermost JSX element/fragment a component returns. */
const rootJsx = (sf: ts.SourceFile, name: string): ts.JsxElement | ts.JsxFragment | ts.JsxSelfClosingElement | null => {
  let fn: ts.Node | null = null;
  for (const st of sf.statements) {
    if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) if (ts.isIdentifier(d.name) && d.name.text === name && d.initializer) fn = d.initializer;
    } else if (ts.isFunctionDeclaration(st) && st.name?.text === name) fn = st;
  }
  if (!fn) return null;
  let body: ts.Node | undefined = ts.isArrowFunction(fn) || ts.isFunctionExpression(fn) || ts.isFunctionDeclaration(fn) ? fn.body : undefined;
  if (body && ts.isBlock(body)) {
    const ret = [...body.statements].reverse().find(ts.isReturnStatement);
    body = ret?.expression;
  }
  while (body && ts.isParenthesizedExpression(body)) body = body.expression;
  return body && (ts.isJsxElement(body) || ts.isJsxFragment(body) || ts.isJsxSelfClosingElement(body)) ? body : null;
};

/**
 * Make sure the composition renders the editor overlay track: add `<Overlays />`
 * as the last child of its component's root element, unless the file already
 * renders it somewhere.
 */
export const ensureOverlaysRendered = async (root: string, compId: string) => {
  const hit = findCompositionComponent(root, compId);
  if (!hit) throw new Error(`Couldn't find <Composition id="${compId}"> in src/.`);
  const { text, sf } = parse(hit.file);
  if (text.includes("<Overlays")) return false;
  const jsx = rootJsx(sf, hit.name);
  if (!jsx) throw new Error(`Couldn't find what ${hit.name} returns, so the overlay track wasn't added. Ask Claude to render <Overlays /> in it.`);
  const overlays = join(root, "src/editor/Overlays.tsx");
  if (ts.isJsxSelfClosingElement(jsx)) {
    // `return <Promo … />`: wrap it, so the overlay track renders next to it.
    const a = jsx.getStart(sf);
    const b = jsx.getEnd();
    const edits: Edit[] = [{ start: a, end: b, text: `<>\n${text.slice(a, b)}\n<Overlays />\n</>` }];
    const imp = ensureImportEdit(sf, importPath(hit.file, overlays), "Overlays");
    if (imp) edits.push(imp);
    await writeFormatted(hit.file, applyEdits(text, edits));
    return true;
  }
  const closeAt = ts.isJsxElement(jsx) ? jsx.closingElement.getStart(sf) : jsx.closingFragment.getStart(sf);
  const lineStart = text.lastIndexOf("\n", closeAt - 1) + 1;
  const indent = text.slice(lineStart, closeAt).match(/^\s*/)![0];
  const edits: Edit[] = [{ start: closeAt, end: closeAt, text: `  <Overlays />\n${indent}` }];
  const imp = ensureImportEdit(sf, importPath(hit.file, overlays), "Overlays");
  if (imp) edits.push(imp);
  await writeFormatted(hit.file, applyEdits(text, edits));
  return true;
};

// ───────────── Remotion packages a feature needs ─────────────

/** Install @remotion/* packages at the project's own Remotion version. Returns true if it installed any. */
export const ensureDeps = async (root: string, pkgs: string[], env: Record<string, string | undefined>) => {
  const missing = pkgs.filter((p) => !existsSync(join(root, "node_modules", p, "package.json")));
  if (!missing.length) return false;
  const ver = JSON.parse(readFileSync(join(root, "node_modules/remotion/package.json"), "utf8")).version as string;
  const pm = existsSync(join(root, "bun.lock")) || existsSync(join(root, "bun.lockb")) ? "bun" : existsSync(join(root, "pnpm-lock.yaml")) ? "pnpm" : existsSync(join(root, "yarn.lock")) ? "yarn" : "npm";
  const args = missing.map((p) => `${p}@${ver}`);
  const cmd = pm === "npm" ? ["npm", "i", "--save-exact", ...args] : pm === "yarn" ? ["yarn", "add", "--exact", ...args] : [pm, "add", "--exact", ...args];
  const proc = Bun.spawn(cmd, { cwd: root, env, stdout: "pipe", stderr: "pipe" });
  const code = await proc.exited;
  if (code !== 0) throw new Error(`Installing ${missing.join(", ")} failed: ${(await new Response(proc.stderr).text()).slice(-400)}`);
  return true;
};

/** Canvas editing needs Remotion's Interactive API (4.0.475+). */
export const supportsInteractive = (root: string) => {
  try {
    const v = JSON.parse(readFileSync(join(root, "node_modules/remotion/package.json"), "utf8")).version as string;
    const [a, b, c] = v.split(".").map(Number);
    return a > 4 || (a === 4 && (b > 0 || c >= 475));
  } catch {
    return false;
  }
};

// ───────────── creative kit ─────────────

/**
 * Remotion packages every project gets, so Studio (and Claude) can reach for
 * them without an install step. Deliberately NOT included: zod-types-v3 (needs
 * Zod 3; projects use Zod 4), tailwind v3 (clashes with tailwind-v4),
 * enable-scss (needs extra loaders), the cloud renderers (lambda, cloudrun,
 * vercel: large SDKs), skia/three (heavy peer libraries; add per project), and
 * alternate Whisper builds (whisper-webgpu is the one Studio uses).
 */
export const CREATIVE_KIT = [
  "@remotion/media",
  "@remotion/captions",
  "@remotion/transitions",
  "@remotion/shapes",
  "@remotion/paths",
  "@remotion/layout-utils",
  "@remotion/media-utils",
  "@remotion/google-fonts",
  "@remotion/fonts",
  "@remotion/animation-utils",
  "@remotion/animated-emoji",
  "@remotion/gif",
  "@remotion/lottie",
  "@remotion/rive",
  "@remotion/gsap",
  "@remotion/motion-blur",
  "@remotion/noise",
  "@remotion/light-leaks",
  "@remotion/starburst",
  "@remotion/rough-notation",
  "@remotion/mac-cursors",
  "@remotion/rounded-text-box",
  "@remotion/effects",
  "@remotion/preload",
  "@remotion/sfx",
  "@remotion/whisper-webgpu",
  "@remotion/video-matting",
  "@remotion/webcodecs",
];

/**
 * Install whatever of the creative kit is missing. One batch install first; if
 * that fails (an older Remotion without some of these packages), fall back to
 * one package at a time and skip the ones that don't exist for this version.
 */
export const ensureKit = async (root: string, env: Record<string, string | undefined>) => {
  try {
    return { installed: await ensureDeps(root, CREATIVE_KIT, env), skipped: [] as string[] };
  } catch {
    const skipped: string[] = [];
    for (const pkg of CREATIVE_KIT) {
      await ensureDeps(root, [pkg], env).catch(() => skipped.push(pkg));
    }
    return { installed: true, skipped };
  }
};
