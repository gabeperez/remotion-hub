/**
 * Perform a soundtrack live with Lyria RealTime, following a video's cue sheet,
 * and record it.
 *
 *   bun scripts/lyria-score.ts <cues.json> <outDir> [--takes=3] [--seed=N]
 *
 * cues.json:
 *   { "bpm": 120, "duration": 36.5, "preroll": 8, "lead": 2,
 *     "scale": "C_MAJOR_A_MINOR",            // optional
 *     "cues": [ { "at": -8, "prompts": [{ "text": "...", "weight": 1 }], "config": { "density": 0.3, "muteDrums": true } }, … ] }
 *
 * `at` is video time in seconds (negative = pre-roll before frame 0). Each cue
 * is sent early: config switches (mutes, density) `configLead` s (default
 * 1.25, measured), prompt/style changes `promptLead` s (default 4; styles morph
 * gradually). Timing follows the audio received (48 kHz stereo s16),
 * interpolated between Lyria's 2 s chunks, so cues fire within ~50 ms.
 *
 * Each take is written raw (<outDir>/take-N.raw.wav, pre-roll included) and
 * beat-aligned (<outDir>/take-N.wav): trimmed so video frame 0 sits on a
 * downbeat of the requested BPM, `duration` + 2 s long, with the beat phase
 * found from the drum onsets. A take-N.json records what happened.
 */
import { writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

type Cue = { at: number; prompts?: { text: string; weight: number }[]; config?: Record<string, unknown> };
type Sheet = {
  bpm: number; duration: number; preroll?: number; scale?: string; cues: Cue[];
  /** Seconds early to send, measured: hard switches (mutes) land ~1.25 s later, style prompts morph over ~4 s. */
  configLead?: number; promptLead?: number; lead?: number;
};

const [cuesPath, outDir, ...flags] = process.argv.slice(2);
if (!cuesPath || !outDir) {
  console.error("usage: bun scripts/lyria-score.ts <cues.json> <outDir> [--takes=3] [--seed=N]");
  process.exit(2);
}
const flag = (k: string) => flags.find((f) => f.startsWith(`--${k}=`))?.split("=")[1];
const sheet = JSON.parse(readFileSync(cuesPath, "utf8")) as Sheet;
const TAKES = Number(flag("takes") ?? 3);
const SEED0 = flag("seed") ? Number(flag("seed")) : Math.floor(Math.random() * 1e9);
const RATE = 48000;
const BYTES_PER_SEC = RATE * 2 * 2;
const preroll = sheet.preroll ?? 8;
const configLead = sheet.configLead ?? sheet.lead ?? 1.25;
const promptLead = sheet.promptLead ?? sheet.lead ?? 4;
const KEY = process.env.GEMINI_API_KEY;
if (!KEY) throw new Error("GEMINI_API_KEY is not set");
mkdirSync(outDir, { recursive: true });

const wav = (pcm: Buffer) => {
  const h = Buffer.alloc(44);
  h.write("RIFF", 0); h.writeUInt32LE(36 + pcm.length, 4); h.write("WAVE", 8); h.write("fmt ", 12);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(2, 22); h.writeUInt32LE(RATE, 24);
  h.writeUInt32LE(BYTES_PER_SEC, 28); h.writeUInt16LE(4, 32); h.writeUInt16LE(16, 34); h.write("data", 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
};

/** One take: connect, perform the cue sheet, return the raw PCM (pre-roll included). */
const perform = (seed: number) =>
  new Promise<{ pcm: Buffer; log: string[] }>((resolve, reject) => {
    const ws = new WebSocket(`wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1alpha.GenerativeService.BidiGenerateMusic?key=${KEY}`);
    const chunks: Buffer[] = [];
    const log: string[] = [];
    let bytes = 0;
    let lastChunkAt = 0; // wall clock of the last chunk, to interpolate between 2 s chunks
    const total = preroll + sheet.duration + 3; // a little tail for the fade
    // Each cue becomes up to two events: its prompts (sent promptLead early) and its config (configLead early).
    type Ev = { t: number; kind: "prompts" | "config"; cue: Cue };
    const events: Ev[] = [];
    for (const c of sheet.cues) {
      if (c.prompts) events.push({ t: preroll + c.at - promptLead, kind: "prompts", cue: c });
      if (c.config) events.push({ t: preroll + c.at - configLead, kind: "config", cue: c });
    }
    events.sort((a, b) => a.t - b.t);
    let next = 0;
    // Config updates replace the whole config, so merge and always resend everything.
    let config: Record<string, unknown> = { bpm: sheet.bpm, seed, ...(sheet.scale ? { scale: sheet.scale } : {}) };
    const send = (o: unknown) => ws.send(JSON.stringify(o));
    const clock = () => bytes / BYTES_PER_SEC + (lastChunkAt ? (Date.now() - lastChunkAt) / 1000 : 0);
    const fire = (ev: Ev, when: number) => {
      if (ev.kind === "prompts") send({ clientContent: { weightedPrompts: ev.cue.prompts } });
      else {
        config = { ...config, ...ev.cue.config };
        send({ musicGenerationConfig: config });
      }
      log.push(`${when.toFixed(2)}s (video ${(when - preroll).toFixed(2)}s, wanted ${(ev.t - preroll).toFixed(2)}): ${ev.kind} for cue @${ev.cue.at}s ${ev.kind === "prompts" ? ev.cue.prompts!.map((p) => p.text).join(" + ") : JSON.stringify(ev.cue.config)}`);
    };
    // Fire due events every 50 ms, on the interpolated audio clock (not only when a chunk lands).
    const tick = setInterval(() => {
      if (!lastChunkAt) return;
      const t = clock();
      while (next < events.length && events[next].t <= t) fire(events[next++], t);
    }, 50);
    const finish = (err?: Error) => {
      clearInterval(tick);
      clearTimeout(timer);
      if (err) reject(err);
      else resolve({ pcm: Buffer.concat(chunks), log });
    };
    const timer = setTimeout(() => {
      ws.close();
      finish(new Error("timed out"));
    }, (total + 60) * 1000);
    ws.onopen = () => send({ setup: { model: "models/lyria-realtime-exp" } });
    ws.onmessage = (e) => {
      const m = JSON.parse(typeof e.data === "string" ? e.data : Buffer.from(e.data as ArrayBuffer).toString("utf8"));
      if (m.setupComplete) {
        // Everything due at or before the start goes in before PLAY.
        while (next < events.length && events[next].t <= 0) fire(events[next++], 0);
        send({ musicGenerationConfig: config });
        send({ playbackControl: "PLAY" });
      }
      if (m.filteredPrompt) log.push(`FILTERED: ${JSON.stringify(m.filteredPrompt)}`);
      for (const c of m.serverContent?.audioChunks ?? []) {
        const b = Buffer.from(c.data, "base64");
        chunks.push(b);
        bytes += b.length;
        lastChunkAt = Date.now();
        if (bytes / BYTES_PER_SEC >= total) {
          ws.close();
          finish();
        }
      }
    };
    ws.onerror = (e) => log.push(`ws error: ${(e as ErrorEvent).message}`);
    ws.onclose = (e) => {
      if (bytes / BYTES_PER_SEC < total) finish(new Error(`closed early (${e.code} ${e.reason}) after ${(bytes / BYTES_PER_SEC).toFixed(1)}s`));
    };
  });

/**
 * Where the beats fall: an onset envelope (rise in short-window energy, 10 ms
 * hops), folded onto the beat period; the strongest phase wins. Searched over
 * the video part only, after the drums come in.
 */
const beatPhase = (pcm: Buffer, from: number, to: number, bpm: number) => {
  const hop = RATE / 100;
  const frames = Math.floor(pcm.length / 4);
  const env: number[] = [];
  let prev = 0;
  for (let i = 0; i + hop <= frames; i += hop) {
    let e = 0;
    for (let j = i; j < i + hop; j++) {
      const l = pcm.readInt16LE(j * 4);
      const r = pcm.readInt16LE(j * 4 + 2);
      e += (l * l + r * r) / 2;
    }
    e = Math.sqrt(e / hop);
    env.push(Math.max(0, e - prev));
    prev = e;
  }
  const period = (60 / bpm) * 100; // in hops
  let best = 0;
  let bestScore = -1;
  for (let ph = 0; ph < period; ph++) {
    let s = 0;
    for (let t = from * 100 + ph; t < to * 100 && t < env.length; t += period) s += env[Math.round(t)] ?? 0;
    if (s > bestScore) {
      bestScore = s;
      best = ph;
    }
  }
  return best / 100; // seconds into the beat period
};

for (let k = 1; k <= TAKES; k++) {
  const seed = SEED0 + k - 1;
  process.stdout.write(`take ${k} (seed ${seed})… `);
  try {
    const { pcm, log } = await perform(seed);
    writeFileSync(join(outDir, `take-${k}.raw.wav`), wav(pcm));
    // Put video frame 0 on the beat nearest to the planned start.
    const beat = 60 / sheet.bpm;
    const phase = beatPhase(pcm, preroll + 2, preroll + sheet.duration - 3, sheet.bpm);
    const planned = preroll;
    const aligned = phase + Math.round((planned - phase) / beat) * beat;
    const start = Math.round(aligned * RATE) * 4;
    const len = Math.round((sheet.duration + 2) * RATE) * 4;
    writeFileSync(join(outDir, `take-${k}.wav`), wav(pcm.subarray(start, start + len)));
    writeFileSync(join(outDir, `take-${k}.json`), JSON.stringify({ seed, phase, trimmedAt: aligned, shift: aligned - planned, log }, null, 2));
    console.log(`ok · beat phase ${phase.toFixed(2)}s, frame 0 at ${aligned.toFixed(2)}s of the raw take (shift ${(aligned - planned).toFixed(2)}s)`);
  } catch (e) {
    console.log(`FAILED: ${(e as Error).message}`);
  }
}
