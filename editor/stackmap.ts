// Map a Studio sequence's raw stack ("at Legacy (http://re.motion/bundle.js:281:73)")
// back to the project's source through the bundle's source map. Studio does this
// itself only for clips it lets you select; a <Sequence> or an older <Audio> from
// "remotion" isn't selectable, so the timeline drag resolves them here.

const B64 = new Map([..."ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"].map((c, i) => [c, i]));

/** Decoded mappings: per generated line, [genCol, sourceIndex, origLine, origCol] (all 0-based), sorted by genCol. */
type Parsed = { sources: string[]; lines: number[][][] };

const parse = (map: { sources: string[]; sourceRoot?: string; mappings: string }): Parsed => {
  const lines: number[][][] = [];
  let src = 0;
  let ol = 0;
  let oc = 0;
  for (const line of map.mappings.split(";")) {
    const segs: number[][] = [];
    let gc = 0;
    if (line)
      for (const seg of line.split(",")) {
        const v: number[] = [];
        let shift = 0;
        let acc = 0;
        for (const ch of seg) {
          const d = B64.get(ch)!;
          acc += (d & 31) << shift;
          if (d & 32) shift += 5;
          else {
            v.push(acc & 1 ? -(acc >>> 1) : acc >>> 1);
            acc = shift = 0;
          }
        }
        gc += v[0];
        if (v.length >= 4) {
          src += v[1];
          ol += v[2];
          oc += v[3];
          segs.push([gc, src, ol, oc]);
        }
      }
    lines.push(segs);
  }
  return { sources: map.sources.map((s) => (map.sourceRoot ?? "") + s), lines };
};

// The bundle only changes when Studio rebuilds; keep the last few maps.
const cache = new Map<string, { at: number; parsed: Promise<Parsed | null> }>();
const mapFor = (url: string) => {
  const hit = cache.get(url);
  if (hit && Date.now() - hit.at < 3000) return hit.parsed;
  const parsed = fetch(url)
    .then((r) => (r.ok ? r.json() : null))
    .then((m) => (m?.mappings ? parse(m) : null))
    .catch(() => null);
  cache.set(url, { at: Date.now(), parsed });
  while (cache.size > 4) cache.delete(cache.keys().next().value!);
  return parsed;
};

/** "webpack://x/./src/Legacy.tsx" → "src/Legacy.tsx" (null for node_modules and generated code). */
const projectFile = (source: string) => {
  const m = source.replace(/^webpack:\/\/[^/]*\//, "").replace(/^\.\//, "").match(/(?:^|\/)(src\/[^?]+)$/);
  return m && !/node_modules/.test(source) ? m[1] : null;
};

/** The first stack frame that lands in the project's src/: { file, line, col } (1-based). */
export const resolveStack = async (stack: string, studioPort: number) => {
  for (const m of stack.matchAll(/\((https?:\/\/[^)\s]+?):(\d+):(\d+)\)|at (https?:\/\/\S+?):(\d+):(\d+)/g)) {
    const [url, line, col] = m[1] ? [m[1], +m[2], +m[3]] : [m[4], +m[5], +m[6]];
    let path: string;
    try {
      path = new URL(url).pathname;
    } catch {
      continue;
    }
    const parsed = await mapFor(`http://127.0.0.1:${studioPort}${path}.map`);
    const segs = parsed?.lines[line - 1];
    if (!segs?.length) continue;
    let seg: number[] | null = null;
    for (const s of segs) if (s[0] <= col - 1) seg = s;
    const file = seg && projectFile(parsed!.sources[seg[1]]);
    if (file) return { file, line: seg![2] + 1, col: seg![3] + 1 };
  }
  return null;
};
