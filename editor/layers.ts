/**
 * "Every object is a layer": turn a project's on-screen elements into named
 * `Interactive` elements, so Remotion Studio can select, drag, resize, restyle
 * and keyframe each one, and lists it in the timeline.
 *
 * `<Interactive.Div>` renders the very same `<div>` inside a zero-offset,
 * wrapper-less Sequence, so the output is pixel-identical (checked per project
 * by scripts/layers-verify.ts). The transform is deliberately conservative and
 * idempotent. An element is left alone when:
 *   - it isn't a plain HTML element Remotion has an Interactive version of
 *     (SVG children, <img>, custom components),
 *   - it has neither a style nor its own text (pure layout),
 *   - it's created in a .map() loop (one source line = many objects),
 *   - it sits inside a wrapper component that renders {children}
 *     (animation helpers like <Rise> would turn every word into a layer),
 *   - it has a spread or an attribute Interactive consumes itself
 *     (from, hidden, name, durationInFrames…), which would change behavior,
 *   - it's inside an SVG (only the <svg> root becomes a layer).
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import ts from "typescript";
import { applyEdits, ensureImportEdit, parse, writeFormatted, type Edit } from "./source";

const TAGS: Record<string, string> = {
  div: "Div", span: "Span", p: "P", h1: "H1", h2: "H2", h3: "H3", h4: "H4", h5: "H5", h6: "H6",
  section: "Section", article: "Article", aside: "Aside", header: "Header", footer: "Footer", main: "Main",
  nav: "Nav", ul: "Ul", ol: "Ol", li: "Li", button: "Button", label: "Label", small: "Small", strong: "Strong",
  em: "Em", code: "Code", pre: "Pre", svg: "Svg",
};
const SVG_CHILDREN = new Set(["path", "circle", "rect", "ellipse", "line", "g", "text", "polygon", "polyline", "defs", "linearGradient", "radialGradient", "stop", "mask", "clipPath", "filter", "use", "tspan"]);
/** Props Interactive/Sequence take for itself instead of passing to the element. */
const CONSUMED = new Set([
  "durationInFrames", "from", "premountFor", "postmountFor", "styleWhilePremounted", "styleWhilePostmounted",
  "trimBefore", "playbackRate", "freeze", "hidden", "name", "showInTimeline", "controls",
  "cropLeft", "cropRight", "cropTop", "cropBottom",
]);
const SKIP_FILES = new Set(["studio-bridge.ts", "font-cache.ts", "Root.tsx", "index.ts", "index.tsx", "StudioOverlays.tsx"]);
/** src/editor/ holds hub-installed tracks (captions, overlays) that manage their own markup. */
const SKIP_DIRS = new Set(["node_modules", "editor"]);
const LOOPS = new Set(["map", "flatMap", "forEach", "reduce", "filter"]);

type El = ts.JsxOpeningElement | ts.JsxSelfClosingElement;

const isPascal = (s: string) => /^[A-Z]/.test(s);

/** The component (PascalCase function) an element is written in, if any. */
const componentOf = (n: ts.Node): { name: string; fn: ts.Node } | null => {
  for (let p: ts.Node | undefined = n.parent; p; p = p.parent) {
    if (ts.isFunctionDeclaration(p) && p.name && isPascal(p.name.text)) return { name: p.name.text, fn: p };
    if ((ts.isArrowFunction(p) || ts.isFunctionExpression(p)) && ts.isVariableDeclaration(p.parent) && ts.isIdentifier(p.parent.name) && isPascal(p.parent.name.text))
      return { name: p.parent.name.text, fn: p };
    // forwardRef / memo / React.FC wrappers: const X = forwardRef((…) => …)
    if ((ts.isArrowFunction(p) || ts.isFunctionExpression(p)) && ts.isCallExpression(p.parent) && ts.isVariableDeclaration(p.parent.parent) && ts.isIdentifier(p.parent.parent.name) && isPascal(p.parent.parent.name.text))
      return { name: p.parent.parent.name.text, fn: p };
  }
  return null;
};

