/**
 * "Use in video" for a library track: find the music already in a composition
 * and either replace one clip's file or add the track as a new row.
 *
 * Music = <Audio> / <Html5Audio> / <OffthreadAudio> elements in the files the
 * composition renders (reachableFiles), excluding sound effects (src or a
 * wrapping component mentioning sfx/whoosh/click…) and clips made in a loop.
 */
import { readFileSync } from "node:fs";
import { relative } from "node:path";
import ts from "typescript";
import { reachableFiles } from "./ops";
import { applyEdits, ensureImportEdit, parse, writeFormatted, type Edit } from "./source";

export type MusicTarget = { id: string; file: string; line: number; label: string; src: string };

const AUDIO_TAGS = new Set(["Audio", "Html5Audio", "OffthreadAudio"]);
const SFX = /sfx|whoosh|click|swoosh|ding|pop|riser|impact|sound ?effect/i;

const inLoop = (n: ts.Node) => {
  for (let p: ts.Node | undefined = n.parent; p && !ts.isSourceFile(p); p = p.parent) {
    if ((ts.isArrowFunction(p) || ts.isFunctionExpression(p)) && ts.isCallExpression(p.parent)) {
      const c = p.parent.expression;
      if (ts.isPropertyAccessExpression(c) && ["map", "flatMap", "forEach"].includes(c.name.text)) return true;
    }
  }
  return false;
};
const enclosingComponent = (n: ts.Node) => {
  for (let p: ts.Node | undefined = n.parent; p; p = p.parent) {
    if (ts.isVariableDeclaration(p) && ts.isIdentifier(p.name) && /^[A-Z]/.test(p.name.text)) return p.name.text;
    if (ts.isFunctionDeclaration(p) && p.name && /^[A-Z]/.test(p.name.text)) return p.name.text;
  }
  return "";
};

