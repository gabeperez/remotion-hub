/**
 * Edit a whole block of on-screen text in one go, even when the source splits
 * it into one element per word for animation:
 *
 *   <Interactive.Div name="Line 1">
 *     <Rise at={0}>Your</Rise> <Rise at={3}>iPhone</Rise> <Rise at={6}>knows</Rise>
 *     <br />
 *     <Rise at={9}>your</Rise> <Rise at={12}>health.</Rise>
 *   </Interactive.Div>
 *
 * The block is found by its words (what Studio shows), the old and new word
 * lists are aligned, and each word lands back in its own element:
 * - changed words are replaced in place, keeping their element and timing;
 * - an added word gets a copy of its neighbor's element, and word timings
 *   that formed an even rhythm (at={0}, {3}, {6}…) are renumbered to keep it;
 * - a removed word takes its element with it;
 * - line breaks go where the new text has them.
 * Anything the source can't express cleanly is refused with a clear message.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { parse, writeFormatted } from "./source";

type Leaf = {
  /** The text-holding node: JSX text or a string literal inside {…}. */
  node: ts.JsxText | ts.StringLiteral | ts.NoSubstitutionTemplateLiteral;
  words: string[];
  /** Element that wraps exactly this one leaf (a per-word <Rise>), if any. */
  wrapper: ts.JsxElement | null;
};
type Piece = { kind: "leaf"; leaf: Leaf } | { kind: "br"; node: ts.Node } | { kind: "space" } | { kind: "opaque"; node: ts.Node };

const words = (s: string) => s.split(/\s+/).filter(Boolean);

/** JSX text as the browser shows it: lines trimmed, joined by single spaces. */
const jsxTextValue = (n: ts.JsxText) =>
  n.text
    .split("\n")
    .map((l, i, a) => (i === 0 ? l.replace(/\s+$/, a.length > 1 ? "" : "$&") : l.trim()))
    .join(" ");

/** Flatten a JSX element's children into leaves, breaks and spaces, in order. */
const flatten = (el: ts.JsxElement, sf: ts.SourceFile, depth = 0): { pieces: Piece[]; ok: boolean } => {
  const pieces: Piece[] = [];
  let ok = true;
  for (const c of el.children) {
    if (ts.isJsxText(c)) {
      if (c.containsOnlyTriviaWhiteSpaces || !c.text.trim()) {
        // Whitespace with a newline disappears in JSX; without one it's a space.
        if (!c.text.includes("\n") && c.text.length) pieces.push({ kind: "space" });
        continue;
      }
      pieces.push({ kind: "leaf", leaf: { node: c, words: words(jsxTextValue(c)), wrapper: null } });
    } else if (ts.isJsxExpression(c)) {
      const e = c.expression;
      if (!e) continue; // {/* comment */}
      if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) {
        if (!e.text.trim()) pieces.push({ kind: "space" });
        else pieces.push({ kind: "leaf", leaf: { node: e, words: words(e.text), wrapper: null } });
      } else {
        pieces.push({ kind: "opaque", node: c });
        ok = false;
      }
    } else if (ts.isJsxSelfClosingElement(c)) {
      if (c.tagName.getText(sf) === "br") pieces.push({ kind: "br", node: c });
      else pieces.push({ kind: "opaque", node: c }); // an icon, an image: fine for 1:1 edits
    } else if (ts.isJsxElement(c)) {
      const inner = depth < 6 ? flatten(c, sf, depth + 1) : { pieces: [], ok: false };
      const leaves = inner.pieces.filter((p) => p.kind === "leaf");
      if (inner.ok && leaves.length === 1 && inner.pieces.every((p) => p.kind === "leaf" || p.kind === "space")) {
        // A word (or phrase) wrapper like <Rise at={3}>iPhone</Rise>.
        const leaf = (leaves[0] as { leaf: Leaf }).leaf;
        pieces.push({ kind: "leaf", leaf: { ...leaf, wrapper: leaf.wrapper ?? c } });
      } else {
        pieces.push(...inner.pieces);
        ok &&= inner.ok && !inner.pieces.some((p) => p.kind === "br"); // nested breaks can't be moved
        if (!inner.pieces.some((p) => p.kind === "leaf")) ok = false;
      }
    } else if (ts.isJsxFragment(c)) {
      pieces.push({ kind: "opaque", node: c });
      ok = false;
    }
  }
  return { pieces, ok };
};

