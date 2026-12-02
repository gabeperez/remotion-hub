"""Cut a soundtrack to picture from several Lyria RealTime takes.

Live generation can't hit a frame (it reacts ~1.25 s after a command, give or
take), so sync is made in the edit, the way an editor would:

 1. Every take is loudness-matched. For each scene, each take is scored on how
    well it fits that scene: energy vs the scene's target, drums present when
    they should be, no dropouts. A dynamic program picks one take per scene,
    with a small cost for switching takes.
 2. Splices happen exactly on the scene cuts (all on the beat grid), with a
    10 ms crossfade, so the music changes when the picture does.
 3. Optional "air" before a drop (the last half beat goes silent), then
    frame-exact sound design: synthesized impacts, risers and reverse swells,
    plus sample SFX, at the animation's own frames.

  python3 scripts/lyria-edit.py <edit.json>

edit.json (paths relative to it):
  { "fps": 30, "bpm": 120, "takes": ["pool/take-1.wav", ...], "out": "edit.wav",
    "scenes": [ { "id": "intro", "from": 0, "to": 45, "energy": 0.6, "drums": 0 }, ... ],
    "air": [45],                                   # frames: silence the half beat before
    "fx": [ { "at": 45, "kind": "impact", "gain": 0.9 },
            { "at": 45, "kind": "riser", "len": 1.5, "gain": 0.5 },   # ends at `at`
            { "at": 385, "file": "../../public/sfx/mouse-click.wav", "gain": 0.4 } ],
    "fade": { "from": 1000, "to": 1095 } }
Writes the mix plus <out>.json explaining every choice.
"""
import json
import os
import sys
import wave

import numpy as np

SR = 48000


def read(path):
    with wave.open(path) as w:
        sr, ch, n = w.getframerate(), w.getnchannels(), w.getnframes()
        a = np.frombuffer(w.readframes(n), dtype=np.int16).astype(np.float32) / 32768
    a = a.reshape(-1, ch)
    if ch == 1:
        a = np.repeat(a, 2, axis=1)
    if sr != SR:  # linear resample is fine for short SFX
        t = np.arange(int(len(a) * SR / sr)) * sr / SR
        a = np.stack([np.interp(t, np.arange(len(a)), a[:, c]) for c in range(2)], axis=1)
    return a


def write(path, a):
    a = np.clip(a, -1, 1)
    with wave.open(path, "wb") as w:
        w.setnchannels(2)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes((a * 32767).astype(np.int16).tobytes())


def rms_windows(a, hop):
    n = len(a) // hop
    m = a[: n * hop].reshape(n, hop, 2)
    return np.sqrt((m**2).mean(axis=(1, 2)))


def lowpass(a, hz):
    """Cheap lowpass: moving average ~1/hz long, mono."""
    n = max(1, int(SR / hz))
    m = a.mean(axis=1)
    c = np.cumsum(np.insert(m, 0, 0.0))
    y = (c[n:] - c[:-n]) / n
    return np.stack([y, y], axis=1)


def onset_strength(a, beat_samples, ref=None):
    """Fraction of beats with a kick-like transient: onsets in the low end
    (< ~150 Hz), so a pulsing synth arpeggio doesn't count as drums. `ref` is
    the whole take's low-end level, so a quiet section's small bumps don't count."""
    hop = SR // 100
    env = rms_windows(lowpass(a, 150), hop)
    flux = np.maximum(0, np.diff(env, prepend=env[:1]))
    per = beat_samples // hop
    if per == 0 or len(flux) < per:
        return 0.0
    beats = [flux[i : i + per].max() for i in range(0, len(flux) - per + 1, per)]
    ref = (ref if ref is not None else np.median(env)) + 1e-6
    return float(np.mean([b > 0.35 * ref for b in beats]))


