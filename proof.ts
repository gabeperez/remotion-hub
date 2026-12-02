/**
 * Proof: spelling and grammar for the words that end up on screen, in
 * American English.
 *
 * - Finds on-screen copy in a project's src/: JSX text, prose-like string
 *   literals (props, defaultProps, data), and string values in JSON files
 *   (cut lists, content). Code-ish strings (ids, paths, colors, CSS, layer
 *   names, schema descriptions, error messages) and Japanese are skipped.
 * - Checks it with a local LanguageTool server (Homebrew, en-US, nothing
 *   leaves the Mac), started on demand and stopped after 15 idle minutes,
 *   plus a few homophone rules LanguageTool misses without its n-gram data
 *   ("their going", "your welcome", "loose nothing").
 * - Maps every issue back to file:line and can fix it in place. A fix only
 *   applies if the exact words are still where they were.
 */
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { extname, join, relative } from "node:path";
import ts from "typescript";

const LT_PORT = 8781;
// Homebrew lives in /opt/homebrew on Apple Silicon and /usr/local on Intel Macs.
const ltBin = () =>
  ["/opt/homebrew/bin/languagetool-server", "/usr/local/bin/languagetool-server"].find((p) => existsSync(p));
const IDLE_STOP_MS = 15 * 60_000;

// LanguageTool rules that misfire on video copy: lines are fragments without
// end punctuation, often lower-case on purpose, with typographic quotes/dashes.
const DISABLED_RULES = [
  "WHITESPACE_RULE",
  "CONSECUTIVE_SPACES",
  "EN_QUOTES",
  "DASH_RULE",
  "UPPERCASE_SENTENCE_START",
  "PUNCTUATION_PARAGRAPH_END",
  "EN_UNPAIRED_QUOTES",
  "EN_UNPAIRED_BRACKETS",
  "COMMA_PARENTHESIS_WHITESPACE",
  "SENTENCE_WHITESPACE",
  "ARROWS",
  "MULTIPLICATION_SIGN",
  "ELLIPSIS",
  "UNLIKELY_OPENING_PUNCTUATION", // copy is often one sentence split across elements
].join(",");