/** Words + "\n" line breaks, as the viewer reads them. */
const tokensOf = (pieces: Piece[]) => {
  const out: string[] = [];
  for (const p of pieces) {
    if (p.kind === "leaf") out.push(...p.leaf.words);
    else if (p.kind === "br" && out.length && out.at(-1) !== "\n") out.push("\n");
  }
  while (out.at(-1) === "\n") out.pop();
  return out;
};
export const tokensOfText = (s: string) => {
  const out: string[] = [];
  for (const [i, line] of s.split("\n").entries()) {
    const w = words(line);
    if (i > 0 && w.length && out.length && out.at(-1) !== "\n") out.push("\n");
    out.push(...w);
  }
  return out;
};
const sameWords = (a: string[], b: string[]) => {
  const x = a.filter((t) => t !== "\n");
  const y = b.filter((t) => t !== "\n");
  return x.length === y.length && x.every((w, i) => w === y[i]);
};

/** Word alignment (edit distance): pairs of [oldIndex | null, newIndex | null]. */
const align = (a: string[], b: string[]) => {
  const n = a.length;
  const m = b.length;
  const d = Array.from({ length: n + 1 }, (_, i) => Array.from({ length: m + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
  for (let i = 1; i <= n; i++)
    for (let j = 1; j <= m; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  const pairs: [number | null, number | null][] = [];
  for (let i = n, j = m; i > 0 || j > 0; ) {
    if (i > 0 && j > 0 && d[i][j] === d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)) pairs.push([--i, --j]);
    else if (j > 0 && d[i][j] === d[i][j - 1] + 1) pairs.push([null, --j]);
    else pairs.push([--i, null]);
  }
  return pairs.reverse();
};

const escapeJsxText = (s: string) => (/[{}<>]/.test(s) ? `{${JSON.stringify(s)}}` : s);
const literal = (node: ts.StringLiteral | ts.NoSubstitutionTemplateLiteral, sf: ts.SourceFile, value: string) => {
  const q = node.getText(sf)[0];
  if (q === "`") return "`" + value.replace(/[`\\$]/g, "\\$&") + "`";
  if (q === "'") return `'${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
  return JSON.stringify(value);
};

/** Source for a leaf holding `value` (keeping JSX text's surrounding whitespace). */
const leafSource = (leaf: Leaf, sf: ts.SourceFile, value: string) => {
  const n = leaf.node;
  if (ts.isJsxText(n)) {
    const raw = n.getFullText(sf);
    return raw.match(/^\s*/)![0] + escapeJsxText(value) + raw.match(/\s*$/)![0];
  }
  return literal(n, sf, value);
};

/** A per-word wrapper's source with its word swapped (and a timing attribute set). */
const wrapperSource = (leaf: Leaf, sf: ts.SourceFile, text: string, value: string, timing?: { attr: string; value: number }) => {
  const w = leaf.wrapper!;
  const start = w.getStart(sf);
  let out = text.slice(start, leaf.node.getFullStart()) + leafSource(leaf, sf, value) + text.slice(leaf.node.getEnd(), w.getEnd());
  if (timing) {
    out = out.replace(new RegExp(`(\\b${timing.attr}=\\{)\\s*-?[\\d.]+\\s*(\\})`), `$1${timing.value}$2`);
  }
  return out;
};

/** A numeric-literal attribute on every wrapper that steps evenly (at={0},{3},{6}…). */
const rhythm = (leaves: Leaf[], sf: ts.SourceFile) => {
  if (leaves.length < 2 || leaves.some((l) => !l.wrapper)) return null;
  const numAttrs = (l: Leaf) => {
    const m = new Map<string, number>();
    for (const a of l.wrapper!.openingElement.attributes.properties) {
      if (ts.isJsxAttribute(a) && a.initializer && ts.isJsxExpression(a.initializer) && a.initializer.expression) {
        const e = a.initializer.expression;
        const v = ts.isNumericLiteral(e) ? +e.text : ts.isPrefixUnaryExpression(e) && ts.isNumericLiteral(e.operand) ? -+e.operand.text : NaN;
        if (!Number.isNaN(v)) m.set(a.name.getText(sf), v);
      }
    }
    return m;
  };
  const maps = leaves.map(numAttrs);
  for (const attr of maps[0].keys()) {
    const vals = maps.map((m) => m.get(attr));
    if (vals.some((v) => v === undefined)) continue;
    const step = vals[1]! - vals[0]!;
    if (step > 0 && vals.every((v, i) => i === 0 || Math.abs(v! - vals[i - 1]! - step) < 1e-9)) return { attr, first: vals[0]!, step };
  }
  // Uneven timings: new words follow their neighbor by the typical gap.
  for (const attr of maps[0].keys()) {
    const vals = maps.map((m) => m.get(attr));
    if (vals.some((v) => v === undefined)) continue;
    const gaps = vals.slice(1).map((v, i) => v! - vals[i]!).filter((g) => g > 0).sort((a, b) => a - b);
    if (gaps.length) return { attr, first: vals[0]!, step: gaps[Math.floor(gaps.length / 2)], uneven: true as const };
  }
  return null;
};

type Found = { file: string; text: string; sf: ts.SourceFile; el: ts.JsxElement; pieces: Piece[]; ok: boolean };

/** The innermost JSX element whose words are exactly `want` (ignoring line breaks). */
const findBlocks = (file: string, want: string[]): Found[] => {
  const { text, sf } = parse(file);
  const found: Found[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isJsxElement(n)) {
      const f = flatten(n, sf);
      const leaves = f.pieces.filter((p) => p.kind === "leaf");
      if (leaves.length && sameWords(tokensOf(f.pieces), want)) {
        // Keep only the innermost match (a parent with the same words is the same block).
        for (let i = found.length - 1; i >= 0; i--) {
          const o = found[i].el;
          if (o.getStart(sf) <= n.getStart(sf) && o.getEnd() >= n.getEnd()) found.splice(i, 1);
        }
        found.push({ file, text, sf, el: n, ...f });
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return found;
};

export const editBlock = async (
  root: string,
  files: string[],
  a: { oldText: string; newText: string; preferFile?: string; preferLine?: number },
): Promise<{ changed: boolean; file?: string; words?: number } | null> => {
  const oldTok = tokensOfText(a.oldText);
  const newTok = tokensOfText(a.newText);
  if (!oldTok.length) throw new Error("No text to edit here.");
  if (!newTok.some((t) => t !== "\n")) throw new Error("Text can't be empty. Delete the layer instead (select it, then Delete).");
  if (oldTok.join(" ") === newTok.join(" ")) return { changed: false };

  // Search the selected file first, then everything.
  const order = a.preferFile ? [join(root, a.preferFile), ...files.filter((f) => f !== join(root, a.preferFile!))] : files;
  let hits: Found[] = [];
  for (const f of order) {
    try {
      hits.push(...findBlocks(f, oldTok));
    } catch {
      /* unparsable file */
    }
    if (a.preferFile && f === order[0] && hits.length) break;
  }
  if (hits.length > 1 && a.preferLine) {
    const near = hits.filter((h) => h.file === join(root, a.preferFile!));
    near.sort((x, y) => Math.abs(x.sf.getLineAndCharacterOfPosition(x.el.getStart(x.sf)).line + 1 - a.preferLine!) - Math.abs(y.sf.getLineAndCharacterOfPosition(y.el.getStart(y.sf)).line + 1 - a.preferLine!));
    if (near.length) hits = [near[0]];
  }
  if (hits.length === 0) return null; // not JSX words: the caller tries string/data text
  if (hits.length > 1) throw new Error(`This text appears ${hits.length} times in the code, so I won't guess which one. Ask Claude to change it.`);

  const { file, text, sf, pieces, ok } = hits[0];
  const leaves = pieces.filter((p): p is { kind: "leaf"; leaf: Leaf } => p.kind === "leaf").map((p) => p.leaf);
  const oldWords = leaves.flatMap((l, li) => l.words.map((w) => ({ w, li })));
  const newLines = newTok.join(" ").split(/ ?\n ?/).map(words);
  const newWords = newLines.flat();
  // Words per line, before (as the source breaks them) and after.
  const lineCounts = (tok: string[]) => tok.join(" ").split(/ ?\n ?/).map((l) => words(l).length).join(",");
  const breaksChanged = lineCounts(tokensOf(pieces)) !== lineCounts(newTok);

  // Assign every new word to an old leaf, or to a new copy of one.
  const perWord = leaves.length > 1 && leaves.every((l) => l.wrapper && l.words.length === 1);
  const assigned: { leaf: number; clone: boolean }[] = [];
  let prevLeaf = -1;
  const pairs = align(
    oldWords.map((o) => o.w),
    newWords,
  );
  const nextOldLeaf = (k: number) => pairs.slice(k).find(([o]) => o !== null)?.[0];
  pairs.forEach(([o, n], k) => {
    if (n === null) return;
    if (o !== null) {
      assigned[n] = { leaf: oldWords[o].li, clone: false };
      prevLeaf = oldWords[o].li;
    } else if (perWord) {
      assigned[n] = { leaf: prevLeaf >= 0 ? prevLeaf : 0, clone: true };
    } else {
      const nxt = nextOldLeaf(k);
      const li = prevLeaf >= 0 ? prevLeaf : nxt !== undefined && nxt !== null ? oldWords[nxt].li : 0;
      assigned[n] = { leaf: li, clone: false };
      prevLeaf = li;
    }
  });
  const used = new Set(assigned.filter((x) => !x.clone).map((x) => x.leaf));
  const structural = breaksChanged || assigned.some((x) => x.clone) || leaves.some((_, i) => !used.has(i));

  let out: string;
  if (!structural) {
    // Words changed in place: rewrite each leaf's text, nothing else moves.
    const byLeaf = leaves.map(() => [] as string[]);
    newWords.forEach((w, i) => byLeaf[assigned[i].leaf].push(w));
    const edits = leaves
      .map((l, i) => ({ l, value: byLeaf[i].join(" ") }))
      .filter(({ l, value }) => value !== l.words.join(" "))
      .map(({ l, value }) => ({ start: ts.isJsxText(l.node) ? l.node.getFullStart() : l.node.getStart(sf), end: l.node.getEnd(), text: leafSource(l, sf, value) }));
    out = edits.sort((x, y) => y.start - x.start).reduce((t, e) => t.slice(0, e.start) + e.text + t.slice(e.end), text);
  } else {
    if (!ok || pieces.some((p) => p.kind === "opaque")) {
      throw new Error("This text is built from pieces I can't rearrange safely. Change words one for one, or ask Claude.");
    }
    // Rebuild the block's children: words in their (possibly cloned) elements,
    // spaces between them, <br /> between lines.
    const r = perWord ? rhythm(leaves, sf) : null;
    const lastWrapped = new Map<number, number>();
    let wi = 0;
    const lineSrc = newLines.map((line) => {
      if (perWord) {
        return line
          .map((w) => {
            const { leaf, clone } = assigned[wi];
            const i = wi++;
            // Even rhythm: renumber everything; uneven: keep old values, new words follow their neighbor.
            let timing: { attr: string; value: number } | undefined;
            if (r && !("uneven" in r)) timing = { attr: r.attr, value: +(r.first + i * r.step).toFixed(3) };
            else if (r && clone) timing = { attr: r.attr, value: +((lastWrapped.get(leaf) ?? 0) + r.step).toFixed(3) };
            const src = wrapperSource(leaves[leaf], sf, text, w, timing);
            const m = src.match(r ? new RegExp(`\\b${r.attr}=\\{\\s*(-?[\\d.]+)`) : /$^/);
            if (m) lastWrapped.set(leaf, +m[1]);
            return src;
          })
          .join(" ");
      }
      // Mixed leaves: each leaf keeps its own words, joined.
      const groups: { leaf: number; ws: string[] }[] = [];
      for (const w of line) {
        const { leaf } = assigned[wi++];
        if (groups.at(-1)?.leaf === leaf) groups.at(-1)!.ws.push(w);
        else groups.push({ leaf, ws: [w] });
      }
      return groups
        .map(({ leaf, ws }) => {
          const l = leaves[leaf];
          const value = ws.join(" ");
          if (l.wrapper) return wrapperSource(l, sf, text, value);
          return ts.isJsxText(l.node) ? escapeJsxText(value) : `{${literal(l.node, sf, value)}}`;
        })
        .join(" ");
    });
    const first = pieces.find((p) => p.kind !== "space")!;
    const last = [...pieces].reverse().find((p) => p.kind !== "space")!;
    const startOf = (p: Piece) =>
      p.kind === "leaf" ? (p.leaf.wrapper ? p.leaf.wrapper.getStart(sf) : ts.isJsxText(p.leaf.node) ? p.leaf.node.getStart(sf) : p.leaf.node.parent.getStart(sf)) : (p as { node: ts.Node }).node.getStart(sf);
    const endOf = (p: Piece) => {
      if (p.kind !== "leaf") return (p as { node: ts.Node }).node.getEnd();
      if (p.leaf.wrapper) return p.leaf.wrapper.getEnd();
      if (ts.isJsxText(p.leaf.node)) return p.leaf.node.getStart(sf) + p.leaf.node.getText(sf).trimEnd().length;
      return p.leaf.node.parent.getEnd();
    };
    const s = startOf(first);
    const e = endOf(last);
    // Match the block's own indentation (files that aren't Prettier-formatted keep it as written).
    const indent = text.slice(text.lastIndexOf("\n", s - 1) + 1, s).match(/^\s*/)![0];
    out = text.slice(0, s) + lineSrc.join(`\n${indent}<br />\n${indent}`) + text.slice(e);
  }
  await writeFormatted(file, out);
  // Sanity: the file must still parse and the block must now read as the new text.
  const check = findBlocks(file, newTok);
  if (!check.length) {
    writeFileSync(file, text);
    throw new Error("That edit didn't come out right, so I put the file back. Ask Claude to change it.");
  }
  return { changed: true, file: file.slice(root.length + 1), words: newWords.length };
};