export const findMusicTargets = (root: string, compStack?: string): MusicTarget[] => {
  const files = reachableFiles(root, compStack) ?? [];
  const out: MusicTarget[] = [];
  for (const file of files) {
    if (!/\.(tsx|jsx)$/.test(file)) continue;
    let sf: ts.SourceFile;
    try {
      sf = parse(file).sf;
    } catch {
      continue;
    }
    const visit = (n: ts.Node) => {
      if ((ts.isJsxSelfClosingElement(n) || ts.isJsxOpeningElement(n)) && AUDIO_TAGS.has(n.tagName.getText(sf))) {
        const attr = (k: string) => n.attributes.properties.find((a): a is ts.JsxAttribute => ts.isJsxAttribute(a) && a.name.getText(sf) === k);
        const src = attr("src")?.initializer?.getText(sf) ?? "";
        const name = (() => {
          const i = attr("name")?.initializer;
          return i && ts.isStringLiteral(i) ? i.text : "";
        })();
        // Name from the wrapping <Sequence name="…"> if the clip has none.
        let seqName = "";
        for (let p: ts.Node | undefined = n.parent; p && !seqName; p = p.parent) {
          if (ts.isJsxElement(p) && p.openingElement.tagName.getText(sf) === "Sequence") {
            const a = p.openingElement.attributes.properties.find((x): x is ts.JsxAttribute => ts.isJsxAttribute(x) && x.name.getText(sf) === "name");
            const v = a?.initializer;
            seqName = v && ts.isStringLiteral(v) ? v.text : v?.getText(sf) ?? "";
          }
          if (ts.isFunctionLike(p)) break;
        }
        const comp = enclosingComponent(n);
        if (!inLoop(n) && !SFX.test(`${src} ${name} ${comp}`)) {
          const line = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
          const rel = relative(root, file);
          const pretty = (x: string) => x.replace(/^\{?\s*[`"']|[`"']\s*\}?$/g, "").replace(/\$\{[^}]*\}/g, "…").trim();
          out.push({ id: `${rel}:${line}`, file: rel, line, src: src.replace(/\s+/g, " ").slice(0, 120), label: `${pretty(name) || pretty(seqName) || comp || "Audio"} · ${rel.split("/").pop()}` });
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return out;
};

/** Point one existing clip at the library track (src → staticFile("music/…")). */
export const replaceMusicSrc = async (root: string, target: string, path: string) => {
  const [rel, lineStr] = [target.slice(0, target.lastIndexOf(":")), target.slice(target.lastIndexOf(":") + 1)];
  const file = `${root}/${rel}`;
  const { text, sf } = parse(file, readFileSync(file, "utf8"));
  let el: ts.JsxSelfClosingElement | ts.JsxOpeningElement | null = null;
  const visit = (n: ts.Node) => {
    if (el) return;
    if ((ts.isJsxSelfClosingElement(n) || ts.isJsxOpeningElement(n)) && AUDIO_TAGS.has(n.tagName.getText(sf)) && sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1 === Number(lineStr)) el = n;
    ts.forEachChild(n, visit);
  };
  visit(sf);
  if (!el) throw new Error("That music clip moved or was removed. Refresh and try again.");
  const e = el as ts.JsxSelfClosingElement | ts.JsxOpeningElement;
  const src = e.attributes.properties.find((a): a is ts.JsxAttribute => ts.isJsxAttribute(a) && a.name.getText(sf) === "src");
  const value = `{staticFile(${JSON.stringify(path)})}`;
  const edits: Edit[] = src?.initializer
    ? [{ start: src.initializer.getStart(sf), end: src.initializer.getEnd(), text: value }]
    : [{ start: e.tagName.getEnd(), end: e.tagName.getEnd(), text: ` src=${value}` }];
  const imp = ensureImportEdit(sf, "remotion", "staticFile");
  if (imp) edits.push(imp);
  // Names only the old src used (a track switch like MUSIC, a cache-buster
  // import) would now be unused and fail strict type checks: drop them.
  const oldNames = new Set<string>();
  const collect = (n: ts.Node) => {
    if (ts.isIdentifier(n)) oldNames.add(n.text);
    ts.forEachChild(n, collect);
  };
  if (src?.initializer) collect(src.initializer);
  let next = applyEdits(text, edits);
  const removed: string[] = [];
  for (const name of oldNames) {
    if (["staticFile", "undefined"].includes(name)) continue;
    const { sf: nsf } = parse(file, next);
    let uses = 0;
    let decl: { start: number; end: number } | null = null;
    const scan = (n: ts.Node) => {
      if (ts.isIdentifier(n) && n.text === name) {
        const p = n.parent;
        const isDecl = (ts.isVariableDeclaration(p) && p.name === n) || ts.isImportSpecifier(p) || (ts.isImportClause(p) && p.name === n);
        if (!isDecl) uses++;
      }
      ts.forEachChild(n, scan);
    };
    scan(nsf);
    if (uses > 0) continue;
    for (const st of nsf.statements) {
      // import { A, NAME } from "…"  → drop the specifier (or the whole import)
      if (ts.isImportDeclaration(st) && st.importClause?.namedBindings && ts.isNamedImports(st.importClause.namedBindings)) {
        const els = st.importClause.namedBindings.elements;
        const hit = els.find((e) => e.name.text === name);
        if (!hit) continue;
        if (els.length === 1 && !st.importClause.name) decl = { start: st.getFullStart(), end: st.getEnd() };
        else {
          const i = els.indexOf(hit);
          decl = i < els.length - 1 ? { start: hit.getStart(nsf), end: els[i + 1].getStart(nsf) } : { start: els[i - 1].getEnd(), end: hit.getEnd() };
        }
      }
      // const NAME = <literal>;  (top level, not exported, no side effects)
      if (ts.isVariableStatement(st) && !st.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) && st.declarationList.declarations.length === 1) {
        const d = st.declarationList.declarations[0];
        const lit = d.initializer && (ts.isStringLiteral(d.initializer) || ts.isNumericLiteral(d.initializer) || ts.isNoSubstitutionTemplateLiteral(d.initializer) || (ts.isAsExpression(d.initializer) && ts.isStringLiteral(d.initializer.expression)));
        if (ts.isIdentifier(d.name) && d.name.text === name && lit) decl = { start: st.getFullStart(), end: st.getEnd() };
      }
    }
    if (decl) {
      next = next.slice(0, decl.start) + next.slice(decl.end);
      removed.push(name);
    }
  }
  await writeFormatted(file, next);
  return { file: rel, line: Number(lineStr), removedUnused: removed };
};
