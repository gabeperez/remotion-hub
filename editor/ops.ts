/**
 * Editor operations behind the Studio panel's Insert / Animate / Clip tabs.
 * Each op edits the project's source deterministically (no model call).
 *
 * Inserted clips live on an overlay track per composition:
 *   src/editor/tracks/<CompositionId>.tsx     (clips, above the marker comment)
 *   src/editor/tracks/index.ts                (generated registry)
 * The project renders <Overlays /> from src/editor/Overlays.tsx once, on top
 * of its scenes; compositions whose id starts with a registered id (e.g.
 * "VercelDay-PosterFirst") reuse that id's track.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
import ts from "typescript";
import { editChangedWords, type Scope } from "./textdiff";
import { editBlock } from "./blocktext";
import {
  IN_PRESETS,
  LOOP_PRESETS,
  OUT_PRESETS,
  type Prop,
  loopKeys,
  mergeKeys,
  presetKeys,
  readTrack,
  trackText,
  valueAt,
  valueText,
} from "./keyframes";
import {
  type Edit,
  type JsxEl,
  applyEdits,
  attrExpr,
  attrNumber,
  attrString,
  ensureImportEdit,
  findJsxAt,
  findJsxAtPos,
  getAttr,
  literalNumber,
  parse,
  plainTextChildren,
  setAttrEdit,
  setStylePropEdit,
  styleObject,
  styleProp,
  tagName,
  writeFormatted,
} from "./source";

export type Comp = { id: string; width: number; height: number; fps: number; durationInFrames: number };
export type Target = { file: string; line: number; col?: number; name?: string; startFrame: number; endFrame: number };

const MARKER = "@editor:insert";
const IMAGE = [".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg", ".avif"];
const VIDEO = [".mp4", ".mov", ".webm", ".m4v", ".mkv"];
const AUDIO = [".mp3", ".wav", ".m4a", ".aac", ".ogg", ".flac", ".aiff"];
export const mediaKind = (p: string) => {
  const e = extname(p).toLowerCase();
  return IMAGE.includes(e) ? "image" : VIDEO.includes(e) ? "video" : AUDIO.includes(e) ? "audio" : null;
};

// Not "overlays/": on macOS it would collide with Overlays.tsx (case-insensitive).
const overlayDir = (root: string) => join(root, "src/editor/tracks");

// ───────────── scaffolding ─────────────

const OVERLAYS_TSX = `import React from "react";
import { useVideoConfig } from "remotion";
import { OVERLAYS } from "./tracks";

/**
 * The editor overlay track for the current composition (clips added from the
 * Studio panel live in src/editor/tracks/<CompositionId>.tsx). A composition
 * without its own track uses the longest registered id it starts with.
 */
export const Overlays: React.FC = () => {
  const { id } = useVideoConfig();
  const key = OVERLAYS[id]
    ? id
    : Object.keys(OVERLAYS)
        .filter((k) => id.startsWith(k))
        .sort((a, b) => b.length - a.length)[0];
  const Overlay = key ? OVERLAYS[key] : null;
  return Overlay ? <Overlay /> : null;
};
`;

const CAPTIONS_TSX = `import React, { useEffect, useMemo, useState } from "react";
import { type Caption, createTikTokStyleCaptions } from "@remotion/captions";
import { continueRender, delayRender, staticFile, useCurrentFrame, useVideoConfig } from "remotion";

/**
 * Word-by-word captions from a Caption[] JSON in public/ (Studio's
 * transcription output). Put it inside a clip that starts where the audio
 * starts; \`offsetMs\` accounts for audio trimmed off the front.
 */
