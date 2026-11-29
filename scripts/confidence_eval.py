"""Which proposals can be called "sure", and where do missed rallies hide? Measured on your own reviews.

Leave-one-video-out over the fully reviewed videos (labels/manual): the model is trained on the other videos only,
then the proposals for the held-out video are compared with your decisions there.
1. Confidence measures for a proposal: how well do they separate proposals you accepted from the others (AUC),
   and how many proposals are above a cut-off with a given precision.
2. Missed rallies: your accepted rallies that no proposal covers. Would proposals at a lower threshold ("ghosts")
   find them, and how many false ghosts would that cost?

Usage: python scripts/confidence_eval.py [repository root with labels/ and output/]"""
import json
import sys
from pathlib import Path

import numpy as np
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import roc_auc_score

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from rallytrim.detect import otsu, propose  # noqa: E402
from rallytrim.embed import FPS, video_key  # noqa: E402
from rallytrim.model import make_features, manual_frame_labels  # noqa: E402

ROOT = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).resolve().parents[1]
MIN_LEN = 3.0


def iou(a0, a1, b0, b1):
    inter = max(0.0, min(a1, b1) - max(a0, b0))
    return inter / max(1e-9, max(a1, b1) - min(a0, b0))


videos = []
for p in sorted((ROOT / "labels" / "manual").glob("*.json")):
    d = json.loads(p.read_text(encoding="utf-8"))
    if not d.get("fully_reviewed"):
        continue
    v = Path(d["video"]) if Path(d["video"]).is_absolute() else ROOT / d["video"]
    if not v.exists():
        continue
    cache = ROOT / "output" / f"{video_key(v)}.emb2.npy"
    if not cache.exists():
        print("no analysis cached, skipped:", v.name)
        continue
    E = np.load(cache)
    videos.append({"name": v.name, "X": make_features(E), "y": manual_frame_labels(len(E), d), "d": d})
print("videos:", [x["name"] for x in videos])

rows, ghosts = [], []
for i, held in enumerate(videos):
    X = np.vstack([v["X"][v["y"] >= 0] for j, v in enumerate(videos) if j != i])
    y = np.concatenate([v["y"][v["y"] >= 0] for j, v in enumerate(videos) if j != i])
    p = LogisticRegression(C=0.5, max_iter=3000).fit(X, y).predict_proba(held["X"])[:, 1]
    sm = np.convolve(p, np.ones(3) / 3, mode="same")
    thr = otsu(sm)
    cuts = held["d"].get("cuts", [])
    acc = [(r["start"], r["end"]) for r in held["d"]["rallies"] if r["status"] == "accepted"]
    t = np.arange(len(p)) / FPS
    props = propose(p, FPS, MIN_LEN, cuts, thr)
    covered = set()
    for r in props:
        best = max((iou(r["start"], r["end"], a, b) for a, b in acc), default=0)
        for k, (a, b) in enumerate(acc):
            if iou(r["start"], r["end"], a, b) >= 0.3:
                covered.add(k)
        core = sm[(t >= r["start"] + 1.0) & (t < r["end"])]  # without the 1-s lead-in
        core = core if len(core) else sm[(t >= r["start"]) & (t < r["end"])]
        rows.append({"video": held["name"], "ok": best >= 0.5, "touch": best > 0, "mean": r["confidence"],
                     "core": float(core.mean()), "q20": float(np.quantile(core, 0.2)),
                     "frac": float((core > thr).mean()), "margin": float(core.mean() - thr), "dur": r["end"] - r["start"]})
    missed = [k for k in range(len(acc)) if k not in covered]
    for f in (0.5, 0.6, 0.7, 0.8):  # ghost threshold = f * normal threshold
        low = propose(p, FPS, MIN_LEN, cuts, thr * f)
        cand = [g for g in low if not any(g["start"] < r["end"] and r["start"] < g["end"] for r in props)]
        hits = sum(1 for k in missed if any(iou(g["start"], g["end"], *acc[k]) >= 0.3 for g in cand))
        ghosts.append({"video": held["name"], "f": f, "missed": len(missed), "found": hits, "ghosts": len(cand),
                       "minutes": len(p) / FPS / 60})

ok = np.array([r["ok"] for r in rows])
print(f"\n{len(rows)} proposals, {ok.sum()} match one of your rallies (IoU >= 0.5), {(~ok).sum()} do not")
for m in ("mean", "core", "q20", "frac", "margin"):
    vals = np.array([r[m] for r in rows])
    print(f"  AUC {m:6s} {roc_auc_score(ok, vals):.3f}")

best = max(("mean", "core", "q20", "frac", "margin"), key=lambda m: roc_auc_score(ok, [r[m] for r in rows]))
vals = np.array([r[best] for r in rows])
print(f"\ncut-off on '{best}': share of proposals above it and precision there")
for c in np.quantile(vals, [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7]):
    sel = vals >= c
    print(f"  >= {c:.3f}: {sel.mean() * 100:5.1f} % of proposals, precision {ok[sel].mean() * 100:5.1f} % ({(~ok[sel]).sum()} wrong)")
for target in (0.97, 0.98, 0.99):
    cands = [c for c in np.unique(vals) if ok[vals >= c].mean() >= target]
    if cands:
        c = min(cands)
        print(f"  lowest cut-off with precision >= {target:.0%}: {c:.3f} -> {(vals >= c).mean() * 100:.1f} % of proposals")

print("\nmissed rallies and ghosts (sum over videos)")
for f in (0.5, 0.6, 0.7, 0.8):
    g = [x for x in ghosts if x["f"] == f]
    mins = sum(x["minutes"] for x in g)
    print(f"  ghost threshold {f:.1f} x normal: found {sum(x['found'] for x in g)} of {sum(x['missed'] for x in g)} missed, "
          f"{sum(x['ghosts'] for x in g)} ghosts ({sum(x['ghosts'] for x in g) / mins:.2f} per minute)")

print("\nper video: proposals / matching (IoU>=0.5) / touching a rally of yours, and your rallies / missed")
for name in dict.fromkeys(r["video"] for r in rows):
    rs = [r for r in rows if r["video"] == name]
    g = next(x for x in ghosts if x["video"] == name)
    acc_n = sum(1 for v in videos if v["name"] == name for r in v["d"]["rallies"] if r["status"] == "accepted")
    print(f"  {name:26s} {len(rs):3d} / {sum(r['ok'] for r in rs):3d} / {sum(r['touch'] for r in rs):3d}   yours {acc_n:3d}, missed {g['missed']:3d}")