def warp_to_grid(a, bpm, tmpdir):
    """Pull the music's kicks onto the video's beat grid (like Ableton warp
    markers): find the kick nearest each grid beat (within 90 ms), then let
    rubberband's R3 engine stretch between them. Pitch is untouched; stretches
    are a few percent. Returns (audio, report)."""
    import subprocess

    hop = SR // 200  # 5 ms
    env = rms_windows(lowpass(a, 150), hop)
    flux = np.maximum(0, np.diff(env, prepend=env[:1]))
    thresh = np.median(flux[flux > 0]) * 6 if (flux > 0).any() else 0
    beat = SR * 60 / bpm
    win = int(0.09 * SR / hop)
    pairs = []
    errs_before = []
    g = 0.0
    while g < len(a) - SR * 0.2:
        c = int(g / hop)
        lo, hi = max(0, c - win), min(len(flux), c + win + 1)
        if hi > lo:
            i = lo + int(np.argmax(flux[lo:hi]))
            if flux[i] > thresh:
                src = i * hop
                errs_before.append(abs(src - g) / SR * 1000)
                if not pairs or (src > pairs[-1][0] + SR * 0.1 and g > pairs[-1][1]):
                    pairs.append((int(src), int(round(g))))
        g += beat
    if len(pairs) < 4:
        return a, {"warped": False, "reason": "too few kicks found"}
    n = len(a)
    mp = [(0, 0)] + [p for p in pairs if 0 < p[0] < n - 1 and 0 < p[1] < n - 1] + [(n - 1, n - 1)]
    src_wav, out_wav, map_txt = (os.path.join(tmpdir, f) for f in ("warp-in.wav", "warp-out.wav", "warp-map.txt"))
    write(src_wav, a * 0.5)  # headroom for the stretcher
    open(map_txt, "w").write("\n".join(f"{s} {t}" for s, t in mp) + "\n")
    r = subprocess.run(["rubberband", "-3", "-q", "-M", map_txt, "-t", "1", src_wav, out_wav], capture_output=True, text=True)
    if r.returncode != 0:
        return a, {"warped": False, "reason": r.stderr.strip()[-200:]}
    out = read(out_wav) * 2.0
    out = out[:n] if len(out) >= n else np.concatenate([out, np.zeros((n - len(out), 2), dtype=out.dtype)])
    eb = np.array(errs_before)
    return out, {"warped": True, "markers": len(mp) - 2, "medianErrorBeforeMs": round(float(np.median(eb)), 1), "within20msBefore": round(float((eb <= 20).mean() * 100), 1)}


# ── sound design, synthesized (royalty-free) ──
rng = np.random.default_rng(3)


def impact(sec=1.6):
    t = np.arange(int(SR * sec)) / SR
    f = 55 * np.exp(-t * 2.2) + 32  # sub sweeping down
    sub = np.sin(2 * np.pi * np.cumsum(f) / SR) * np.exp(-t * 3.0)
    noise = rng.standard_normal(len(t)) * np.exp(-t * 18) * 0.5
    click = np.zeros_like(t)
    click[: int(SR * 0.004)] = np.hanning(int(SR * 0.004) * 2)[: int(SR * 0.004)]
    s = np.tanh(1.6 * (sub + noise + click))
    return np.stack([s, s], axis=1) * 0.9


def riser(sec=1.5):
    n = int(SR * sec)
    t = np.arange(n) / SR
    x = rng.standard_normal(n)
    # one-pole lowpass whose cutoff sweeps up: bright by the end
    out = np.zeros(n)
    y = 0.0
    cut = np.linspace(0.02, 0.6, n) ** 2
    for i in range(n):
        y += cut[i] * (x[i] - y)
        out[i] = y
    tone = np.sin(2 * np.pi * np.cumsum(np.linspace(200, 1400, n)) / SR) * 0.25
    s = (out * 1.8 + tone) * (t / sec) ** 2.2
    return np.stack([s * 0.95, s], axis=1)


def swell(sec=1.0):
    r = impact(sec)[::-1] * 0.6  # reversed hit: sucks into the downbeat
    return r


