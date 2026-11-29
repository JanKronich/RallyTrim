"""Which detector finds your rallies best? Leave-one-video-out on the fully reviewed videos (labels/manual).

Every candidate is trained on the other videos only and judged on the held-out one, against your own decisions:
  matched = proposals that fit one of your rallies with IoU >= 0.5 (one-to-one), missed = your rallies no proposal
  touches with IoU >= 0.3, AUC = frame-level separation of 'rally' and 'no rally'.
Candidates work on the cached image embeddings (output/<key>.emb2.npy), so nothing is decoded again.

Usage: python scripts/model_compare.py [repository root] [candidate names ...]"""
import json
import sys
from pathlib import Path

import numpy as np
from sklearn.decomposition import PCA
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import roc_auc_score

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from rallytrim.detect import match_iou, propose  # noqa: E402
from rallytrim.embed import FPS, video_key  # noqa: E402
from rallytrim.model import make_features, manual_frame_labels  # noqa: E402

ROOT = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).resolve().parents[1]
ONLY = sys.argv[2:]
MIN_LEN = 3.0


def load_videos():
    out = []
    for p in sorted((ROOT / "labels" / "manual").glob("*.json")):
        d = json.loads(p.read_text(encoding="utf-8"))
        if not d.get("fully_reviewed"):
            continue
        v = Path(d["video"]) if Path(d["video"]).is_absolute() else ROOT / d["video"]
        if not v.exists():
            continue
        cache = ROOT / "output" / f"{video_key(v)}.emb2.npy"
        if cache.exists():
            E = np.load(cache)
            out.append({"name": v.stem, "E": E, "y": manual_frame_labels(len(E), d), "d": d})
    return out


# ---- candidates: fit(train videos) -> predict(video) -> per-frame probabilities --------------------------------
def lr_baseline(train, test):
    X = np.vstack([make_features(v["E"])[v["y"] >= 0] for v in train])
    y = np.concatenate([v["y"][v["y"] >= 0] for v in train])
    return LogisticRegression(C=0.5, max_iter=3000).fit(X, y).predict_proba(make_features(test["E"]))[:, 1]


def _context(Z, offsets=(-4, -2, 0, 2, 4)):
    n = len(Z)
    parts = [Z[np.clip(np.arange(n) + o, 0, n - 1)] for o in offsets]
    parts.append(np.abs(Z[np.clip(np.arange(n) + 1, 0, n - 1)] - Z[np.clip(np.arange(n) - 1, 0, n - 1)]))
    return np.hstack(parts)


def lr_context(train, test, dims=96):
    pca = PCA(dims, random_state=0).fit(np.vstack([v["E"] for v in train]))
    X = np.vstack([_context(pca.transform(v["E"]))[v["y"] >= 0] for v in train])
    y = np.concatenate([v["y"][v["y"] >= 0] for v in train])
    mu, sd = X.mean(0), X.std(0) + 1e-6
    clf = LogisticRegression(C=0.05, max_iter=4000).fit((X - mu) / sd, y)
    return clf.predict_proba((_context(pca.transform(test["E"])) - mu) / sd)[:, 1]


