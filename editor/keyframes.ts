/**
 * Keyframe model for animation presets. Reads a style value that is either a
 * literal or an inline `interpolate(frame, [..], [..], { easing })` call with
 * literal arrays (the shape Studio can edit), merges preset keyframes into it,
 * and writes it back in that same editable shape.
 */
import ts from "typescript";
import { literalNumber } from "./source";

export type Prop = "opacity" | "scale" | "translate" | "rotate";
/** Values as number vectors: opacity/scale [n], rotate [deg], translate [x, y] px. */
type Vec = number[];
export type Key = { f: number; v: Vec; ease: string }; // ease = easing of the segment ENDING at this key

export const LINEAR = "Easing.linear";
export const OUT = "Easing.bezier(0.16, 1, 0.3, 1)";
export const IN = "Easing.bezier(0.7, 0, 0.84, 0)";
export const IN_OUT = "Easing.bezier(0.65, 0, 0.35, 1)";
export const POP = "Easing.bezier(0.34, 1.56, 0.64, 1)";
export const POP_OUT = "Easing.bezier(0.36, 0, 0.66, -0.56)";

const DEFAULTS: Record<Prop, Vec> = { opacity: [1], scale: [1], translate: [0, 0], rotate: [0] };

const parseValue = (prop: Prop, e: ts.Expression): Vec | null => {
  const n = literalNumber(e);
  if (n !== undefined) return prop === "translate" ? [n, 0] : [n];
  if (!ts.isStringLiteral(e) && !ts.isNoSubstitutionTemplateLiteral(e)) return null;
  const s = e.text.trim();
  if (prop === "translate") {
    const m = s.match(/^(-?[\d.]+)px(?:\s+(-?[\d.]+)px)?$/);
    return m ? [Number(m[1]), Number(m[2] ?? 0)] : s === "0" ? [0, 0] : null;
  }
  if (prop === "rotate") {
    const m = s.match(/^(-?[\d.]+)deg$/);
    return m ? [Number(m[1])] : null;
  }
  const m = s.match(/^-?[\d.]+$/);
  return m ? [Number(s)] : null;
};

const fmt = (x: number) => String(Math.round(x * 100) / 100);
export const valueText = (prop: Prop, v: Vec) =>
  prop === "translate" ? `"${fmt(v[0])}px ${fmt(v[1])}px"` : prop === "rotate" ? `"${fmt(v[0])}deg"` : fmt(v[0]);

export type Track =
  | { kind: "none"; rest: Vec }
  | { kind: "literal"; rest: Vec }
  | { kind: "keys"; keys: Key[] }
  | { kind: "computed"; reason: string };

