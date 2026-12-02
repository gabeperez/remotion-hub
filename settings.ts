/**
 * Hub-wide settings, shared by the launcher and every Studio on every device
 * (they used to live in each browser's localStorage, so the phone, the Mac and
 * each Studio port disagreed). Changes are pushed to open Studio tabs live.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type Settings = {
  /** How double-clicking text edits it: an overlay on the canvas, or a popover box. */
  textMode: "canvas" | "box";
  /**
   * Every on-screen element is its own named `Interactive` layer, so Studio can
   * select, drag, resize and keyframe it. Applied to all projects, and again
   * whenever a Studio opens or a chat edits code.
   */
  layers: boolean;
  /** Keep every project on the newest Remotion release that passes re.motion's checks (upgrade.ts). */
  autoUpgrade: boolean;
};

const DEFAULTS: Settings = { textMode: "canvas", layers: false, autoUpgrade: true };

const clean = (raw: unknown): Partial<Settings> => {
  const r = (raw ?? {}) as Record<string, unknown>;
  const out: Partial<Settings> = {};
  if (r.textMode === "canvas" || r.textMode === "box") out.textMode = r.textMode;
  if (typeof r.layers === "boolean") out.layers = r.layers;
  if (typeof r.autoUpgrade === "boolean") out.autoUpgrade = r.autoUpgrade;
  return out;
};

export const createSettings = (dataDir: string) => {
  const path = join(dataDir, "settings.json");
  let current: Settings = { ...DEFAULTS };
  try {
    current = { ...DEFAULTS, ...clean(JSON.parse(readFileSync(path, "utf8"))) };
  } catch {
    /* first run */
  }
  const listeners = new Set<(s: Settings, prev: Settings) => void>();
  return {
    get: (): Settings => ({ ...current }),
    /** Apply a partial update; unknown keys and bad values are ignored. */
    set(patch: unknown): Settings {
      const prev = current;
      current = { ...current, ...clean(patch) };
      if (JSON.stringify(prev) !== JSON.stringify(current)) {
        writeFileSync(path, JSON.stringify(current, null, 2));
        for (const fn of listeners) fn({ ...current }, { ...prev });
      }
      return { ...current };
    },
    onChange(fn: (s: Settings, prev: Settings) => void) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
};

export type HubSettings = ReturnType<typeof createSettings>;
