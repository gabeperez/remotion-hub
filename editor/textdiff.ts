/**
 * Edit on-screen text that isn't one literal string in the code, by editing
 * only what changed.
 *
 * Most "computed" text is really literals and props glued together:
 * `Signed by {name} ✓`, `{n} {label}`, "Alex ›". The old and new text are
 * diffed word by word; the changed words (plus as few neighbors as needed to
 * be unique) are found inside ONE string literal or JSX text run in scope and
 * replaced there. If that can't be pinned to exactly one place, nothing is
 * written. Text that is uppercased by CSS (text-transform) matches its
 * mixed-case source, and the edit keeps the source's casing.
 */
import { readFileSync } from "node:fs";
import ts from "typescript";
import { parse, writeFormatted } from "./source";

export type Scope = { file: string; within?: ts.Node };

type Piece = { file: string; start: number; end: number; text: string; encode: (next: string) => string };

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
const decode = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e: string) =>
    e[0] === "#" ? String.fromCodePoint(e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : (ENTITIES[e] ?? m),
  );

/** Every piece of literal text in scope: JSX text runs and text-like string literals. */
const piecesIn = (scope: Scope): Piece[] => {
  let sf: ts.SourceFile;
  try {
    sf = parse(scope.file).sf;
  } catch {
    return [];
  }
  const root = scope.within ? findSame(sf, scope.within) : sf;
  const out: Piece[] = [];
  // Strings that feed code, not the screen: call arguments (random("a"),
  // interpolate, t()), style objects, object keys.
  const codeContext = (n: ts.Node) => {
    for (let p = n.parent; p && !ts.isSourceFile(p); p = p.parent) {
      if (ts.isCallExpression(p) && p.arguments.some((a) => a.pos <= n.pos && a.end >= n.end)) return true;
      if (ts.isJsxAttribute(p) && p.name.getText(sf) === "style") return true;
      // {…} as an attribute value keeps climbing (to catch style={{…}}); as a child it's on-screen text.
      if (ts.isJsxExpression(p) && ts.isJsxAttribute(p.parent)) continue;
      if (ts.isJsxExpression(p) || ts.isJsxElement(p) || ts.isJsxSelfClosingElement(p)) return false;
    }
    return false;
  };
  const visit = (n: ts.Node) => {
    if (ts.isJsxText(n) && !n.containsOnlyTriviaWhiteSpaces && n.text.trim()) {
      const raw = n.getText(sf);
      const lead = raw.match(/^\s*/)![0];
      const trail = raw.match(/\s*$/)![0];
      out.push({
        file: scope.file,
        start: n.getStart(sf),
        end: n.getEnd(),
        text: decode(raw).replace(/\s+/g, " ").trim(),
        encode: (next) => lead + (/[{}<>]/.test(next) ? `{${JSON.stringify(next)}}` : next) + trail,
      });
    } else if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) {
      const p = n.parent;
      const skip =
        ts.isImportDeclaration(p) || ts.isExportDeclaration(p) || ts.isExternalModuleReference(p) ||
        (ts.isPropertyAssignment(p) && p.name === n) || ts.isJsxAttribute(p) && ["className", "src", "href", "id", "name", "key"].includes(p.name.getText(sf)) ||
        ts.isCallExpression(p) && /^(require|staticFile|import)$/.test(p.expression.getText(sf));
      if (!skip && !codeContext(n) && /[\p{L}\p{N}]/u.test(n.text)) {
        const q = n.getText(sf)[0];
        out.push({
          file: scope.file,
          start: n.getStart(sf),
          end: n.getEnd(),
          text: n.text,
          encode: (next) =>
            q === "`"
              ? "`" + next.replace(/[`\\$]/g, "\\$&") + "`"
              : q === "'"
                ? `'${next.replace(/\\/g, "\\\\").replace(/'/g, "\\'").replace(/\n/g, "\\n")}'`
                : JSON.stringify(next),
        });
      }
    } else if (ts.isTemplateExpression(n) && !codeContext(n)) {
      // `Signed by ${name}`: the literal head/middle/tail parts are editable.
      for (const part of [n.head, ...n.templateSpans.map((s) => s.literal)]) {
        if (!/[\p{L}\p{N}]/u.test(part.text)) continue;
        const rawStart = part.getStart(sf) + 1; // after ` or }
        const rawEnd = part.getEnd() - (ts.isTemplateTail(part) ? 1 : 2); // before ` or ${
        out.push({
          file: scope.file,
          start: rawStart,
          end: rawEnd,
          text: part.text,
          encode: (next) => next.replace(/[`\\]|\$\{/g, (m) => `\\${m}`),
        });
      }
    }
    ts.forEachChild(n, visit);
  };
  if (root) visit(root);
  return out;
};

/** A node from an earlier parse of the same file, found again by position. */
const findSame = (sf: ts.SourceFile, node: ts.Node): ts.Node | null => {
  let found: ts.Node | null = null;
  const visit = (n: ts.Node) => {
    if (found) return;
    if (n.pos === node.pos && n.end === node.end && n.kind === node.kind) found = n;
    else if (n.pos <= node.pos && n.end >= node.end) ts.forEachChild(n, visit);
  };
  visit(sf);
  return found;
};

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Words separated by any whitespace, not inside a longer word. */
const phrase = (words: string[], flags: string) =>
  new RegExp(`(?<![\\p{L}\\p{N}])${words.map(esc).join("\\s+")}(?![\\p{L}\\p{N}])`, `gu${flags}`);

/** New words in the casing of the source words they replace (for text-transform: uppercase). */
const matchCase = (source: string, next: string[]) => {
  const src = source.split(/\s+/);
  const style = (w: string) => (w === w.toUpperCase() && w !== w.toLowerCase() ? "upper" : w === w.toLowerCase() ? "lower" : /^\p{Lu}/u.test(w) ? "title" : "keep");
  return next.map((w, i) => {
    const s = style(src[Math.min(i, src.length - 1)] ?? "");
    return s === "upper" ? w.toUpperCase() : s === "lower" ? w.toLowerCase() : s === "title" ? w[0].toUpperCase() + w.slice(1).toLowerCase() : w;
  });
};

type Plan = { piece: Piece; next: string };

const flat = (s: string) => s.replace(/\s+/g, " ").trim();

/**
 * Find `oldWords` in exactly one piece, as one occurrence. A piece only counts
 * if ALL of its text is part of the on-screen block: it must be a piece OF
 * what's shown, not a longer string that happens to contain the same word
 * (the avatar letter "A" is not the "A" in "A 14-page PDF").
 */
const locate = (pieces: Piece[], block: string, oldWords: string[], newWords: string[], caseless: boolean): Plan[] | "none" | "many" => {
  const re = phrase(oldWords, caseless ? "i" : "");
  const shown = caseless ? flat(block).toLowerCase() : flat(block);
  const plans: Plan[] = [];
  for (const piece of pieces) {
    const own = caseless ? flat(piece.text).toLowerCase() : flat(piece.text);
    if (!own || !shown.includes(own)) continue;
    const matches = [...piece.text.matchAll(re)];
    for (const m of matches) {
      const repl = caseless ? matchCase(m[0], newWords).join(" ") : newWords.join(" ");
      plans.push({ piece, next: piece.text.slice(0, m.index!) + repl + piece.text.slice(m.index! + m[0].length) });
    }
  }
  return plans.length === 0 ? "none" : plans.length > 1 ? "many" : plans;
};

/**
 * Edit only the changed words. Returns the files changed, or null when the
 * change can't be pinned to exactly one place in the code (nothing written).
 */
export const editChangedWords = async (scopes: Scope[], oldText: string, newText: string) => {
  const ow = oldText.replace(/\s+/g, " ").trim().split(" ").filter(Boolean);
  const nw = newText.replace(/\s+/g, " ").trim().split(" ").filter(Boolean);
  if (!ow.length || !nw.length) return null;
  let pre = 0;
  while (pre < ow.length && pre < nw.length && ow[pre] === nw[pre]) pre++;
  let suf = 0;
  while (suf < ow.length - pre && suf < nw.length - pre && ow[ow.length - 1 - suf] === nw[nw.length - 1 - suf]) suf++;
  const [o0, o1] = [pre, ow.length - suf];
  const [n0, n1] = [pre, nw.length - suf];
  if (o0 === o1 && n0 === n1) return null; // nothing changed
  // Too little text to place safely ("A", "×", "1"): only exact matches elsewhere.
  if (oldText.replace(/\s/g, "").length < 3) return null;

  const pieces = scopes.flatMap(piecesIn);
  // Case-insensitive only for text that is actually shown in capitals (text-transform).
  const shoutedOnScreen = oldText === oldText.toUpperCase() && (oldText.match(/\p{L}/gu) ?? []).length >= 2;
  for (const caseless of shoutedOnScreen ? [false, true] : [false]) {
    // Grow the context one word at a time until the old words are unique.
    for (let ctx = o0 === o1 ? 1 : 0; ctx <= ow.length; ctx++) {
      let anyMany = false;
      for (let l = ctx; l >= 0; l--) {
        const r = ctx - l;
        const a = o0 - l;
        const b = o1 + r;
        if (a < 0 || b > ow.length || a === b) continue;
        const oldWords = ow.slice(a, b);
        const newWords = [...ow.slice(a, o0), ...nw.slice(n0, n1), ...ow.slice(o1, b)];
        const found = locate(pieces, oldText, oldWords, newWords, caseless);
        if (found === "many") anyMany = true;
        else if (found !== "none") {
          const { piece, next } = found[0];
          const text = readFileSync(piece.file, "utf8");
          await writeFormatted(piece.file, text.slice(0, piece.start) + piece.encode(next) + text.slice(piece.end));
          return { changed: true as const, file: piece.file, words: newWords.length };
        }
      }
      // Nothing matched at this size, and bigger phrases contain it: stop.
      if (!anyMany) break;
    }
  }
  return null;
};