/** JSX text keeps HTML entities as written; check the words the viewer sees. */
const decodeEntities = (s: string) =>
  s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d))
    .replace(/&(apos|quot|amp|lt|gt|nbsp|rsquo|lsquo|rdquo|ldquo|hellip|mdash|ndash);/g, (_, n) =>
      ({ apos: "'", quot: '"', amp: "&", lt: "<", gt: ">", nbsp: "\u00a0", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", hellip: "…", mdash: "—", ndash: "–" })[n as "amp"],
    );

export type ProofItem = {
  file: string; // relative to the project
  line: number;
  col: number;
  /** Source offset where `text` begins (inside quotes / after leading JSX whitespace). */
  start: number;
  /** Source offset where the raw text ends (before the closing quote / trailing whitespace). */
  rawEnd: number;
  text: string;
  kind: "jsx" | "string" | "json";
};

export type ProofIssue = {
  id: string;
  file: string;
  line: number;
  col: number;
  text: string;
  offset: number;
  length: number;
  word: string;
  message: string;
  category: "spelling" | "grammar" | "style";
  rule: string;
  replacements: string[];
  itemStart: number;
};

// ───────────────────────── extraction ─────────────────────────

const SKIP_ATTRS = new Set([
  "className", "style", "src", "href", "id", "key", "name", "ref", "type", "fontFamily", "color", "fill", "stroke",
  "d", "viewBox", "transform", "layout", "easing", "stack", "rel", "target", "lang", "dir", "role", "mode", "from",
]);
const SKIP_KEYS = new Set([
  "id", "key", "type", "kind", "src", "file", "path", "url", "href", "fontFamily", "font", "color", "background",
  "backgroundColor", "fill", "stroke", "visual", "locale", "style", "variant", "layout", "easing", "composition",
  "defaultComposition", "icon", "emoji", "accent", "ink", "codec", "format", "unit", "detail2Unit", "stack",
]);
const SKIP_CALLS = /^(require|import|describe|staticFile|loadFont|fetch|Error|TypeError|RangeError|interpolate|spring|Easing\..*|console\..*|.*\.describe|.*\.(get|set|has|add|delete|includes|startsWith|endsWith|split|join|replace|match|test|querySelector.*|getElementById|addEventListener|removeEventListener|setAttribute|getAttribute|toLocaleString|toLocaleDateString|padStart|padEnd))$/;

const CJK = /[぀-ヿ㐀-鿿＀-￯]/;

/** Is this string something a viewer reads (not an id, path, color, CSS value…)? */
export const isProse = (s: string) => {
  const t = s.trim();
  if (t.length < 2 || !/[A-Za-z]{2}/.test(t) || CJK.test(t)) return false;
  if (/^(https?:|mailto:|data:|\.{0,2}\/|#[0-9a-f]{3,8}$|rgba?\(|hsla?\(|var\(|calc\(|url\()/i.test(t)) return false;
  if (/^[\w.-]+\.(tsx?|jsx?|json|png|jpe?g|gif|svg|webp|mp4|mov|webm|wav|mp3|m4a|css|md|ttf|otf|woff2?)$/i.test(t)) return false;
  if (/^-?[\d.]+(px|%|deg|s|ms|em|rem|vh|vw|fr)?(\s+-?[\d.]+(px|%|deg|s|ms|em|rem|vh|vw|fr)?)*$/.test(t)) return false;
  // Font stacks.
  if (/\b(sans-serif|serif|monospace|system-ui|cursive|-apple-system)\s*$/i.test(t)) return false;
  // CSS values: "1px solid rgba(…)", "0 8px 30px rgba(…)", gradients, easings.
  if (/\d(px|%|deg|em|rem|vh|vw)\b|rgba?\(|hsla?\(|#[0-9a-f]{3,8}\b|\b(solid|dashed|dotted|inset|linear-gradient|radial-gradient|cubic-bezier|translate|scale|rotate)\b/i.test(t)) return false;
  if (!/\s/.test(t)) {
    // Single tokens: only a capitalized word counts ("Fast", "Readable").
    if (!/^[A-Z][a-z]{2,}[.!?:,…]*$/.test(t) && !/^[A-Z][a-z]+'[a-z]+$/.test(t)) return false;
  }
  if (/^[a-z]+([-_][a-z0-9]+)+$/.test(t)) return false; // kebab/snake ids
  return true;
};

const calleeName = (e: ts.Expression): string => {
  if (ts.isIdentifier(e)) return e.text;
  if (ts.isPropertyAccessExpression(e)) return `${calleeName(e.expression)}.${e.name.text}`;
  if (ts.isCallExpression(e)) return calleeName(e.expression);
  return "";
};

/** Is this string literal in a spot that isn't on-screen copy (a key, id, import, comparison…)? */
const skippedContext = (n: ts.Node): boolean => {
  let child: ts.Node = n;
  for (let p = n.parent; p; child = p, p = p.parent) {
    if (ts.isImportDeclaration(p) || ts.isExportDeclaration(p) || ts.isLiteralTypeNode(p) || ts.isImportTypeNode(p)) return true;
    if (ts.isPropertyAssignment(p)) {
      if (p.name === child) return true; // an object key
      if (SKIP_KEYS.has(p.name.getText().replace(/^["'`]|["'`]$/g, ""))) return true;
      continue; // keep going: the object may be a style={{…}} or a call argument
    }
    if (ts.isJsxAttribute(p)) {
      const name = p.name.getText();
      return SKIP_ATTRS.has(name) || name.startsWith("data-") || name.startsWith("aria-");
    }
    // Function arguments are labels, keys, messages and descriptions, not on-screen
    // copy (video text lives in JSX, props and data objects).
    if ((ts.isCallExpression(p) || ts.isNewExpression(p)) && p.expression !== child) return true;
    if (ts.isElementAccessExpression(p) || ts.isCaseClause(p)) return true;
    if (ts.isBinaryExpression(p) && /^[=!]==?$/.test(p.operatorToken.getText())) return true;
    // Stop at the enclosing statement or JSX element: context above that doesn't matter.
    if (ts.isStatement(p) || ts.isJsxElement(p) || ts.isJsxSelfClosingElement(p) || ts.isJsxExpression(p)) {
      if (ts.isJsxExpression(p)) continue;
      return false;
    }
  }
  return false;
};

const extractFromSource = (root: string, file: string, text: string): ProofItem[] => {
  const rel = relative(root, file);
  const out: ProofItem[] = [];
  const isJson = extname(file) === ".json";
  const sf = ts.createSourceFile(file, text, isJson ? ts.ScriptTarget.JSON : ts.ScriptTarget.Latest, true, isJson ? ts.ScriptKind.JSON : ts.ScriptKind.TSX);
  const push = (start: number, rawEnd: number, value: string, kind: ProofItem["kind"]) => {
    const lc = sf.getLineAndCharacterOfPosition(start);
    out.push({ file: rel, line: lc.line + 1, col: lc.character + 1, start, rawEnd, text: value, kind });
  };
  const visit = (n: ts.Node) => {
    if (ts.isJsxText(n)) {
      const raw = n.getFullText(sf);
      const lead = raw.length - raw.trimStart().length;
      const trail = raw.length - raw.trimEnd().length;
      const value = decodeEntities(n.text.trim());
      if (value && isProse(value)) push(n.getFullStart() + lead, n.getEnd() - trail, value, "jsx");
    } else if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) {
      if (isJson) {
        const p = n.parent;
        const isKey = ts.isPropertyAssignment(p) && p.name === n;
        const key = ts.isPropertyAssignment(p) ? p.name.getText(sf).replace(/^"|"$/g, "") : "";
        if (!isKey && !SKIP_KEYS.has(key) && isProse(n.text)) push(n.getStart(sf) + 1, n.getEnd() - 1, n.text, "json");
      } else if (isProse(n.text) && !skippedContext(n)) {
        push(n.getStart(sf) + 1, n.getEnd() - 1, n.text, "string");
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
};

const walkSrc = (root: string) => {
  const files: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 6 || !existsSync(dir)) return;
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name.startsWith(".") || e.name === "node_modules") continue;
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p, depth + 1);
      else if (/\.(tsx|ts|jsx|js|json)$/.test(e.name) && !/\.d\.ts$|captions\.json$|studio-bridge\.ts$/.test(e.name)) files.push(p);
    }
  };
  walk(join(root, "src"), 0);
  return files;
};

export const extractCopy = (root: string) => walkSrc(root).flatMap((f) => extractFromSource(root, f, readFileSync(f, "utf8")));

// ───────────────────────── extra rules ─────────────────────────

const EXTRA: { re: RegExp; to: (m: RegExpExecArray) => string; message: string }[] = [
  {
    re: /\b(their)(?= (?:going|gonna|coming|here|not|ready|all set|really|always|never|being|doing|trying|getting|making|looking|still|just|now|the best|so)\b)/gi,
    to: (m) => (m[1][0] === "T" ? "They're" : "they're"),
    message: "“Their” is possessive. Did you mean “they're” (they are)?",
  },
  {
    re: /\b(your)(?= (?:welcome|going|gonna|right|not|ready|the best|being|doing|trying|getting|making|looking|still|just|always|never|really|so|all set|in|invited|done)\b)/gi,
    to: (m) => (m[1][0] === "Y" ? "You're" : "you're"),
    message: "“Your” is possessive. Did you mean “you're” (you are)?",
  },
  {
    re: /\b(there)(?= (?:own|friends?|team|teams|product|products|app|apps|work|company|family|idea|ideas|video|videos|kids|customers|users|fans|business|launch)\b)/gi,
    to: (m) => (m[1][0] === "T" ? "Their" : "their"),
    message: "“There” is a place. Did you mean “their” (belonging to them)?",
  },
  {
    re: /\b(loose)(?= (?:nothing|everything|it|them|your|my|our|the|weight|money|time|track|sleep|sight|touch)\b)/gi,
    to: (m) => (m[1][0] === "L" ? "Lose" : "lose"),
    message: "“Loose” means not tight. Did you mean “lose”?",
  },
];

// ───────────────────────── LanguageTool ─────────────────────────

type LtMatch = {
  message: string;
  shortMessage?: string;
  offset: number;
  length: number;
  replacements: { value: string }[];
  rule: { id: string; issueType?: string; category: { id: string } };
};

export const createProof = (deps: { dataDir: string; env: Record<string, string | undefined> }) => {
  const dictPath = join(import.meta.dir, "dictionary.txt");
  const defaultDictPath = join(import.meta.dir, "dictionary.default.txt");
  const ignorePath = join(deps.dataDir, "proof-ignore.json");
  let lastUse = 0;
  let starting: Promise<void> | null = null;
  let proc: ReturnType<typeof Bun.spawn> | null = null;

  const ltUp = async () => {
    try {
      return (await fetch(`http://127.0.0.1:${LT_PORT}/v2/languages`, { signal: AbortSignal.timeout(800) })).ok;
    } catch {
      return false;
    }
  };

  const ensureLt = () =>
    (starting ??= (async () => {
      if (await ltUp()) return;
      const bin = ltBin();
      if (!bin) throw new Error("LanguageTool isn't installed. Run: brew install languagetool");
      proc = Bun.spawn([bin, "--port", String(LT_PORT)], { env: deps.env, stdout: "ignore", stderr: "ignore" });
      const t0 = Date.now();
      while (Date.now() - t0 < 60_000) {
        await Bun.sleep(400);
        if (await ltUp()) return;
      }
      throw new Error("LanguageTool didn't start within 60 s.");
    })().finally(() => (starting = null)));

  // One left running by an earlier hub (restarts lose the handle) gets adopted,
  // so the idle timer below stops it too instead of it running forever.
  ltUp().then((up) => {
    if (up && !lastUse) lastUse = Date.now();
  });

  // Stop the JVM (~700 MB) when nobody has proofread for a while.
  setInterval(async () => {
    if (!lastUse || Date.now() - lastUse < IDLE_STOP_MS) return;
    if (proc) proc.kill();
    else {
      const r = Bun.spawn(["/usr/bin/pkill", "-f", `languagetool-server.jar.*--port ${LT_PORT}`]);
      await r.exited;
    }
    proc = null;
    lastUse = 0;
  }, 60_000);

  const dictionary = () => {
    const words = new Set<string>();
    for (const path of [defaultDictPath, dictPath]) {
      try {
        for (const l of readFileSync(path, "utf8").split("\n")) {
          const w = l.trim();
          if (w && !w.startsWith("#")) words.add(w.toLowerCase());
        }
      } catch {}
    }
    return words;
  };
  const addWord = (word: string) => {
    const w = word.trim();
    if (!w || /\s/.test(w)) throw new Error("Add one word at a time.");
    if (dictionary().has(w.toLowerCase())) return;
    const prev = existsSync(dictPath) ? readFileSync(dictPath, "utf8") : "";
    writeFileSync(dictPath, `${prev}${prev && !prev.endsWith("\n") ? "\n" : ""}${w}\n`);
  };
  const ignored = (projectId: string): Set<string> => {
    try {
      return new Set((JSON.parse(readFileSync(ignorePath, "utf8")) as Record<string, string[]>)[projectId] ?? []);
    } catch {
      return new Set();
    }
  };
  const ignore = (projectId: string, id: string) => {
    let all: Record<string, string[]> = {};
    try {
      all = JSON.parse(readFileSync(ignorePath, "utf8"));
    } catch {}
    all[projectId] = [...new Set([...(all[projectId] ?? []), id])];
    writeFileSync(ignorePath, JSON.stringify(all, null, 1));
  };

  const ltCheck = async (text: string): Promise<LtMatch[]> => {
    const body = new URLSearchParams({ text, language: "en-US", disabledRules: DISABLED_RULES });
    const r = await fetch(`http://127.0.0.1:${LT_PORT}/v2/check`, { method: "POST", body, signal: AbortSignal.timeout(60_000) });
    if (!r.ok) throw new Error(`LanguageTool: ${r.status} ${await r.text()}`);
    return ((await r.json()) as { matches: LtMatch[] }).matches;
  };

  const issueId = (it: ProofItem, word: string, rule: string, offset: number) =>
    createHash("sha1").update(`${it.file}\0${it.text}\0${word}\0${rule}\0${offset}`).digest("hex").slice(0, 12);

  /** Check a project. Results are cached per file content. */
  const cache = new Map<string, { key: string; issues: ProofIssue[] }>();
  const check = async (projectId: string, root: string) => {
    lastUse = Date.now();
    const items = extractCopy(root);
    const key = createHash("sha1")
      .update(items.map((i) => `${i.file}:${i.start}:${i.text}`).join("\n"))
      .update(existsSync(dictPath) ? readFileSync(dictPath, "utf8") : "")
      .digest("hex");
    const hit = cache.get(projectId);
    let issues: ProofIssue[];
    if (hit && hit.key === key) issues = hit.issues;
    else {
      await ensureLt();
      issues = [];
      const dict = dictionary();
      // One request per ~12k chars; items separated by blank lines = paragraphs.
      let batch: { item: ProofItem; at: number }[] = [];
      let doc = "";
      const flush = async () => {
        if (!batch.length) return;
        const matches = await ltCheck(doc);
        for (const m of matches) {
          const b = batch.findLast((x) => x.at <= m.offset);
          if (!b || m.offset + m.length > b.at + b.item.text.length) continue;
          const offset = m.offset - b.at;
          const word = b.item.text.slice(offset, offset + m.length);
          const spelling = m.rule.issueType === "misspelling" || /MORFOLOGIK|SPELL/i.test(m.rule.id);
          if (spelling) {
            if (dict.has(word.toLowerCase())) continue;
            if (/[a-z][A-Z]|\d|_|^[A-Z]{2,}s?$/.test(word)) continue; // camelCase/brands, codes, snake_case, acronyms
          }
          issues.push({
            id: issueId(b.item, word, m.rule.id, offset),
            file: b.item.file,
            line: b.item.line,
            col: b.item.col,
            text: b.item.text,
            offset,
            length: m.length,
            word,
            message: m.message,
            category: spelling ? "spelling" : m.rule.category.id === "GRAMMAR" || m.rule.category.id === "TYPOS" ? "grammar" : "style",
            rule: m.rule.id,
            replacements: m.replacements.slice(0, 4).map((r) => r.value),
            itemStart: b.item.start,
          });
        }
        batch = [];
        doc = "";
      };
      for (const item of items) {
        if (doc.length + item.text.length > 12_000) await flush();
        if (doc) doc += "\n\n";
        batch.push({ item, at: doc.length });
        doc += item.text;
      }
      await flush();
      // Homophones LanguageTool misses without n-gram data.
      for (const item of items) {
        for (const rule of EXTRA) {
          rule.re.lastIndex = 0;
          for (let m: RegExpExecArray | null; (m = rule.re.exec(item.text)); ) {
            const offset = m.index;
            if (issues.some((i) => i.itemStart === item.start && i.file === item.file && offset < i.offset + i.length && i.offset < offset + m![1].length)) continue;
            issues.push({
              id: issueId(item, m[1], "RE_HOMOPHONE", offset),
              file: item.file,
              line: item.line,
              col: item.col,
              text: item.text,
              offset,
              length: m[1].length,
              word: m[1],
              message: rule.message,
              category: "grammar",
              rule: "RE_HOMOPHONE",
              replacements: [rule.to(m)],
              itemStart: item.start,
            });
          }
        }
      }
      issues.sort((a, b) => a.file.localeCompare(b.file) || a.itemStart - b.itemStart || a.offset - b.offset);
      cache.set(projectId, { key, issues });
    }
    const skip = ignored(projectId);
    const visible = issues.filter((i) => !skip.has(i.id));
    return { issues: visible, checkedStrings: items.length, ignoredCount: issues.length - visible.length };
  };

  /**
   * Replace one issue's words in the source. Refuses unless the exact words are
   * still at that spot, so a stale result can never corrupt a file.
   */
  const fix = (root: string, a: { file: string; itemStart: number; text: string; offset: number; length: number; replacement: string }, projectId?: string) => {
    const abs = join(root, a.file);
    if (!abs.startsWith(join(root, "src"))) throw new Error("Can only fix files in src/.");
    const src = readFileSync(abs, "utf8");
    const item = extractFromSource(root, abs, src).find((i) => i.text === a.text && Math.abs(i.start - a.itemStart) < 400);
    if (!item) throw new Error("That text changed since the check. Run the check again.");
    const word = a.text.slice(a.offset, a.offset + a.length);
    // Where the text sits in the raw source: direct when there are no escapes/entities, else the word's unique spot.
    const raw = src.slice(item.start, item.rawEnd);
    let pos = raw === a.text ? item.start + a.offset : -1;
    if (pos < 0) {
      // Escapes or entities shift offsets; place the words by their unique spot in the raw text.
      const span = raw;
      const first = span.indexOf(word);
      if (first < 0 || span.indexOf(word, first + 1) >= 0) throw new Error("Can't place this fix safely (escaped text). Edit it by hand.");
      pos = item.start + first;
    }
    if (src.slice(pos, pos + word.length) !== word) throw new Error("That text changed since the check. Run the check again.");
    let rep = a.replacement;
    if (item.kind === "string" || item.kind === "json") {
      const q = src[item.start - 1];
      if (q === '"' || q === "'" || q === "`") rep = rep.replaceAll("\\", "\\\\").replaceAll(q, `\\${q}`);
    } else {
      // JSX text: "&" must stay an entity; apostrophes follow this text's own style.
      rep = rep.replaceAll("&", "&amp;");
      if (raw.includes("&apos;")) rep = rep.replaceAll("'", "&apos;");
    }
    writeFileSync(abs, src.slice(0, pos) + rep + src.slice(pos + word.length));
    if (projectId) cache.delete(projectId);
    else cache.clear();
    return { file: a.file, line: item.line, from: word, to: a.replacement };
  };

  return {
    check,
    fix,
    ignore,
    addWord: (w: string) => (addWord(w), cache.clear()),
    running: ltUp,
  };
};

export type Proof = ReturnType<typeof createProof>;