/** Understand the current value of a style prop. */
export const readTrack = (prop: Prop, e: ts.Expression | undefined, frameVar = "frame"): Track => {
  if (!e) return { kind: "none", rest: DEFAULTS[prop] };
  const lit = parseValue(prop, e);
  if (lit) return { kind: "literal", rest: lit };
  if (
    ts.isCallExpression(e) &&
    e.expression.getText() === "interpolate" &&
    e.arguments.length >= 3 &&
    e.arguments[0].getText() === frameVar &&
    ts.isArrayLiteralExpression(e.arguments[1]) &&
    ts.isArrayLiteralExpression(e.arguments[2])
  ) {
    const ins = e.arguments[1].elements.map((x) => literalNumber(x));
    const outs = e.arguments[2].elements.map((x) => parseValue(prop, x));
    if (ins.some((x) => x === undefined) || outs.some((x) => !x) || ins.length !== outs.length) {
      return { kind: "computed", reason: `${prop} keyframes use expressions` };
    }
    let eases: string[] = Array(ins.length - 1).fill(LINEAR);
    const opts = e.arguments[3];
    if (opts && ts.isObjectLiteralExpression(opts)) {
      const ep = opts.properties.find((p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && p.name.getText() === "easing");
      if (ep) {
        eases = ts.isArrayLiteralExpression(ep.initializer)
          ? ep.initializer.elements.map((x) => x.getText())
          : Array(ins.length - 1).fill(ep.initializer.getText());
      }
    }
    return {
      kind: "keys",
      keys: ins.map((f, i) => ({ f: f!, v: outs[i]!, ease: i === 0 ? LINEAR : (eases[i - 1] ?? LINEAR) })),
    };
  }
  return { kind: "computed", reason: `${prop} is computed in code` };
};

/** Linear value of a track at frame f (easing ignored; used for rest values at boundaries). */
export const valueAt = (t: Track, f: number): Vec => {
  if (t.kind === "none" || t.kind === "literal") return t.rest;
  if (t.kind === "computed") return [];
  const k = t.keys;
  if (f <= k[0].f) return k[0].v;
  if (f >= k[k.length - 1].f) return k[k.length - 1].v;
  const i = k.findIndex((x) => x.f >= f);
  const a = k[i - 1];
  const b = k[i];
  const p = (f - a.f) / (b.f - a.f);
  return a.v.map((x, j) => x + (b.v[j] - x) * p);
};

/** Replace keys inside [from, to] with `add`, keeping everything outside. */
export const mergeKeys = (t: Track, add: Key[]): Key[] => {
  const from = add[0].f;
  const to = add[add.length - 1].f;
  const base: Key[] =
    t.kind === "keys" ? t.keys : t.kind === "none" || t.kind === "literal" ? [] : [];
  const rest = t.kind === "none" || t.kind === "literal" ? t.rest : null;
  const kept = base.filter((k) => k.f < from || k.f > to);
  // The segment that ends at the first added key belongs to the animation
  // before it: keep that segment's easing (the replaced key's, or the one it splits).
  const same = base.find((k) => k.f === from);
  const split = base.find((k) => k.f > from);
  const inherited = same?.ease ?? split?.ease;
  if (inherited && kept.some((k) => k.f < from)) add = [{ ...add[0], ease: inherited }, ...add.slice(1)];
  const out = [...kept, ...add].sort((a, b) => a.f - b.f);
  // A literal/unset value had no keys: hold the rest value around the preset.
  if (rest && out[0].f > 0 && add[0].f !== out[0].f) out.unshift({ f: 0, v: rest, ease: LINEAR });
  // Dedupe identical frames (keep the preset's).
  return out.filter((k, i) => i === out.length - 1 || k.f !== out[i + 1].f || add.includes(k));
};

export const trackText = (prop: Prop, keys: Key[], frameVar = "frame") => {
  if (keys.length === 1) return valueText(prop, keys[0].v);
  const ins = keys.map((k) => fmt(k.f)).join(", ");
  const outs = keys.map((k) => valueText(prop, k.v)).join(", ");
  const eases = keys.slice(1).map((k) => k.ease);
  const easing = eases.every((e) => e === eases[0]) ? eases[0] : `[${eases.join(", ")}]`;
  return `interpolate(${frameVar}, [${ins}], [${outs}], { easing: ${easing}, extrapolateLeft: "clamp", extrapolateRight: "clamp" })`;
};

// ───────────── presets ─────────────

type Step = { t: number; v: (r: Vec) => Vec; ease?: string };
type PresetDef = { label: string; props: Partial<Record<Prop, Step[]>> };

const add = (dx: number, dy: number) => (r: Vec) => [r[0] + dx, r[1] + dy];
const mul = (k: number) => (r: Vec) => [r[0] * k];
const plus = (k: number) => (r: Vec) => [r[0] + k];
const zero = () => [0];
const same = (r: Vec) => r;

export const IN_PRESETS: Record<string, PresetDef> = {
  fade: { label: "Fade", props: { opacity: [{ t: 0, v: zero }, { t: 1, v: same, ease: OUT }] } },
  pop: {
    label: "Pop",
    props: {
      scale: [{ t: 0, v: zero }, { t: 1, v: same, ease: POP }],
      opacity: [{ t: 0, v: zero }, { t: 0.35, v: same }],
    },
  },
  "slide-up": {
    label: "Slide up",
    props: {
      translate: [{ t: 0, v: add(0, 90) }, { t: 1, v: same, ease: OUT }],
      opacity: [{ t: 0, v: zero }, { t: 0.5, v: same }],
    },
  },
  "slide-down": {
    label: "Slide down",
    props: {
      translate: [{ t: 0, v: add(0, -90) }, { t: 1, v: same, ease: OUT }],
      opacity: [{ t: 0, v: zero }, { t: 0.5, v: same }],
    },
  },
  "slide-left": {
    label: "Slide left",
    props: {
      translate: [{ t: 0, v: add(160, 0) }, { t: 1, v: same, ease: OUT }],
      opacity: [{ t: 0, v: zero }, { t: 0.5, v: same }],
    },
  },
  "slide-right": {
    label: "Slide right",
    props: {
      translate: [{ t: 0, v: add(-160, 0) }, { t: 1, v: same, ease: OUT }],
      opacity: [{ t: 0, v: zero }, { t: 0.5, v: same }],
    },
  },
  zoom: {
    label: "Zoom in",
    props: {
      scale: [{ t: 0, v: mul(1.35) }, { t: 1, v: same, ease: OUT }],
      opacity: [{ t: 0, v: zero }, { t: 0.5, v: same }],
    },
  },
  drop: {
    label: "Drop",
    props: {
      translate: [{ t: 0, v: add(0, -500) }, { t: 1, v: same, ease: POP }],
      opacity: [{ t: 0, v: zero }, { t: 0.1, v: same }],
    },
  },
  spin: {
    label: "Spin",
    props: {
      rotate: [{ t: 0, v: plus(-180) }, { t: 1, v: same, ease: OUT }],
      scale: [{ t: 0, v: zero }, { t: 1, v: same, ease: OUT }],
    },
  },
};

const OUT_LABELS: Record<string, string> = {
  "slide-up": "Slide down",
  "slide-down": "Slide up",
  "slide-left": "Slide right",
  "slide-right": "Slide left",
  zoom: "Zoom out",
  drop: "Fly up",
};

/** Out presets mirror In presets in time, easing in instead of out. */
export const OUT_PRESETS: Record<string, PresetDef> = Object.fromEntries(
  Object.entries(IN_PRESETS).map(([id, def]) => [
    id,
    {
      label: OUT_LABELS[id] ?? def.label,
      props: Object.fromEntries(
        Object.entries(def.props).map(([prop, steps]) => [
          prop,
          [...steps!]
            .reverse()
            .map((s, i, arr) => ({ t: 1 - s.t, v: s.v, ease: i === 0 ? undefined : arr[i - 1].ease === POP ? POP_OUT : arr[i - 1].ease ? IN : undefined })),
        ]),
      ),
    },
  ]),
);

export const LOOP_PRESETS: Record<string, { label: string; prop: Prop; period: number; values: ((r: Vec) => Vec)[]; ease: string }> = {
  pulse: { label: "Pulse", prop: "scale", period: 15, values: [same, mul(1.06)], ease: IN_OUT },
  float: { label: "Float", prop: "translate", period: 30, values: [same, add(0, -16)], ease: IN_OUT },
  wiggle: { label: "Wiggle", prop: "rotate", period: 8, values: [plus(-4), plus(4)], ease: IN_OUT },
  flash: { label: "Flash", prop: "opacity", period: 12, values: [same, mul(0.3)], ease: LINEAR },
  spin: { label: "Spin", prop: "rotate", period: 60, values: [], ease: LINEAR },
};

/** Keys for an In/Out preset over [from, to], relative to the rest value `rest(prop)`. */
export const presetKeys = (def: PresetDef, from: number, to: number, rest: (p: Prop) => Vec) => {
  const out: Partial<Record<Prop, Key[]>> = {};
  for (const [prop, steps] of Object.entries(def.props) as [Prop, Step[]][]) {
    const r = rest(prop);
    out[prop] = steps.map((s) => ({ f: Math.round(from + (to - from) * s.t), v: s.v(r), ease: s.ease ?? LINEAR }));
  }
  return out;
};

export const loopKeys = (id: string, from: number, to: number, r: Vec): Key[] => {
  const d = LOOP_PRESETS[id];
  // Short ranges still get at least one full swing.
  const period = Math.max(2, Math.min(d.period, Math.floor((to - from) / 2)));
  if (id === "spin") return [{ f: from, v: r, ease: LINEAR }, { f: to, v: [r[0] + (360 * (to - from)) / d.period], ease: LINEAR }];
  const keys: Key[] = [];
  let i = 0;
  for (let f = from; f <= to; f += period, i++) keys.push({ f, v: d.values[i % d.values.length](r), ease: i === 0 ? LINEAR : d.ease });
  if (keys[keys.length - 1].f !== to) keys.push({ f: to, v: r, ease: d.ease });
  return keys;
};