export const CaptionTrack: React.FC<{ src: string; offsetMs?: number; highlight?: string; combineMs?: number }> = ({
  src,
  offsetMs = 0,
  highlight = "#ff6154",
  combineMs = 1200,
}) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const [captions, setCaptions] = useState<Caption[] | null>(null);
  const [handle] = useState(() => delayRender(\`Loading captions \${src}\`));
  useEffect(() => {
    fetch(staticFile(src))
      .then((r) => r.json())
      .then((c: Caption[]) => setCaptions(c))
      .catch((e) => console.error(e))
      .finally(() => continueRender(handle));
  }, [src, handle]);
  const pages = useMemo(
    () => (captions ? createTikTokStyleCaptions({ captions, combineTokensWithinMilliseconds: combineMs }).pages : []),
    [captions, combineMs],
  );
  const t = (frame / fps) * 1000 + offsetMs;
  const page = pages.find((p) => t >= p.startMs && t < p.startMs + p.durationMs);
  if (!page) return null;
  return (
    <span style={{ whiteSpace: "pre" }}>
      {page.tokens.map((tok, i) => (
        <span key={i} style={{ color: t >= tok.fromMs && t < tok.toMs ? highlight : undefined }}>
          {tok.text}
        </span>
      ))}
    </span>
  );
};
`;

const overlayTemplate = (id: string) => `import React from "react";
import { AbsoluteFill } from "remotion";

// Editor overlay track for the "${id}" composition. The Studio panel's Insert
// tab adds clips here; each is a literal, named layer, so Studio can move,
// trim, split (⌘⇧D), duplicate (⌘D) and delete it. Newest clips sit on top.
export const Overlay: React.FC = () => {
  return (
    <AbsoluteFill name="Overlay track" style={{ pointerEvents: "none" }}>
      {/* ${MARKER}: new clips are added above this line */}
    </AbsoluteFill>
  );
};
`;

export const ensureScaffold = (root: string) => {
  const dir = overlayDir(root);
  mkdirSync(dir, { recursive: true });
  const o = join(root, "src/editor/Overlays.tsx");
  if (!existsSync(o)) writeFileSync(o, OVERLAYS_TSX);
  const c = join(root, "src/editor/Captions.tsx");
  if (!existsSync(c)) writeFileSync(c, CAPTIONS_TSX);
  if (!existsSync(join(dir, "index.ts"))) writeIndex(root);
};

const writeIndex = (root: string) => {
  const dir = overlayDir(root);
  const ids = readdirSync(dir)
    .filter((f) => f.endsWith(".tsx"))
    .map((f) => f.slice(0, -4))
    .sort();
  const lines = [
    "// Generated by re.motion: one overlay track per composition. Don't edit by hand.",
    'import type React from "react";',
    ...ids.map((id, i) => `import { Overlay as O${i} } from "./${id}";`),
    "",
    `export const OVERLAYS: Record<string, React.FC> = {${ids.map((id, i) => ` ${JSON.stringify(id)}: O${i}`).join(",")}${ids.length ? " " : ""}};`,
    "",
  ];
  writeFileSync(join(dir, "index.ts"), lines.join("\n"));
};

/** The overlay file for a composition, created (and registered) on first use. */
const overlayFileFor = (root: string, compId: string) => {
  ensureScaffold(root);
  const dir = overlayDir(root);
  const existing = readdirSync(dir)
    .filter((f) => f.endsWith(".tsx"))
    .map((f) => f.slice(0, -4));
  const key = existing.includes(compId)
    ? compId
    : existing.filter((k) => compId.startsWith(k)).sort((a, b) => b.length - a.length)[0];
  const id = key ?? compId.replace(/[^\w-]/g, "-");
  const file = join(dir, `${id}.tsx`);
  if (!existsSync(file)) {
    writeFileSync(file, overlayTemplate(id));
    writeIndex(root);
  }
  return file;
};

// ───────────── insert ─────────────

export type InsertKind = "text" | "sticker" | "shape" | "media" | "captions";
export type InsertArgs = {
  kind: InsertKind;
  comp: Comp;
  playhead: number;
  /** text: the copy · sticker: the emoji · shape: rect|circle|pill|line · media/captions: public path */
  value?: string;
  /** media: duration in frames (from ffprobe); captions: clip duration */
  durationInFrames?: number;
  /** captions: ms of audio trimmed off the front of the source clip */
  offsetMs?: number;
};

const centered = (inner: string) =>
  `<div style={{ position: "absolute", inset: 0, display: "flex", alignItems: "center", justifyContent: "center", pointerEvents: "none" }}>\n${inner}\n</div>`;

const nextName = (text: string, base: string) => {
  let n = 1;
  while (text.includes(`name="${base} ${n}"`)) n++;
  return `${base} ${n}`;
};

const r = (x: number) => Math.round(x);

export const insertClip = async (root: string, a: InsertArgs) => {
  const file = overlayFileFor(root, a.comp.id);
  const { text, sf } = parse(file);
  const { width: W, height: H } = a.comp;
  const portrait = H > W;
  const from = Math.max(0, Math.round(a.playhead));
  const needs: [string, string][] = [];
  let jsx = "";
  let name = "";

  if (a.kind === "text") {
    name = nextName(text, "Text");
    const fs = r(H * 0.1);
    needs.push(["remotion", "Interactive"]);
    jsx = centered(`<Interactive.Div name="${name}" from={${from}} durationInFrames={90} style={{ fontFamily: "Geist", fontWeight: 700, fontSize: ${fs}, lineHeight: 1.05, letterSpacing: ${-r(fs * 0.03)}, color: "#ffffff", textAlign: "center", textShadow: "0 4px 30px rgba(0,0,0,0.5)", pointerEvents: "auto" }}>
  ${(a.value || "Your text").replace(/[{}<>]/g, "")}
</Interactive.Div>`);
  } else if (a.kind === "sticker") {
    name = nextName(text, "Sticker");
    needs.push(["remotion", "Interactive"]);
    jsx = centered(`<Interactive.Div name="${name}" from={${from}} durationInFrames={90} style={{ fontSize: ${r(H * 0.18)}, lineHeight: 1, pointerEvents: "auto" }}>
  ${(a.value || "🔥").replace(/[{}<>]/g, "")}
</Interactive.Div>`);
  } else if (a.kind === "shape") {
    name = nextName(text, "Shape");
    needs.push(["remotion", "Interactive"]);
    const s = a.value ?? "rect";
    const style =
      s === "circle"
        ? `width: ${r(H * 0.25)}, height: ${r(H * 0.25)}, borderRadius: 9999, background: "#ff6154"`
        : s === "pill"
          ? `width: ${r(W * 0.3)}, height: ${r(H * 0.09)}, borderRadius: 9999, background: "#ffffff"`
          : s === "line"
            ? `width: ${r(W * 0.4)}, height: 8, borderRadius: 4, background: "#ffffff"`
            : `width: ${r((portrait ? W : H) * 0.45)}, height: ${r((portrait ? W : H) * 0.3)}, borderRadius: 28, background: "#111111", border: "2px solid #3d3d3d"`;
    jsx = centered(`<Interactive.Div name="${name}" from={${from}} durationInFrames={90} style={{ ${style}, pointerEvents: "auto" }} />`);
  } else if (a.kind === "media") {
    const path = a.value!;
    const kind = mediaKind(path);
    if (!kind) throw new Error(`Unsupported file type: ${path}`);
    const base = basename(path, extname(path)).slice(0, 40);
    const src = `staticFile(${JSON.stringify(path)})`;
    needs.push(["remotion", "staticFile"]);
    if (kind === "image") {
      name = nextName(text, `Image · ${base}`);
      needs.push(["remotion", "Img"]);
      jsx = centered(`<Img name="${name}" from={${from}} durationInFrames={90} src={${src}} style={{ width: ${r(W * (portrait ? 0.7 : 0.35))}, pointerEvents: "auto" }} />`);
    } else if (kind === "video") {
      name = nextName(text, `Video · ${base}`);
      needs.push(["@remotion/media", "Video"]);
      const d = Math.max(1, Math.round(a.durationInFrames ?? 150));
      jsx = centered(`<Video name="${name}" from={${from}} durationInFrames={${d}} trimBefore={0} src={${src}} volume={1} playbackRate={1} style={{ width: ${r(W * (portrait ? 0.9 : 0.6))}, borderRadius: 16, pointerEvents: "auto" }} />`);
    } else {
      name = nextName(text, `Audio · ${base}`);
      needs.push(["@remotion/media", "Audio"]);
      const d = Math.max(1, Math.round(a.durationInFrames ?? 150));
      jsx = `<Audio name="${name}" from={${from}} durationInFrames={${d}} trimBefore={0} src={${src}} volume={1} playbackRate={1} />`;
    }
  } else if (a.kind === "captions") {
    name = nextName(text, "Captions");
    needs.push(["remotion", "Interactive"], ["../Captions", "CaptionTrack"]);
    const d = Math.max(1, Math.round(a.durationInFrames ?? 150));
    jsx = `<Interactive.Div name="${name}" from={${from}} durationInFrames={${d}} style={{ position: "absolute", left: ${r(W * 0.06)}, right: ${r(W * 0.06)}, bottom: ${r(H * (portrait ? 0.24 : 0.1))}, textAlign: "center", fontFamily: "Geist", fontWeight: 800, fontSize: ${r(H * (portrait ? 0.045 : 0.065))}, lineHeight: 1.15, color: "#ffffff", textShadow: "0 6px 24px rgba(0,0,0,0.7)", pointerEvents: "auto" }}>
  <CaptionTrack src=${JSON.stringify(a.value)} offsetMs={${Math.round(a.offsetMs ?? 0)}} />
</Interactive.Div>`;
  }

  const markerAt = text.indexOf(MARKER);
  if (markerAt < 0) throw new Error(`No "${MARKER}" marker in ${file}`);
  const lineStart = text.lastIndexOf("\n", markerAt) + 1;
  const edits: Edit[] = [{ start: lineStart, end: lineStart, text: jsx + "\n" }];
  for (const [mod, n] of needs) {
    const e = ensureImportEdit(sf, mod, n);
    if (e) edits.push(e);
  }
  await writeFormatted(file, applyEdits(text, edits));
  return { file: file.slice(root.length + 1), name };
};

// ───────────── inspect ─────────────

const load = (root: string, t: Pick<Target, "file" | "line" | "col" | "name">) => {
  const file = join(root, t.file);
  if (!file.startsWith(root + "/src/")) throw new Error("Only files under src/ can be edited");
  const { text, sf } = parse(file);
  const el = findJsxAt(sf, t.line, t.col, t.name);
  if (!el) throw new Error(`Couldn't find the selected element at ${t.file}:${t.line}`);
  return { file, text, sf, el };
};

/** The `useCurrentFrame()` variable in the component that renders `el` (or null). */
const frameVarFor = (el: ts.Node): { name: string | null; body: ts.Block | null } => {
  let n: ts.Node | undefined = el;
  while (n && !(ts.isArrowFunction(n) || ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n))) n = n.parent;
  if (!n) return { name: null, body: null };
  const body = (n as ts.FunctionLikeDeclaration).body;
  if (!body || !ts.isBlock(body)) return { name: null, body: null };
  let name: string | null = null;
  const visit = (x: ts.Node) => {
    if (
      ts.isVariableDeclaration(x) &&
      x.initializer &&
      ts.isCallExpression(x.initializer) &&
      x.initializer.expression.getText() === "useCurrentFrame" &&
      ts.isIdentifier(x.name)
    ) {
      name = x.name.text;
    }
    if (!name) ts.forEachChild(x, visit);
  };
  visit(body);
  return { name, body };
};

const PROPS: Prop[] = ["opacity", "scale", "translate", "rotate"];

export const inspect = (root: string, t: Target) => {
  const { el, sf } = load(root, t);
  const tag = tagName(el);
  const obj = styleObject(el);
  const fv = frameVarFor(el).name ?? "frame";
  const tracks = Object.fromEntries(
    PROPS.map((p) => {
      const tr = readTrack(p, obj ? styleProp(obj, p)?.initializer : undefined, fv);
      return [p, tr.kind === "computed" ? "computed" : tr.kind === "keys" ? `${tr.keys.length} keyframes` : "static"];
    }),
  );
  const txt = plainTextChildren(el);
  const vol = attrExpr(el, "volume")?.getText() ?? null;
  const fade = vol?.match(/interpolate\(\w+, \[0, (\d+), (\d+), (\d+)\], \[0, ([\d.]+), ([\d.]+), 0\]/);
  return {
    tag,
    name: attrString(el, "name") ?? null,
    location: `${t.file}:${sf.getLineAndCharacterOfPosition(el.getStart(sf)).line + 1}`,
    editableStyle: !!obj,
    tracks,
    text: txt?.text ?? null,
    media:
      tag === "Video" || tag === "Audio"
        ? {
            src: attrExpr(el, "src")?.getText() ?? null,
            from: attrNumber(el, "from") ?? null,
            durationInFrames: attrNumber(el, "durationInFrames") ?? null,
            trimBefore: attrNumber(el, "trimBefore") ?? 0,
            playbackRate: attrNumber(el, "playbackRate") ?? 1,
            volume: fade ? Number(fade[4]) : (attrNumber(el, "volume") ?? 1),
            fadeIn: fade ? Number(fade[1]) : 0,
            fadeOut: fade ? Number(fade[3]) - Number(fade[2]) : 0,
            muted: attrExpr(el, "muted")?.getText() === "true" || (!!getMutedShorthand(el)),
          }
        : null,
  };
};

const getMutedShorthand = (el: JsxEl) =>
  el.attributes.properties.some((p) => ts.isJsxAttribute(p) && p.name.getText() === "muted" && !p.initializer);

// ───────────── animate ─────────────

export type PresetArgs = Target & {
  kind: "in" | "out" | "loop" | "clear";
  preset?: string;
  duration?: number;
  anchor: "clip" | "playhead";
  playhead: number;
};

export const applyPreset = async (root: string, a: PresetArgs) => {
  const { file, text, sf, el } = load(root, a);
  const edits: Edit[] = [];
  let obj = styleObject(el);
  if (!obj) {
    if (attrExpr(el, "style")) throw new Error("This layer's style isn't written inline, so presets can't edit it. Ask Claude instead.");
    edits.push(setAttrEdit(sf, el, "style", "{{}}"));
  }
  const fv = frameVarFor(el);
  let frameVar = fv.name;
  if (!frameVar) {
    if (!fv.body) throw new Error("Couldn't find the component that renders this layer.");
    frameVar = "frame";
    edits.push({ start: fv.body.getStart(sf) + 1, end: fv.body.getStart(sf) + 1, text: "\n  const frame = useCurrentFrame();" });
    const imp = ensureImportEdit(sf, "remotion", "useCurrentFrame");
    if (imp) edits.push(imp);
  }
  for (const n of ["interpolate", "Easing"]) {
    const imp = ensureImportEdit(sf, "remotion", n);
    if (imp) edits.push(imp);
  }

  // Frames in the component's own time (what `frame` means in its styles).
  const fromAttr = attrNumber(el, "from") ?? 0;
  const offset = a.startFrame - fromAttr;
  const clipStart = fromAttr;
  const clipEnd = a.endFrame - offset + 1;
  const head = Math.round(a.playhead - offset);
  const d = Math.max(2, Math.round(a.duration ?? 15));

  const current = (p: Prop) => readTrack(p, obj ? styleProp(obj, p)?.initializer : undefined, frameVar!);
  const out: Partial<Record<Prop, string | null>> = {};

  if (a.kind === "clear") {
    for (const p of PROPS) {
      const tr = current(p);
      if (tr.kind === "keys") out[p] = valueText(p, valueAt(tr, head));
    }
  } else if (a.kind === "loop") {
    const def = LOOP_PRESETS[a.preset ?? ""];
    if (!def) throw new Error(`Unknown loop preset ${a.preset}`);
    const tr = current(def.prop);
    // Start after the prop's existing animation settles, so an entrance survives.
    const settled = tr.kind === "keys" ? Math.max(...tr.keys.map((k) => k.f).filter((f) => f < clipEnd)) : clipStart;
    const from = Math.max(clipStart, a.anchor === "playhead" ? head : settled);
    const to = clipEnd;
    if (to - from < 4) throw new Error("There isn't room for a loop after this layer's existing animation. Move the playhead and use Anchor: Playhead.");
    if (tr.kind === "computed") throw new Error(`${tr.reason}; ask Claude to change it.`);
    out[def.prop] = trackText(def.prop, mergeKeys(tr, loopKeys(a.preset!, from, to, valueAt(tr, from))), frameVar);
  } else {
    const def = (a.kind === "in" ? IN_PRESETS : OUT_PRESETS)[a.preset ?? ""];
    if (!def) throw new Error(`Unknown ${a.kind} preset ${a.preset}`);
    const [from, to] =
      a.kind === "in"
        ? [a.anchor === "playhead" ? head : clipStart, (a.anchor === "playhead" ? head : clipStart) + d]
        : [(a.anchor === "playhead" ? head : clipEnd) - d, a.anchor === "playhead" ? head : clipEnd];
    const tracks = Object.fromEntries(PROPS.map((p) => [p, current(p)])) as Record<Prop, ReturnType<typeof current>>;
    for (const p of Object.keys(def.props) as Prop[]) {
      if (tracks[p].kind === "computed") throw new Error(`${(tracks[p] as { reason: string }).reason}; ask Claude to change it.`);
    }
    // Rest value: where the layer sits when it's fully "in".
    const keys = presetKeys(def, from, to, (p) => valueAt(tracks[p], a.kind === "in" ? to : from));
    for (const [p, ks] of Object.entries(keys) as [Prop, NonNullable<(typeof keys)[Prop]>][]) {
      out[p] = trackText(p, mergeKeys(tracks[p], ks), frameVar);
    }
  }

  if (Object.keys(out).length === 0) return { changed: false };
  let next = applyEdits(text, edits);
  // Re-parse after structural edits (imports, frame variable, empty style),
  // find the same element by its shifted start offset, then set each prop.
  const elStart = el.getStart(sf);
  const shift = edits.filter((e) => e.start <= elStart).reduce((n, e) => n + e.text.length - (e.end - e.start), 0);
  const again = parse(file, next);
  const el2 = findJsxAtPos(again.sf, elStart + shift);
  obj = el2 ? styleObject(el2) : undefined;
  if (!el2 || !obj) throw new Error("Lost track of the element while editing; nothing was changed.");
  const propEdits = Object.entries(out).map(([p, v]) => setStylePropEdit(again.sf, obj!, p, v ?? null));
  next = applyEdits(next, propEdits);
  await writeFormatted(file, next);
  return { changed: true, props: Object.keys(out) };
};

// ───────────── text + clip ─────────────

export const setText = async (root: string, t: Target & { text: string }) => {
  const { file, text, el } = load(root, t);
  const kids = plainTextChildren(el);
  if (!kids) throw new Error("This layer's text isn't plain text in the code. Ask Claude to change it.");
  const clean = t.text.replace(/[{}<>]/g, "");
  await writeFormatted(file, applyEdits(text, [{ start: kids.start, end: kids.end, text: clean }]));
  return { changed: true };
};

export type ClipArgs = Target & { playbackRate?: number; volume?: number; fadeIn?: number; fadeOut?: number; muted?: boolean };

export const setClip = async (root: string, a: ClipArgs) => {
  const { file, text, sf, el } = load(root, a);
  const tag = tagName(el);
  if (tag !== "Video" && tag !== "Audio") throw new Error("Select a video or audio clip.");
  const cur = inspect(root, a).media!;
  const rate = a.playbackRate ?? cur.playbackRate;
  const vol = a.volume ?? cur.volume;
  const fi = Math.max(0, Math.round(a.fadeIn ?? cur.fadeIn));
  const fo = Math.max(0, Math.round(a.fadeOut ?? cur.fadeOut));
  const dur = cur.durationInFrames;
  const edits: Edit[] = [setAttrEdit(sf, el, "playbackRate", `{${Math.round(rate * 100) / 100}}`)];
  if ((fi || fo) && dur) {
    const a1 = Math.min(fi, dur);
    const b1 = Math.max(a1, dur - fo);
    edits.push(
      setAttrEdit(
        sf,
        el,
        "volume",
        `{(f) => interpolate(f, [0, ${a1}, ${b1}, ${dur}], [0, ${vol}, ${vol}, 0], { extrapolateLeft: "clamp", extrapolateRight: "clamp" })}`,
      ),
    );
    const imp = ensureImportEdit(sf, "remotion", "interpolate");
    if (imp) edits.push(imp);
  } else {
    edits.push(setAttrEdit(sf, el, "volume", `{${vol}}`));
  }
  if (a.muted !== undefined) edits.push(setAttrEdit(sf, el, "muted", a.muted ? "{true}" : null));
  await writeFormatted(file, applyEdits(text, edits.filter((e) => !(e.start === 0 && e.end === 0 && e.text === ""))));
  return { changed: true };
};

// ───────────── split on the timeline ─────────────

/** Imported from "@remotion/media"? Those clips honor `from`/`durationInFrames` on the element itself. */
const fromMediaPkg = (sf: ts.SourceFile, tag: string) =>
  sf.statements.some(
    (st) =>
      ts.isImportDeclaration(st) &&
      ts.isStringLiteral(st.moduleSpecifier) &&
      st.moduleSpecifier.text === "@remotion/media" &&
      st.importClause?.namedBindings &&
      ts.isNamedImports(st.importClause.namedBindings) &&
      st.importClause.namedBindings.elements.some((x) => x.name.text === tag),
  );

const MEDIA = new Set(["Audio", "Video", "OffthreadVideo", "Html5Audio", "Html5Video"]);
/** An audio/video component imported from "remotion" or "@remotion/media" (under any local name). */
const isMediaTag = (sf: ts.SourceFile, tag: string) =>
  sf.statements.some(
    (st) =>
      ts.isImportDeclaration(st) &&
      ts.isStringLiteral(st.moduleSpecifier) &&
      /^(remotion|@remotion\/media)$/.test(st.moduleSpecifier.text) &&
      st.importClause?.namedBindings &&
      ts.isNamedImports(st.importClause.namedBindings) &&
      st.importClause.namedBindings.elements.some((x) => x.name.text === tag && MEDIA.has((x.propertyName ?? x.name).text)),
  );

const jsxNode = (el: JsxEl): ts.JsxElement | ts.JsxSelfClosingElement => (ts.isJsxOpeningElement(el) ? el.parent : el);

/**
 * Where a clip's timing lives. `media` holds trim + volume; `holder` holds
 * from/durationInFrames: the clip itself (@remotion/media), the <Sequence>
 * around it (older Audio/Video ignore their own timing), or null when there
 * is none yet and a <Sequence layout="none"> has to be wrapped around it.
 */
type Clip = { media: JsxEl; holder: JsxEl | null; trimKey: string; rate: number };
const soleChild = (n: ts.Node) => {
  if (!ts.isJsxElement(n)) return null;
  const kids = n.children.filter((k) => !(ts.isJsxText(k) && k.containsOnlyTriviaWhiteSpaces));
  const k = kids.length === 1 ? kids[0] : null;
  return k && ts.isJsxElement(k) ? k.openingElement : k && ts.isJsxSelfClosingElement(k) ? k : null;
};
const clipOf = (sf: ts.SourceFile, sel: JsxEl): Clip => {
  // A <Sequence> wrapping one clip stands for that clip.
  const el = tagName(sel) === "Sequence" ? soleChild(jsxNode(sel)) : sel;
  if (!el || !isMediaTag(sf, tagName(el))) throw new Error("Only audio and video clips can be moved here.");
  // Older Remotion spells trimBefore as startFrom.
  const trimKey = getAttr(el, "startFrom") && !getAttr(el, "trimBefore") ? "startFrom" : "trimBefore";
  const c = { media: el, trimKey, rate: attrNumber(el, "playbackRate") ?? 1 };
  for (let n: ts.Node | undefined = jsxNode(el); n && !ts.isSourceFile(n); n = n.parent) {
    const call = (ts.isArrowFunction(n) || ts.isFunctionExpression(n)) && ts.isCallExpression(n.parent) ? n.parent.expression : null;
    if (call && ts.isPropertyAccessExpression(call) && /^(map|flatMap|forEach)$/.test(call.name.text))
      throw new Error("This clip is drawn in a loop (one line of code makes several clips), so changing it here would change all of them. Ask the chat to change just this one.");
  }
  if (fromMediaPkg(sf, tagName(el))) return { ...c, holder: el };
  const p = jsxNode(el).parent;
  if (ts.isJsxElement(p) && tagName(p.openingElement) === "Sequence" && soleChild(p)) return { ...c, holder: p.openingElement };
  return { ...c, holder: null };
};

/** A clip inside a component that's rendered from several places: editing it here would change every copy. */
const sharedComponent = (root: string, el: JsxEl) => {
  let name: string | null = null;
  for (let n: ts.Node | undefined = el; n && !ts.isSourceFile(n) && !name; n = n.parent) {
    if (ts.isFunctionDeclaration(n) && n.name) name = n.name.text;
    else if ((ts.isArrowFunction(n) || ts.isFunctionExpression(n)) && ts.isVariableDeclaration(n.parent) && ts.isIdentifier(n.parent.name)) name = n.parent.name.text;
  }
  if (!name) return;
  const re = new RegExp(`<${name}[\\s/>]`, "g");
  const uses = srcFiles(root).reduce((k, f) => k + (readFileSync(f, "utf8").match(re)?.length ?? 0), 0);
  if (uses > 1) throw new Error(`This clip comes from <${name}>, which is used ${uses} times, so changing it here would change all of them. Ask the chat to change just this one.`);
};
const editableClip = (root: string, sf: ts.SourceFile, el: JsxEl) => {
  const c = clipOf(sf, el);
  sharedComponent(root, c.holder ?? c.media);
  return c;
};

/** `{e + n}` as source: folded into a literal or a trailing `± k`, so a computed `f(3)` becomes `f(3) + 12`. Absent `e` is 0. */
const plus = (e: ts.Expression | undefined, n: number) => {
  if (!e) return `{${n}}`;
  const lit = literalNumber(e);
  if (lit !== undefined) return `{${lit + n}}`;
  const K = ts.SyntaxKind;
  let base = e;
  let k = 0;
  if (ts.isBinaryExpression(e) && (e.operatorToken.kind === K.PlusToken || e.operatorToken.kind === K.MinusToken)) {
    const r = literalNumber(e.right);
    if (r !== undefined) [base, k] = [e.left, e.operatorToken.kind === K.PlusToken ? r : -r];
  }
  const t = k + n;
  const txt = base.getText();
  const bare =
    ts.isIdentifier(base) ||
    ts.isCallExpression(base) ||
    ts.isPropertyAccessExpression(base) ||
    ts.isElementAccessExpression(base) ||
    ts.isParenthesizedExpression(base) ||
    (ts.isBinaryExpression(base) && [K.PlusToken, K.MinusToken, K.AsteriskToken, K.SlashToken, K.PercentToken].includes(base.operatorToken.kind));
  const b = bare ? txt : `(${txt})`;
  return `{${t === 0 ? txt : t > 0 ? `${b} + ${t}` : `${b} - ${-t}`}}`;
};

/** Fade-in/out volume written by setClip, re-fitted to a new clip length. */
const refitFade = (sf: ts.SourceFile, el: JsxEl, dur: number, keep: { fadeIn?: boolean; fadeOut?: boolean } = {}): Edit | null => {
  const vol = attrExpr(el, "volume")?.getText() ?? "";
  const m = vol.match(/interpolate\(\w+, \[0, (\d+), (\d+), (\d+)\], \[0, ([\d.]+), ([\d.]+), 0\]/);
  if (!m) return null;
  // A split keeps the outer fades only; 1 frame stands in for "none" (interpolate needs increasing input).
  const fi = Math.min(keep.fadeIn === false ? 1 : Number(m[1]), dur);
  const fo = keep.fadeOut === false ? 1 : Number(m[3]) - Number(m[2]);
  const b1 = Math.max(fi, dur - fo);
  return setAttrEdit(
    sf,
    el,
    "volume",
    `{(f) => interpolate(f, [0, ${fi}, ${b1}, ${dur}], [0, ${m[4]}, ${m[4]}, 0], { extrapolateLeft: "clamp", extrapolateRight: "clamp" })}`,
  );
};

/**
 * A `volume={(f) => …}` envelope made to see the frames it saw before `by`
 * frames were cut off the clip's front (the second half of a split), so fades stay put.
 */
const shiftVolume = (sf: ts.SourceFile, el: JsxEl, by: number): Edit | null => {
  const e = attrExpr(el, "volume");
  if (!e || !by || !(ts.isArrowFunction(e) || ts.isFunctionExpression(e))) return null;
  const m = e.getText(sf).match(/^\(f\)\s*=>\s*\(([\s\S]*)\)\(\s*f\s*\+\s*(-?\d+)\s*\)$/);
  const inner = m ? m[1] : e.getText(sf);
  const total = (m ? Number(m[2]) : 0) + by;
  return setAttrEdit(sf, el, "volume", total ? `{(f) => (${inner})(f + ${total})}` : `{${inner}}`);
};

/** How one clip changes: its start moves by `fromBy`, its front loses `trimBy` frames of media, it lasts `dur`. */
type Retime = { fromBy: number; trimBy: number; dur?: number; keep?: { fadeIn?: boolean; fadeOut?: boolean }; suffix?: string };
const NOOP = (e: Edit) => !(e.start === 0 && e.end === 0 && e.text === "");

/** Edits to the media element: trim and volume. */
const mediaEdits = (sf: ts.SourceFile, c: Clip, r: Retime) => {
  const out: Edit[] = [];
  if (r.trimBy) out.push(setAttrEdit(sf, c.media, c.trimKey, plus(attrExpr(c.media, c.trimKey), Math.round(r.trimBy * c.rate))));
  const vol = (r.dur !== undefined ? refitFade(sf, c.media, r.dur, r.keep) : null) ?? (r.trimBy ? shiftVolume(sf, c.media, r.trimBy) : null);
  if (vol) out.push(vol);
  return out;
};

/** In-place edits for a clip that has a holder. */
const holderEdits = (sf: ts.SourceFile, c: Clip & { holder: JsxEl }, r: Retime) => {
  const out = mediaEdits(sf, c, r);
  if (r.fromBy) out.push(setAttrEdit(sf, c.holder, "from", plus(attrExpr(c.holder, "from"), r.fromBy)));
  if (r.dur !== undefined) out.push(setAttrEdit(sf, c.holder, "durationInFrames", `{${r.dur}}`));
  const named = [c.holder, c.media].find((x) => attrString(x, "name"));
  if (r.suffix && named) out.push(setAttrEdit(sf, named, "name", JSON.stringify(`${attrString(named, "name")}${r.suffix}`)));
  return out.filter(NOOP);
};

/** The clip as source text with `r` applied (a copy, for the second half of a split). */
const retimedText = (sf: ts.SourceFile, text: string, c: Clip, r: Retime) => {
  const node = jsxNode(c.holder ?? c.media);
  const whole = text.slice(node.getStart(sf), node.getEnd());
  if (!c.holder) {
    const s = node.getStart(sf);
    const inner = applyEdits(whole, mediaEdits(sf, c, r).filter(NOOP).map((e) => ({ ...e, start: e.start - s, end: e.end - s })));
    const attrs = `${r.fromBy ? ` from={${r.fromBy}}` : ""}${r.dur !== undefined ? ` durationInFrames={${r.dur}}` : ""}`;
    return `<Sequence${attrs} layout="none">${inner}</Sequence>`;
  }
  const copy = ts.createSourceFile("x.tsx", `<>${whole}</>`, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const at = (x: JsxEl) => findJsxAtPos(copy, 2 + x.getStart(sf) - node.getStart(sf))!;
  const cc = { ...c, holder: at(c.holder), media: at(c.media) };
  return applyEdits(copy.text, holderEdits(copy, cc, r)).slice(2, -3);
};

/** Edits that apply `r` to the clip in place (wrapping it in a <Sequence> if it has nowhere to keep its timing). */
const retimeEdits = (sf: ts.SourceFile, text: string, c: Clip, r: Retime): Edit[] => {
  if (c.holder) return holderEdits(sf, c as Clip & { holder: JsxEl }, r);
  const node = jsxNode(c.media);
  const imp = ensureImportEdit(sf, "remotion", "Sequence");
  return [{ start: node.getStart(sf), end: node.getEnd(), text: retimedText(sf, text, c, r) }, ...(imp ? [imp] : [])];
};

/** Move a clip by `move` frames, or drag its front/back edge by `trimStart`/`trimEnd` frames (positive = later). */
export const retimeClip = async (root: string, a: Target & { move?: number; trimStart?: number; trimEnd?: number }) => {
  const { file, text, sf, el } = load(root, a);
  const c = editableClip(root, sf, el);
  const len = a.endFrame - a.startFrame + 1;
  const move = Math.round(a.move ?? 0);
  const front = Math.round(a.trimStart ?? 0);
  const back = Math.round(a.trimEnd ?? 0);
  const trim = attrExpr(c.media, c.trimKey);
  const trimNow = trim ? literalNumber(trim) : 0;
  if (front < 0 && trimNow !== undefined && trimNow + front * c.rate < 0) throw new Error("The clip already starts at the beginning of its file.");
  const r: Retime = front || back ? { fromBy: move + front, trimBy: front, dur: len - front + back } : { fromBy: move, trimBy: 0 };
  if (r.dur !== undefined && r.dur < 1) throw new Error("That would leave the clip empty.");
  if (!r.fromBy && !r.trimBy && r.dur === undefined) return { changed: false };
  await writeFormatted(file, applyEdits(text, retimeEdits(sf, text, c, r)));
  return { changed: true };
};

/** Whether the timeline can move/trim/split this element here, and what to call it. */
export const clipAt = (root: string, a: Pick<Target, "file" | "line" | "col">) => {
  try {
    const { sf, el } = load(root, a);
    const c = editableClip(root, sf, el);
    return { ok: true, label: attrString(c.media, "name") ?? attrString(c.holder ?? c.media, "name") ?? `<${tagName(c.media)}>` };
  } catch (e) {
    return { ok: false, reason: (e as Error).message };
  }
};

/** Cut a clip in two at absolute timeline frame `at`: the clip is duplicated right after itself. */
export const splitClip = async (root: string, a: Target & { at: number }) => {
  const { file, text, sf, el } = load(root, a);
  const c = editableClip(root, sf, el);
  const len = a.endFrame - a.startFrame + 1;
  const cut = Math.round(a.at - a.startFrame);
  if (cut < 1 || cut >= len) throw new Error("Put the playhead inside the clip to split it.");
  const node = jsxNode(c.holder ?? c.media);
  const second = retimedText(sf, text, c, { fromBy: cut, trimBy: cut, dur: len - cut, keep: { fadeIn: false }, suffix: " (2)" });
  const indent = text.slice(text.lastIndexOf("\n", node.getStart(sf)) + 1, node.getStart(sf)).match(/^\s*/)![0];
  const edits = [
    ...retimeEdits(sf, text, c, { fromBy: 0, trimBy: 0, dur: cut, keep: { fadeOut: false } }),
    { start: node.getEnd(), end: node.getEnd(), text: `\n${indent}${second}` },
  ];
  await writeFormatted(file, applyEdits(text, edits));
  return { changed: true, at: a.at };
};

/** The public/ path of a selected media clip's `src={staticFile("…")}`. */
export const clipSource = (root: string, t: Target) => {
  const info = inspect(root, t);
  const m = info.media?.src?.match(/staticFile\(\s*["'`]([^"'`]+)["'`]\s*\)/);
  if (!info.media || !m) throw new Error("Select an audio or video clip whose src is a staticFile() path.");
  return { path: m[1], from: t.startFrame, durationInFrames: info.media.durationInFrames ?? t.endFrame - t.startFrame + 1, trimBefore: info.media.trimBefore ?? 0 };
};

export const readJsonSafe = (p: string) => {
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return null;
  }
};

// ───────────── inline text edit (double-click on the canvas) ─────────────

const norm = (s: string) => s.replace(/\s+/g, " ").trim();

type TextHit = { file: string; start: number; end: number; replacement: (next: string) => string };

/** Text candidates in `sf`: JSX text runs and string literals whose text equals `want`. */
const textHits = (file: string, sf: ts.SourceFile, want: string, within?: ts.Node): TextHit[] => {
  const hits: TextHit[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isJsxText(n) && !n.containsOnlyTriviaWhiteSpaces && norm(n.text) === want) {
      const raw = n.getText(sf);
      const lead = raw.match(/^\s*/)![0];
      const trail = raw.match(/\s*$/)![0];
      hits.push({
        file,
        start: n.getStart(sf),
        end: n.getEnd(),
        // Characters JSX text can't hold go through a string expression instead.
        replacement: (next) => {
          // JSX text can't hold a line break; it would just be a space.
          const flat = next.replace(/\s*\n\s*/g, " ");
          return lead + (/[{}<>]/.test(flat) ? `{${JSON.stringify(flat)}}` : flat) + trail;
        },
      });
    } else if ((ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) && norm(n.text) === want) {
      // Skip module paths, attribute names and style values: only text-ish literals.
      const p = n.parent;
      const isImport = ts.isImportDeclaration(p) || ts.isExternalModuleReference(p);
      const isStyleOrKey = ts.isPropertyAssignment(p) && p.name === n;
      if (!isImport && !isStyleOrKey) {
        const q = n.getText(sf)[0];
        hits.push({
          file,
          start: n.getStart(sf),
          end: n.getEnd(),
          replacement: (next) =>
            q === "`"
              ? "`" + next.replace(/[`\\$]/g, "\\$&") + "`"
              : q === "'"
                ? `'${next.replace(/\\/g, "\\\\").replace(/'/g, "\\'").replace(/\n/g, "\\n")}'`
                : JSON.stringify(next),
        });
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(within ?? sf);
  return hits;
};

const srcFiles = (root: string) => {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const f of readdirSync(d, { withFileTypes: true })) {
      if (f.name.startsWith(".") || f.name === "node_modules") continue;
      const p = join(d, f.name);
      if (f.isDirectory()) walk(p);
      else if (/\.(tsx|jsx|ts|js)$/.test(f.name)) out.push(p);
    }
  };
  walk(join(root, "src"));
  return out;
};

/**
 * Edit a block of on-screen text: first as JSX (handles one-element-per-word
 * text, see blocktext.ts), then as a single string (props, data, plain text).
 */
export type TextEditArgs = Partial<Target> & {
  oldText: string;
  newText: string;
  /** get_composition().stack: where the open <Composition> is registered. */
  compStack?: string;
  /** Answers to an earlier "which one?": line index → "file:start". */
  picks?: Record<number, string>;
};
type Candidate = { file: string; line: number; start: number; preview: string };

const resolveImport = (fromFile: string, spec: string) => {
  if (!spec.startsWith(".")) return null;
  const base = join(fromFile, "..", spec);
  for (const c of [base, `${base}.tsx`, `${base}.ts`, `${base}.jsx`, `${base}.js`, join(base, "index.tsx"), join(base, "index.ts")]) {
    if (existsSync(c) && /\.(tsx|ts|jsx|js|json)$/.test(c)) return c;
  }
  return null;
};

/**
 * Files the open composition renders: its component's file and everything that
 * imports from there (relative imports). Keeps edits away from look-alike text
 * in variants that belong to other compositions. Null if it can't be worked out.
 */
export const reachableFiles = (root: string, compStack?: string): string[] | null => {
  const m = decodeURIComponent(String(compStack || "")).match(/(src\/[^\s:()]+\.(?:tsx|ts|jsx|js)):(\d+)/);
  if (!m) return null;
  const rootFile = join(root, m[1]);
  if (!existsSync(rootFile)) return null;
  const { sf } = parse(rootFile);
  const el = findJsxAt(sf, Number(m[2]));
  if (!el) return null;
  const comp = el.attributes.properties.find((x) => ts.isJsxAttribute(x) && x.name.getText(sf) === "component");
  const ident = comp && ts.isJsxAttribute(comp) && comp.initializer && ts.isJsxExpression(comp.initializer) ? comp.initializer.expression?.getText(sf) : null;
  if (!ident) return null;
  let start: string | null = null;
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || !st.importClause) continue;
    const names = [st.importClause.name?.text, ...(st.importClause.namedBindings && ts.isNamedImports(st.importClause.namedBindings) ? st.importClause.namedBindings.elements.map((e) => e.name.text) : [])];
    if (names.includes(ident)) start = resolveImport(rootFile, (st.moduleSpecifier as ts.StringLiteral).text);
  }
  start ??= rootFile; // defined in Root itself
  const seen = new Set<string>();
  const visit = (f: string) => {
    if (seen.has(f)) return;
    seen.add(f);
    let text = "";
    try {
      text = readFileSync(f, "utf8");
    } catch {
      return;
    }
    for (const mm of text.matchAll(/(?:import|export)[^'"]*?from\s*['"]([^'"]+)['"]/g)) {
      const r = resolveImport(f, mm[1]);
      if (r) visit(r);
    }
  };
  visit(start);
  return [...seen];
};

/**
 * The open composition's own <Composition …> element in the file that
 * registers it: its defaultProps hold much of the on-screen copy. Scoped to
 * that one element, so the EN and JA versions of a video never mix.
 */
const compositionElement = (root: string, compStack?: string): { file: string; sf: ts.SourceFile; node: ts.Node } | null => {
  const m = decodeURIComponent(String(compStack || "")).match(/(src\/[^\s:()]+\.(?:tsx|ts|jsx|js)):(\d+)/);
  if (!m) return null;
  const file = join(root, m[1]);
  if (!existsSync(file)) return null;
  const { sf } = parse(file);
  const el = findJsxAt(sf, Number(m[2]));
  return el ? { file, sf, node: el } : null;
};

const candidate = (root: string, h: TextHit): Candidate => {
  const text = readFileSync(h.file, "utf8");
  const line = text.slice(0, h.start).split("\n").length;
  return { file: h.file.slice(root.length + 1), line, start: h.start, preview: text.split("\n")[line - 1].trim().slice(0, 120) };
};

const cleanLines = (s: string) =>
  s
    .split("\n")
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter(Boolean);

/** Why a piece of text can't be edited on the canvas, in words that suggest what to do. */
const notFoundMessage = (oldText: string, newText: string) => {
  const o = oldText.replace(/\s+/g, " ").trim();
  const n = newText.replace(/\s+/g, " ").trim();
  // Which words changed? If they're numbers, it's almost certainly a counter or data.
  const ow = o.split(" ");
  const nw = n.split(" ");
  const changed = ow.filter((w, i) => w !== nw[i]).join(" ") || o;
  if (/^[\d.,:%$×x+\-/]+$/.test(changed.replace(/\s/g, "")) || /\d/.test(changed) && changed.length <= 8)
    return `"${changed}" is a number the code calculates (a counter, timer or value from data), so it can't be typed over here. Ask Claude to change it.`;
  return `"${o.length > 40 ? o.slice(0, 40) + "…" : o}" is generated by code (a loop, a formula or data), not written as text anywhere, so it can't be typed over here. Ask Claude to change it.`;
};

/**
 * Edit a block of on-screen text wherever it lives:
 *  1. as JSX, including one-element-per-word text (blocktext.ts);
 *  2. as one string (a prop or data value, "Trusted\nfriend.");
 *  3. line by line, for blocks built from several strings (title + accent props).
 * Only files the open composition renders are searched when that's known.
 * When a string matches in more than one place, the caller gets the candidates
 * back (needsChoice) and resends with `picks`, so nothing is guessed.
 */
export const editAnyText = async (root: string, a: TextEditArgs) => {
  const all = srcFiles(root);
  const scope = reachableFiles(root, a.compStack)?.filter((f) => f.startsWith(join(root, "src"))) ?? null;
  const files = scope?.length ? scope : all;

  // The composition's own props (defaultProps in Root) hold much of the copy.
  const compEl = compositionElement(root, a.compStack);
  const extra = compEl && !files.includes(compEl.file) ? compEl : null;
  const scopes: Scope[] = [...files.map((file) => ({ file })), ...(extra ? [{ file: extra.file, within: extra.node }] : [])];

  const block = await editBlock(root, files, { oldText: a.oldText, newText: a.newText, preferFile: a.file, preferLine: a.line });
  if (block) return block;

  const oldLines = cleanLines(a.oldText);
  const newLines = cleanLines(a.newText);
  if (!newLines.length) throw new Error("Text can't be empty. Delete the layer instead (select it, then Delete).");
  if (oldLines.join("\n") === newLines.join("\n")) return { changed: false };

  const hitsFor = (want: string, pickKey: number) => {
    const hits = files.flatMap((f) => {
      try {
        return textHits(f, parse(f).sf, norm(want));
      } catch {
        return [];
      }
    });
    if (extra) {
      const { sf } = parse(extra.file);
      const within = findJsxAt(sf, sf.getLineAndCharacterOfPosition(extra.node.getStart(extra.sf)).line + 1);
      if (within) hits.push(...textHits(extra.file, sf, norm(want), within));
    }
    const pick = a.picks?.[pickKey];
    return pick ? hits.filter((h) => `${h.file.slice(root.length + 1)}:${h.start}` === pick) : hits;
  };

  // 2. The whole block is one string.
  const whole = hitsFor(oldLines.join(" "), -1);
  const plan: { hit: TextHit; value: string }[] = [];
  if (whole.length === 1) plan.push({ hit: whole[0], value: newLines.join("\n") });
  else if (whole.length > 1) {
    return { changed: false, needsChoice: { key: -1, text: oldLines.join(" "), candidates: whole.map((h) => candidate(root, h)) } };
  } else {
    // 3. One string per line.
    const perLine = oldLines.length === newLines.length && oldLines.every((l, i) => l === newLines[i] || hitsFor(l, i).length > 0);
    if (!perLine) {
      // Literals and props glued together (`Signed by {name}`), or CSS-uppercased:
      // edit just the changed words, if they can be pinned to one place.
      const diff = await editChangedWords(scopes, a.oldText, a.newText);
      if (diff) return { changed: true, file: diff.file.slice(root.length + 1), words: diff.words };
      throw new Error(notFoundMessage(a.oldText, a.newText));
    }
    for (let i = 0; i < oldLines.length; i++) {
      if (oldLines[i] === newLines[i]) continue;
      const hits = hitsFor(oldLines[i], i);
      if (hits.length === 0) throw new Error(notFoundMessage(oldLines[i], newLines[i]));
      if (hits.length > 1) return { changed: false, needsChoice: { key: i, text: oldLines[i], candidates: hits.map((h) => candidate(root, h)) } };
      plan.push({ hit: hits[0], value: newLines[i] });
    }
  }
  // Apply per file, last edit first so offsets stay valid.
  const byFile = new Map<string, { hit: TextHit; value: string }[]>();
  for (const p of plan) byFile.set(p.hit.file, [...(byFile.get(p.hit.file) ?? []), p]);
  for (const [file, edits] of byFile) {
    let text = readFileSync(file, "utf8");
    for (const { hit, value } of edits.sort((x, y) => y.hit.start - x.hit.start)) text = text.slice(0, hit.start) + hit.replacement(value) + text.slice(hit.end);
    await writeFormatted(file, text);
  }
  return { changed: true, file: [...byFile.keys()].map((f) => f.slice(root.length + 1)).join(", ") };
};

/**
 * Replace a piece of on-screen text in the source. Looks in the selected layer
 * first, then its file, then every file under src/, and only edits when exactly
 * one place matches (so it never guesses between two identical strings).
 */
export const editText = async (root: string, a: Partial<Target> & { oldText: string; newText: string }) => {
  const want = norm(a.oldText);
  // Keep line breaks (props like "Trusted\nfriend." use them); tidy spaces within lines.
  const next = a.newText
    .split("\n")
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join("\n");
  if (!want) throw new Error("No text to edit here.");
  if (!next) throw new Error("Text can't be empty. Delete the layer instead (select it, then Delete).");
  if (next === a.oldText.split("\n").map((l) => l.replace(/\s+/g, " ").trim()).filter(Boolean).join("\n")) return { changed: false };
  const tiers: (() => TextHit[])[] = [];
  if (a.file && a.line) {
    tiers.push(() => {
      const { sf, el } = load(root, a as Target);
      const owner = ts.isJsxOpeningElement(el) ? el.parent : el;
      return textHits(join(root, a.file!), sf, want, owner);
    });
    tiers.push(() => textHits(join(root, a.file!), parse(join(root, a.file!)).sf, want));
  }
  tiers.push(() => srcFiles(root).flatMap((f) => textHits(f, parse(f).sf, want)));
  for (const tier of tiers) {
    let hits: TextHit[] = [];
    try {
      hits = tier();
    } catch {
      continue;
    }
    if (hits.length === 1) {
      const h = hits[0];
      const text = readFileSync(h.file, "utf8");
      await writeFormatted(h.file, text.slice(0, h.start) + h.replacement(next) + text.slice(h.end));
      return { changed: true, file: h.file.slice(root.length + 1) };
    }
    if (hits.length > 1) throw new Error(`"${want}" appears ${hits.length} times in the code, so I won't guess which one. Ask Claude to change it.`);
  }
  throw new Error(`Couldn't find "${want}" as plain text in the code (it may be computed). Ask Claude to change it.`);
};
