"""Does learning while you review help? Simulation on the fully reviewed videos (labels/manual).

For every video: the model is trained on the other videos (as in the app: PCA + logistic regression). Then the
first part of the video counts as reviewed: the app knows your decisions there (confirmed rallies, rejected ones and
the moments just before and after each confirmed rally as pause, exactly as model.manual_frame_labels builds them).
Only the rest of the video is judged, against your final decisions there.

Usage: python scripts/learning_eval.py [repository root] [share reviewed, default 0.15]"""
import sys
from pathlib import Path

import numpy as np
from sklearn.decomposition import PCA
from sklearn.linear_model import LogisticRegression

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from scripts.model_compare import load_videos  # noqa: E402
from rallytrim import model  # noqa: E402
from rallytrim.detect import match_iou, propose  # noqa: E402
from rallytrim.embed import FPS  # noqa: E402

ROOT = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).resolve().parents[1]
SHARE = float(sys.argv[2]) if len(sys.argv) > 2 else 0.15


class R:
    def __init__(self, a, b):
        self.start, self.end = a, b


def judge(p, v, t_from):
    cuts = list(v["d"].get("cuts", [])) + [{"start": 0.0, "end": t_from}]
    props = propose(p, FPS, 3.0, cuts)
    acc = [(r["start"], r["end"]) for r in v["d"]["rallies"] if r["status"] == "accepted" and r["start"] >= t_from]
    return match_iou([R(r["start"], r["end"]) for r in props], acc, 0.5)


if __name__ == "__main__":
    sys.argv = sys.argv[:2]  # load_videos reads the root from argv
    import scripts.model_compare as mc
    mc.ROOT = ROOT
    videos = load_videos()
    feats = {v["name"]: model.make_features(v["E"]) for v in videos}
    pca = PCA(model.PCA_DIMS, random_state=0).fit(np.vstack(list(feats.values()))[::3])
    Z = {k: pca.transform(F) for k, F in feats.items()}
    tot = {"without": [0, 0, 0], "with": [0, 0, 0]}
    for i, held in enumerate(videos):
        train = [v for j, v in enumerate(videos) if j != i]
        X = np.vstack([Z[v["name"]][v["y"] >= 0] for v in train])
        y = np.concatenate([v["y"][v["y"] >= 0] for v in train])
        t = np.arange(len(held["E"])) / FPS
        start = max([c["end"] for c in held["d"].get("cuts", []) if c["start"] < 1] + [0])
        t_from = start + SHARE * (t[-1] - start)
        known = dict(held["d"], fully_reviewed=False,
                     rallies=[r for r in held["d"]["rallies"] if r["status"] in ("accepted", "rejected") and r["end"] <= t_from])
        yh = model.manual_frame_labels(len(t), known)
        res = {}
        for mode in ("without", "with"):
            if mode == "with" and yh is not None:
                m = yh >= 0
                Xa, ya = np.vstack([X, Z[held["name"]][m]]), np.concatenate([y, yh[m]])
                w = np.concatenate([np.ones(len(y)), np.full(int(m.sum()), model.ADAPT_WEIGHT)])
            else:
                Xa, ya, w = X, y, np.ones(len(y))
            p = LogisticRegression(C=model.C, max_iter=3000).fit(Xa, ya, sample_weight=w).predict_proba(Z[held["name"]])[:, 1]
            res[mode] = judge(p, held, t_from)
            tot[mode] = [a + b for a, b in zip(tot[mode], res[mode])]
        print(f"{held['name'][:26]:26s} without: {res['without'][0]:3d}/{res['without'][1]:3d} of {res['without'][2]:3d}   "
              f"with learning: {res['with'][0]:3d}/{res['with'][1]:3d} of {res['with'][2]:3d}", flush=True)
    for mode, (tp, n, g) in tot.items():
        print(f"{mode:8s}: found {tp} of {g} rallies ({tp / g * 100:.0f} %), precision {tp / max(1, n) * 100:.0f} %")
