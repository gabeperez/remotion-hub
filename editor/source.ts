/**
 * Precise TSX source edits for the Studio editor panel. Everything here is
 * deterministic: the TypeScript parser finds the exact JSX node Studio says is
 * selected (file:line:col from its stack), edits are spliced into the text,
 * and Prettier re-formats with the project's own config.
 */
import { readFileSync, writeFileSync } from "node:fs";
import * as prettier from "prettier";
import ts from "typescript";

export type Edit = { start: number; end: number; text: string };

export const parse = (file: string, text = readFileSync(file, "utf8")) => ({
  text,
  sf: ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX),
});

export const applyEdits = (text: string, edits: Edit[]) =>
  [...edits].sort((a, b) => b.start - a.start).reduce((t, e) => t.slice(0, e.start) + e.text + t.slice(e.end), text);

/**
 * Write `text` to `file`. Files that were already Prettier-clean are formatted
 * with the project's config; anything else is written exactly as edited, so a
 * small change never reflows code the user didn't touch.
 */
export const writeFormatted = async (file: string, text: string) => {
  const config = { ...((await prettier.resolveConfig(file)) ?? {}), filepath: file };
  let prev = "";
  try {
    prev = readFileSync(file, "utf8");
  } catch {
    /* new file */
  }
  const clean = !prev || (await prettier.check(prev, config).catch(() => false));
  const out = clean ? await prettier.format(text, config).catch(() => text) : text;
  writeFileSync(file, out);
  return out;
};

export type JsxEl = ts.JsxOpeningElement | ts.JsxSelfClosingElement;

