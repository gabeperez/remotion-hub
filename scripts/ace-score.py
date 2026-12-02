"""Score a video with ACE-Step 1.5, locally (Apple Silicon: MPS + MLX).

  uv run --project ~/code/ACE-Step-1.5 python scripts/ace-score.py <ace.json>

ace.json (paths relative to it):
  { "out": "ace", "takes": 4, "seed": 930,
    "caption": "...", "structure": "[Intro]\\n[Drop]\\n...", "bpm": 120, "key": "F minor",
    "timesig": "4", "duration": 38.5,
    "repaint": [ { "from": 31.5, "to": 38.5, "caption": "outro, drums drop out" }, ... ] }

1. text2music: exact duration, BPM, key, time signature, instrumental, with the
   section tags in `structure` as the arrangement guide.
2. repaint: each listed window [from, to) (in seconds, i.e. the video's cut
   times) is regenerated with its own caption while the audio around it stays,
   so sections are pinned to the cuts instead of wherever the model put them.
Writes <out>/take-N.wav (final), <out>/take-N.base.wav, and <out>/takes.json.
"""
import json
import os
import shutil
import sys
import time

ACE = os.path.expanduser("~/code/ACE-Step-1.5")
sys.path.insert(0, ACE)
for k in ("http_proxy", "https_proxy", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"):
    os.environ.pop(k, None)

from acestep.handler import AceStepHandler  # noqa: E402
from acestep.inference import GenerationConfig, GenerationParams, generate_music  # noqa: E402
from acestep.llm_inference import LLMHandler  # noqa: E402


def main(cfg_path):
    base = os.path.dirname(os.path.abspath(cfg_path))
    cfg = json.load(open(cfg_path))
    out = os.path.join(base, cfg.get("out", "ace"))
    os.makedirs(out, exist_ok=True)
    work = os.path.join(out, "_work")

    t0 = time.time()
    dit = AceStepHandler()
    msg, ok = dit.initialize_service(project_root=ACE, config_path=cfg.get("model", "acestep-v15-turbo"), device="auto", offload_to_cpu=False)
    if not ok:
        sys.exit(f"DiT init failed: {msg}")
    llm = LLMHandler()
    msg, ok = llm.initialize(checkpoint_dir=os.path.join(ACE, "checkpoints"), lm_model_path=cfg.get("lm", "acestep-5Hz-lm-0.6B"), backend="mlx", device="auto", offload_to_cpu=False, dtype=None)
    if not ok:
        sys.exit(f"LM init failed: {msg}")
    print(f"models ready in {time.time() - t0:.0f}s", flush=True)

    common = dict(bpm=cfg["bpm"], keyscale=cfg.get("key", ""), timesignature=cfg.get("timesig", "4"), vocal_language="unknown", shift=3.0, inference_steps=cfg.get("steps", 8))
    report = []
    n = cfg.get("takes", 4)
    seed0 = cfg.get("seed", 930)
    for k in range(1, n + 1):
        seed = seed0 + k - 1
        t = time.time()
        params = GenerationParams(task_type="text2music", caption=cfg["caption"], lyrics=cfg.get("structure", "[Instrumental]"), instrumental=True, duration=cfg["duration"], seed=seed, thinking=True, **common)
        res = generate_music(dit, llm, params, GenerationConfig(batch_size=1, use_random_seed=False, seeds=[seed], audio_format="wav"), save_dir=work)
        if not res.success:
            print(f"take {k}: text2music failed: {res.error}", flush=True)
            continue
        path = res.audios[0]["path"]
        base_wav = os.path.join(out, f"take-{k}.base.wav")
        shutil.copy(path, base_wav)
        steps = [f"text2music seed {seed} ({time.time() - t:.0f}s)"]
        cur = base_wav
        for r_i, r in enumerate(cfg.get("repaint", [])):
            t = time.time()
            p = GenerationParams(task_type="repaint", src_audio=cur, repainting_start=r["from"], repainting_end=r["to"], chunk_mask_mode="explicit", caption=r["caption"], lyrics="[Instrumental]", instrumental=True, seed=seed + 1000 * (r_i + 1), **common)
            rr = generate_music(dit, llm, p, GenerationConfig(batch_size=1, use_random_seed=False, seeds=[seed + 1000 * (r_i + 1)], audio_format="wav"), save_dir=work)
            if not rr.success:
                steps.append(f"repaint {r['from']}-{r['to']} FAILED: {rr.error}")
                continue
            nxt = os.path.join(out, f"take-{k}.r{r_i + 1}.wav")
            shutil.copy(rr.audios[0]["path"], nxt)
            cur = nxt
            steps.append(f"repaint {r['from']}-{r['to']}s ({time.time() - t:.0f}s)")
        final = os.path.join(out, f"take-{k}.wav")
        shutil.copy(cur, final)
        report.append({"take": k, "seed": seed, "file": os.path.basename(final), "steps": steps, "meta": {x: res.audios[0]["params"].get(x) for x in ("bpm", "keyscale", "duration")}})
        print(f"take {k}: " + " · ".join(steps), flush=True)
    json.dump(report, open(os.path.join(out, "takes.json"), "w"), indent=2)
    shutil.rmtree(work, ignore_errors=True)


if __name__ == "__main__":
    main(sys.argv[1])