def cnn(train, test, dims=128, steps=600, seeds=(0, 1, 2), crop=240):
    """Small dilated 1D-CNN over the embedding sequence: sees about +-7 s around each frame."""
    import torch
    import torch.nn as nn

    dev = "cuda" if torch.cuda.is_available() else "cpu"
    pca = PCA(dims, random_state=0).fit(np.vstack([v["E"] for v in train]))
    Z = [pca.transform(v["E"]) for v in train]
    mu = np.vstack(Z).mean(0); sd = np.vstack(Z).std(0) + 1e-6
    seqs = [torch.tensor((z - mu) / sd, dtype=torch.float32, device=dev).T for z in Z]
    labs = [torch.tensor(v["y"], dtype=torch.float32, device=dev) for v in train]
    zt = torch.tensor((pca.transform(test["E"]) - mu) / sd, dtype=torch.float32, device=dev).T[None]
    preds = []
    for seed in seeds:
        torch.manual_seed(seed); rng = np.random.default_rng(seed)
        net = nn.Sequential(
            nn.Dropout(0.2), nn.Conv1d(dims, 64, 5, padding=2), nn.ReLU(),
            nn.Conv1d(64, 64, 5, padding=4, dilation=2), nn.ReLU(), nn.Dropout(0.2),
            nn.Conv1d(64, 64, 5, padding=8, dilation=4), nn.ReLU(),
            nn.Conv1d(64, 1, 1)).to(dev)
        opt = torch.optim.AdamW(net.parameters(), lr=2e-3, weight_decay=1e-2)
        for _ in range(steps):
            xs, ys = [], []
            for _ in range(8):
                k = rng.integers(len(seqs)); n = seqs[k].shape[1]
                a = rng.integers(0, max(1, n - crop))
                xs.append(seqs[k][:, a:a + crop]); ys.append(labs[k][a:a + crop])
            L = min(x.shape[1] for x in xs)
            x = torch.stack([x[:, :L] for x in xs]); y = torch.stack([y[:L] for y in ys])
            x = x + 0.1 * torch.randn_like(x)
            out = net(x)[:, 0]
            m = y >= 0
            loss = nn.functional.binary_cross_entropy_with_logits(out[m], y[m])
            opt.zero_grad(); loss.backward(); opt.step()
        net.eval()
        with torch.no_grad():
            preds.append(torch.sigmoid(net(zt)[0, 0]).cpu().numpy())
    return np.mean(preds, 0)


CANDIDATES = {"lr": lr_baseline, "lr_context": lr_context, "cnn": cnn}


def judge(p, v):
    cuts = v["d"].get("cuts", [])
    props = propose(p, FPS, MIN_LEN, cuts)
    acc = [(r["start"], r["end"]) for r in v["d"]["rallies"] if r["status"] == "accepted"]

    class R:
        def __init__(s, a, b): s.start, s.end = a, b
    tp, n_pred, n_gt = match_iou([R(r["start"], r["end"]) for r in props], acc, 0.5)
    iou = lambda a0, a1, b0, b1: max(0, min(a1, b1) - max(a0, b0)) / max(1e-9, max(a1, b1) - min(a0, b0))
    missed = sum(1 for a, b in acc if not any(iou(r["start"], r["end"], a, b) >= 0.3 for r in props))
    keep = v["y"] >= 0
    auc = roc_auc_score(v["y"][keep], p[keep]) if len(set(v["y"][keep])) == 2 else float("nan")
    return {"tp": tp, "pred": n_pred, "gt": n_gt, "missed": missed, "auc": auc}


if __name__ == "__main__":
    videos = load_videos()
    print("videos:", [v["name"] for v in videos])
    names = ONLY or list(CANDIDATES)
    total = {n: {"tp": 0, "pred": 0, "gt": 0, "missed": 0} for n in names}
    for i, held in enumerate(videos):
        train = [v for j, v in enumerate(videos) if j != i]
        line = f"{held['name'][:24]:24s}"
        for n in names:
            r = judge(CANDIDATES[n](train, held), held)
            for k in total[n]:
                total[n][k] += r[k]
            line += f" | {n}: {r['tp']:3d}/{r['pred']:3d} ok, {r['missed']:2d} of {r['gt']:3d} missed, AUC {r['auc']:.3f}"
        print(line, flush=True)
    print()
    for n, t in total.items():
        print(f"{n:11s} matched {t['tp']} of {t['gt']} rallies ({t['tp'] / t['gt'] * 100:.0f} %), proposals {t['pred']} "
              f"(precision {t['tp'] / max(1, t['pred']) * 100:.0f} %), missed {t['missed']}")