/** The opening/self-closing JSX element that starts at 1-based line:col (col optional). */
export const findJsxAt = (sf: ts.SourceFile, line: number, col?: number, name?: string): JsxEl | null => {
  const hits: JsxEl[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) {
      const pos = sf.getLineAndCharacterOfPosition(n.getStart(sf));
      if (pos.line + 1 === line) hits.push(n);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  if (hits.length === 0 && name) {
    // Stale line (the file changed since Studio reported it): fall back to a unique name.
    const named: JsxEl[] = [];
    const byName = (n: ts.Node) => {
      if ((ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) && attrString(n, "name") === name) named.push(n);
      ts.forEachChild(n, byName);
    };
    byName(sf);
    return named.length === 1 ? named[0] : null;
  }
  if (hits.length === 0) return null;
  if (name) {
    const named = hits.filter((h) => attrString(h, "name") === name);
    if (named.length) hits.splice(0, hits.length, ...named);
  }
  if (col !== undefined) {
    hits.sort(
      (a, b) =>
        Math.abs(sf.getLineAndCharacterOfPosition(a.getStart(sf)).character + 1 - col) -
        Math.abs(sf.getLineAndCharacterOfPosition(b.getStart(sf)).character + 1 - col),
    );
  }
  return hits[0];
};

/** The opening/self-closing JSX element starting exactly at `pos`. */
export const findJsxAtPos = (sf: ts.SourceFile, pos: number): JsxEl | null => {
  let hit: JsxEl | null = null;
  const visit = (n: ts.Node) => {
    if (hit) return;
    if ((ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) && n.getStart(sf) === pos) hit = n;
    else ts.forEachChild(n, visit);
  };
  visit(sf);
  return hit;
};

export const tagName = (el: JsxEl) => el.tagName.getText();

export const getAttr = (el: JsxEl, name: string) =>
  el.attributes.properties.find((p): p is ts.JsxAttribute => ts.isJsxAttribute(p) && p.name.getText() === name);

/** The attribute's initializer expression (unwrapped from `{…}`), or a string literal. */
export const attrExpr = (el: JsxEl, name: string): ts.Expression | undefined => {
  const a = getAttr(el, name);
  if (!a?.initializer) return undefined;
  if (ts.isStringLiteral(a.initializer)) return a.initializer;
  if (ts.isJsxExpression(a.initializer)) return a.initializer.expression;
  return undefined;
};

export const attrString = (el: JsxEl, name: string) => {
  const e = attrExpr(el, name);
  return e && (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) ? e.text : undefined;
};

export const attrNumber = (el: JsxEl, name: string) => {
  const e = attrExpr(el, name);
  return e ? literalNumber(e) : undefined;
};

export const literalNumber = (e: ts.Expression): number | undefined => {
  if (ts.isNumericLiteral(e)) return Number(e.text);
  if (ts.isPrefixUnaryExpression(e) && e.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(e.operand)) {
    return -Number(e.operand.text);
  }
  return undefined;
};

/** Set (or add) a JSX attribute to `valueText` (already `{…}`/`"…"` wrapped), or remove it with null. */
export const setAttrEdit = (sf: ts.SourceFile, el: JsxEl, name: string, valueText: string | null): Edit => {
  const a = getAttr(el, name);
  if (a) {
    if (valueText === null) return { start: a.getFullStart(), end: a.getEnd(), text: "" };
    return { start: a.getStart(sf), end: a.getEnd(), text: `${name}=${valueText}` };
  }
  if (valueText === null) return { start: 0, end: 0, text: "" };
  const at = el.attributes.getEnd();
  return { start: at, end: at, text: ` ${name}=${valueText}` };
};

/** The object literal in style={{…}}, if the style is written inline. */
export const styleObject = (el: JsxEl) => {
  const e = attrExpr(el, "style");
  return e && ts.isObjectLiteralExpression(e) ? e : undefined;
};

export const styleProp = (obj: ts.ObjectLiteralExpression, key: string) =>
  obj.properties.find(
    (p): p is ts.PropertyAssignment =>
      ts.isPropertyAssignment(p) && (p.name.getText() === key || p.name.getText() === JSON.stringify(key)),
  );

/** Replace a style property's value, or append the property to the object. */
export const setStylePropEdit = (sf: ts.SourceFile, obj: ts.ObjectLiteralExpression, key: string, valueText: string | null): Edit => {
  const p = styleProp(obj, key);
  if (p) {
    if (valueText === null) {
      const text = sf.text;
      let end = p.getEnd();
      if (text[end] === ",") end++;
      return { start: p.getFullStart(), end, text: "" };
    }
    return { start: p.initializer.getStart(sf), end: p.initializer.getEnd(), text: valueText };
  }
  if (valueText === null) return { start: 0, end: 0, text: "" };
  const close = obj.getEnd() - 1; // the `}`
  const needsComma = obj.properties.length > 0 && !obj.properties.hasTrailingComma;
  return { start: close, end: close, text: `${needsComma ? "," : ""} ${key}: ${valueText},` };
};

/** Add `import { name } from "module"` (merging into an existing import of that module). */
export const ensureImportEdit = (sf: ts.SourceFile, module: string, name: string): Edit | null => {
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier) || st.moduleSpecifier.text !== module) continue;
    const nb = st.importClause?.namedBindings;
    if (nb && ts.isNamedImports(nb)) {
      if (nb.elements.some((e) => e.name.text === name)) return null;
      const last = nb.elements[nb.elements.length - 1];
      return { start: last.getEnd(), end: last.getEnd(), text: `, ${name}` };
    }
  }
  const lastImport = [...sf.statements].reverse().find(ts.isImportDeclaration);
  const at = lastImport ? lastImport.getEnd() : 0;
  return { start: at, end: at, text: `\nimport { ${name} } from "${module}";` };
};

/** Text of a JSX element whose children are plain text only (editable as a string). */
export const plainTextChildren = (el: JsxEl): { start: number; end: number; text: string } | null => {
  if (!ts.isJsxOpeningElement(el)) return null;
  const parent = el.parent as ts.JsxElement;
  const kids = parent.children.filter((c) => !(ts.isJsxText(c) && c.containsOnlyTriviaWhiteSpaces));
  if (kids.length !== 1 || !ts.isJsxText(kids[0])) return null;
  const k = kids[0];
  return { start: k.getStart(), end: k.getEnd(), text: k.text.trim() };
};

/** Parse a Studio stack/location string into file + line + col. */
export const parseLocation = (s: string) => {
  const m = decodeURIComponent(s).match(/(src\/[^\s:()]+\.(?:tsx|ts|jsx|js)):(\d+)(?::(\d+))?/);
  return m ? { file: m[1], line: Number(m[2]), col: m[3] ? Number(m[3]) : undefined } : null;
};