def whoosh(sec=0.45):
    n = int(SR * sec)
    x = rng.standard_normal(n)
    env = np.sin(np.linspace(0, np.pi, n)) ** 2
    y = np.convolve(x, np.ones(24) / 24, mode="same") * env * 1.5
    return np.stack([y, y], axis=1)


SYNTH = {"impact": impact, "riser": riser, "swell": swell, "whoosh": whoosh}


def main(cfg_path):
    base = os.path.dirname(os.path.abspath(cfg_path))
    cfg = json.load(open(cfg_path))
    fps, bpm = cfg["fps"], cfg["bpm"]
    f2s = lambda f: int(round(f / fps * SR))
    beat = int(SR * 60 / bpm)
    total = f2s(max(s["to"] for s in cfg["scenes"]))
    loaded = [(p, read(os.path.join(base, p))) for p in cfg["takes"]]
    short = [p for p, t in loaded if len(t) < total]
    if short:
        print("skipping takes shorter than the video:", ", ".join(short))
    names = [p for p, t in loaded if len(t) >= total]
    takes = [t for p, t in loaded if len(t) >= total]
    print(f"{len(takes)} takes, {total / SR:.1f} s")

    # 0. beat-align (optional): shift each take so its kick grid starts on frame 0
    if cfg.get("alignBeats"):
        hop = SR // 100
        per = int(round(100 * 60 / bpm))
        for i, t in enumerate(takes):
            env = rms_windows(lowpass(t[: SR * 30], 150), hop)
            flux = np.maximum(0, np.diff(env, prepend=env[:1]))
            ph = max(range(per), key=lambda p: flux[p::per][2:].sum())
            shift = ph * hop
            takes[i] = np.concatenate([t[shift:], np.zeros((shift, 2), dtype=t.dtype)])
            print(f"  {names[i]}: beat grid starts {ph * 10} ms in, shifted")

    # 1. loudness-match: same median level (0.5 s windows) across takes
    for i, t in enumerate(takes):
        med = np.median(rms_windows(t[:total], SR // 2)) + 1e-6
        takes[i] = t * (0.12 / med)

    # 2. score each (scene, take)
    scenes = cfg["scenes"]
    lowref = [float(np.median(rms_windows(lowpass(t[:total], 150), SR // 100))) for t in takes]
    cost = np.zeros((len(scenes), len(takes)))
    why = [[None] * len(takes) for _ in scenes]
    for si, s in enumerate(scenes):
        a, b = f2s(s["from"]), f2s(s["to"])
        for ti, t in enumerate(takes):
            seg = t[a:b]
            w = rms_windows(seg, SR // 4)
            level = float(w.mean() / 0.12)  # 1.0 = the take's typical level
            drums = onset_strength(seg, beat, lowref[ti])
            dropout = int((w < 0.2 * 0.12).sum()) if s.get("energy", 1) >= 0.4 else 0
            c = (level - s.get("energy", 1)) ** 2 * 4 + (drums - s.get("drums", 1)) ** 2 * 1.5 + dropout * 3
            cost[si, ti] = c
            why[si][ti] = {"level": round(level, 2), "drums": round(drums, 2), "dropouts": dropout, "cost": round(c, 3)}

    # 3. dynamic program: best take per scene, switching costs a little
    SWITCH = cfg.get("switchCost", 0.35)
    n, k = cost.shape
    acc = cost[0].copy()
    back = np.zeros((n, k), dtype=int)
    for si in range(1, n):
        prev = acc[:, None] + SWITCH * (1 - np.eye(k))
        back[si] = prev.argmin(axis=0)
        acc = prev.min(axis=0) + cost[si]
    pick = [int(acc.argmin())]
    for si in range(n - 1, 0, -1):
        pick.append(int(back[si][pick[-1]]))
    pick = pick[::-1]

    # 4. splice on the cuts (10 ms equal-power crossfade)
    out = np.zeros((total + SR * 2, 2), dtype=np.float32)
    xf = int(SR * 0.01)
    for si, s in enumerate(scenes):
        a, b = f2s(s["from"]), f2s(s["to"])
        src = takes[pick[si]]
        end = b + (xf if si < n - 1 else len(src) - b)
        seg = src[a:min(end, len(src))].copy()
        if si > 0 and pick[si] != pick[si - 1]:
            ramp = np.sin(np.linspace(0, np.pi / 2, xf))[:, None]
            seg[:xf] *= ramp
            out[a : a + xf] *= ramp[::-1]
            out[a : a + len(seg)] += seg
        elif si > 0:
            out[a + xf : a + len(seg)] = seg[xf:]
        else:
            out[: len(seg)] = seg

    # 4a. warp the music bed onto the beat grid (before any sound design, which is already exact)
    warp_report = None
    if cfg.get("warp"):
        import tempfile

        with tempfile.TemporaryDirectory() as td:
            out, warp_report = warp_to_grid(out, bpm, td)
        print(f"warp: {warp_report}")

    # 4b. energy arc: per-scene gain, constant or [start, end] ramp (the
    # generator plays every section at about the same loudness).
    for s in scenes:
        g = s.get("gain")
        if g is None:
            continue
        a, b = f2s(s["from"]), f2s(s["to"])
        g0, g1 = (g, g) if isinstance(g, (int, float)) else g
        out[a:b] *= np.linspace(g0, g1, b - a, dtype=np.float32)[:, None]

    # 5. air before drops: the last half beat goes silent (short fades, no clicks)
    for f in cfg.get("air", []):
        b = f2s(f)
        a = b - beat // 2
        g = np.ones(b - a)
        fade = int(SR * 0.015)
        g[:fade] = np.linspace(1, 0, fade)
        g[fade:] = 0
        out[a:b] *= g[:, None]

    # 6. sound design at exact frames
    for fx in cfg.get("fx", []):
        if "file" in fx:
            s = read(os.path.join(base, fx["file"]))
        else:
            s = SYNTH[fx["kind"]](fx["len"]) if "len" in fx else SYNTH[fx["kind"]]()
        at = f2s(fx["at"])
        # risers and swells END on the frame; everything else starts on it
        if fx.get("kind") in ("riser", "swell"):
            at -= len(s)
        at = max(0, at)
        out[at : at + len(s)] += s[: len(out) - at] * fx.get("gain", 0.5)

    # 7. fade out
    if "fade" in cfg:
        a, b = f2s(cfg["fade"]["from"]), f2s(cfg["fade"]["to"])
        out[a:b] *= np.linspace(1, 0, b - a)[:, None] ** 1.5
        out[b:] = 0

    # Level by loudness, not by the loudest hit: the music bed sits at a fixed
    # RMS, and a soft limiter rounds off impacts instead of the whole mix ducking.
    bed = rms_windows(out[:total], SR // 2)
    out *= cfg.get("level", 0.2) / (np.median(bed[bed > 1e-4]) + 1e-9)
    knee = 0.7
    over = np.abs(out) > knee
    out[over] = np.sign(out[over]) * (knee + (1 - knee) * np.tanh((np.abs(out[over]) - knee) / (1 - knee)))
    out *= 0.95
    dest = os.path.join(base, cfg["out"])
    write(dest, out[: total + SR])
    report = {s["id"]: {"take": names[pick[i]], "scores": {names[t]: why[i][t] for t in range(k)}} for i, s in enumerate(scenes)}
    if warp_report:
        report["_warp"] = warp_report
    json.dump(report, open(dest + ".json", "w"), indent=2)
    for i, s in enumerate(scenes):
        w = why[i][pick[i]]
        print(f"{s['id']:8} -> {names[pick[i]]:16} level {w['level']:.2f} (want {s.get('energy',1)}), drums {w['drums']:.2f} (want {s.get('drums',1)}), dropouts {w['dropouts']}")
    print(f"wrote {dest}")


if __name__ == "__main__":
    main(sys.argv[1])