/** Does this component render its `children`? Then it's a wrapper (Rise, FadeIn, Stage…). */
const rendersChildren = (fn: ts.Node) => {
  let found = false;
  const visit = (n: ts.Node) => {
    if (found) return;
    if (ts.isJsxExpression(n) && n.expression) {
      const t = n.expression.getText();
      if (t === "children" || /^props\.children$/.test(t)) found = true;
    }
    if (ts.isJsxAttribute(n) && n.name.getText() === "children") found = true;
    ts.forEachChild(n, visit);
  };
  visit(fn);
  return found;
};

const insideLoop = (n: ts.Node) => {
  for (let p: ts.Node | undefined = n.parent; p; p = p.parent) {
    if ((ts.isArrowFunction(p) || ts.isFunctionExpression(p)) && ts.isCallExpression(p.parent)) {
      const callee = p.parent.expression;
      if (ts.isPropertyAccessExpression(callee) && LOOPS.has(callee.name.text)) return true;
      if (ts.isIdentifier(callee) && callee.text === "from" ) return true;
    }
    if (ts.isFunctionDeclaration(p) || ts.isSourceFile(p)) return false;
  }
  return false;
};

const insideSvg = (el: El) => {
  const own = el.tagName.getText();
  for (let p: ts.Node | undefined = el.parent; p; p = p.parent) {
    if (ts.isJsxElement(p) && p.openingElement !== el) {
      const t = p.openingElement.tagName.getText();
      if (t === "svg" || t === "Interactive.Svg") return true;
    }
    if (ts.isFunctionLike(p)) break;
  }
  return SVG_CHILDREN.has(own);
};

/** Static text directly inside the element, for a readable layer name. */
const ownText = (el: El): string => {
  if (!ts.isJsxOpeningElement(el)) return "";
  const parts: string[] = [];
  for (const c of el.parent.children) {
    if (ts.isJsxText(c)) parts.push(c.text);
    else if (ts.isJsxExpression(c) && c.expression && ts.isStringLiteral(c.expression)) parts.push(c.expression.text);
  }
  return decodeEntities(parts.join(" ")).replace(/\s+/g, " ").trim();
};

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
const decodeEntities = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e: string) =>
    e[0] === "#" ? String.fromCodePoint(e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : (ENTITIES[e] ?? m),
  );

const layerName = (text: string) => {
  const t = text.replace(/\s*&\s*/g, " and ").replace(/["{}<>`\\]/g, "").replace(/\s+/g, " ").trim();
  if (!t) return "";
  const words = t.split(" ");
  let out = "";
  for (const w of words) {
    if ((out + " " + w).trim().length > 28) break;
    out = (out + " " + w).trim();
  }
  return out || t.slice(0, 28);
};

type Candidate = { el: El; name: string };

/** Elements in one file that should become layers. */
export const findCandidates = (sf: ts.SourceFile): Candidate[] => {
  const out: Candidate[] = [];
  const perComponent = new Map<string, number>();
  const wrapperCache = new Map<ts.Node, boolean>();
  const visit = (n: ts.Node) => {
    if (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) {
      const tag = n.tagName.getText();
      const attrs = n.attributes.properties;
      const ok =
        TAGS[tag] &&
        !attrs.some(ts.isJsxSpreadAttribute) &&
        !attrs.some((a) => ts.isJsxAttribute(a) && CONSUMED.has(a.name.getText())) &&
        (attrs.some((a) => ts.isJsxAttribute(a) && a.name.getText() === "style") || ownText(n).length > 0 || tag === "svg") &&
        !insideSvg(n) &&
        !insideLoop(n);
      if (ok) {
        const comp = componentOf(n);
        let wrapper = false;
        if (comp) {
          if (!wrapperCache.has(comp.fn)) wrapperCache.set(comp.fn, rendersChildren(comp.fn));
          wrapper = wrapperCache.get(comp.fn)!;
        }
        if (!wrapper) {
          let name = layerName(ownText(n));
          if (!name) {
            const base = comp?.name ?? basename(sf.fileName).replace(/\.\w+$/, "");
            const k = (perComponent.get(base) ?? 0) + 1;
            perComponent.set(base, k);
            name = k === 1 ? base : `${base} ${k}`;
          }
          out.push({ el: n, name });
        }
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
};

/** New text for a file with its candidates converted, or null if there's nothing to do. */
export const layerSource = (file: string, text = readFileSync(file, "utf8")) => {
  const { sf } = parse(file, text);
  const cands = findCandidates(sf);
  if (!cands.length) return null;
  const edits: Edit[] = [];
  for (const { el, name } of cands) {
    const member = `Interactive.${TAGS[el.tagName.getText()]}`;
    edits.push({ start: el.tagName.getStart(), end: el.tagName.getEnd(), text: `${member} name="${name}"` });
    if (ts.isJsxOpeningElement(el)) {
      const close = el.parent.closingElement.tagName;
      edits.push({ start: close.getStart(), end: close.getEnd(), text: member });
    }
  }
  const imp = ensureImportEdit(sf, "remotion", "Interactive");
  if (imp) edits.push(imp);
  return { text: applyEdits(text, edits), count: cands.length };
};

/** Source files that may hold on-screen markup. */
export const layerFiles = (root: string) => {
  const out: string[] = [];
  const walk = (d: string) => {
    if (!existsSync(d)) return;
    for (const f of readdirSync(d, { withFileTypes: true })) {
      if (f.name.startsWith(".")) continue;
      const p = join(d, f.name);
      if (f.isDirectory()) {
        if (!SKIP_DIRS.has(f.name)) walk(p);
      } else if (/\.(tsx|jsx)$/.test(f.name) && !SKIP_FILES.has(f.name)) out.push(p);
    }
  };
  walk(join(root, "src"));
  return out;
};

/**
 * Apply layers to a whole project (or just `only` files). Returns the files
 * changed with how many elements each. `skip` lists files a verification run
 * found unsafe; they're never touched again.
 */
export const layerProject = async (root: string, opts: { only?: string[]; skip?: Set<string>; dryRun?: boolean } = {}) => {
  const changed: { file: string; count: number }[] = [];
  for (const file of opts.only ?? layerFiles(root)) {
    if (opts.skip?.has(file)) continue;
    const next = layerSource(file);
    if (!next) continue;
    if (!opts.dryRun) await writeFormatted(file, next.text);
    changed.push({ file, count: next.count });
  }
  return changed;
};

/**
 * After a text edit, rename layers that were auto-named from the old text
 * (so the timeline says "10:30", not the stale "9:41"). Names the user chose
 * themselves don't match the old text's auto-name and are left alone.
 */
export const renameAfterTextEdit = async (file: string, oldText: string, newText: string) => {
  const from = layerName(oldText.replace(/\s+/g, " "));
  const to = layerName(newText.replace(/\s+/g, " "));
  if (!from || !to || from === to || !existsSync(file)) return 0;
  const { text, sf } = parse(file);
  const edits: Edit[] = [];
  const visit = (n: ts.Node) => {
    if ((ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) && n.tagName.getText().startsWith("Interactive.")) {
      const attr = n.attributes.properties.find((a): a is ts.JsxAttribute => ts.isJsxAttribute(a) && a.name.getText() === "name");
      const init = attr?.initializer;
      if (init && ts.isStringLiteral(init) && init.text === from && layerName(ownText(n)) === to)
        edits.push({ start: init.getStart(), end: init.getEnd(), text: `"${to}"` });
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  if (edits.length) await writeFormatted(file, applyEdits(text, edits));
  return edits.length;
};
