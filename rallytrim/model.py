"""Frame classifier: embeddings (+ temporal change) -> P(rally in play), trained on your reviews.

Own model: the image features are reduced to PCA_DIMS dimensions and a logistic regression is trained on
them. The bundle (models/rally_model.joblib, never part of the repository) also keeps the reduced training data, so
that the model can be re-trained in about a second for one video, with your decisions in that video weighted strongly
("learning while you review"). Compare candidates with scripts/model_compare.py and scripts/learning_eval.py.

Base model: until MIN_OWN_VIDEOS videos are finished, the shipped models/base_model.npz is used. It holds only the
weights of a logistic regression trained on a few table tennis videos - no images and no training data."""
import json
from pathlib import Path

import joblib
import numpy as np
from sklearn.decomposition import PCA
from sklearn.linear_model import LogisticRegression

from . import embed
from .embed import FPS, video_embeddings, video_key

ROOT = Path(__file__).resolve().parents[1]
LABELS = ROOT / "labels"
BASE_PATH = ROOT / "models" / "base_model.npz"        # shipped weights, used until there is an own model
BUNDLE_PATH = ROOT / "models" / "rally_model.joblib"  # current model incl. reduced training data
PCA_DIMS = 256
MIN_OWN_VIDEOS = 3      # finished videos needed before an own model replaces the base model
C = 0.5
ADAPT_WEIGHT = 20.0     # how much your decisions in the open video count compared with the other videos
ADAPT_MIN_RALLIES = 3   # learning for one video starts once this many Ballwechsel are confirmed in it
PAUSE_NEAR = (0.5, 3.0)  # seconds before/after a confirmed rally that count as pause in a partly reviewed video
# In a partly reviewed video, decisions on long proposals you did not edit are left out: a 40-s proposal confirmed or
# rejected as a whole usually contains both play and pause. Measured (scripts/learning_eval.py style simulation,
# first 8 proposals decided with K/X only): learning then helped (52 -> 59 % found) instead of hurting (45 %).
LEARN_MAX_UNEDITED = 12.0


def make_features(E: np.ndarray) -> np.ndarray:
    chg = np.zeros_like(E)
    chg[1:-1] = np.abs(E[2:] - E[:-2])
    return np.hstack([E, chg])


def frame_labels(n: int, rallies) -> np.ndarray:
    t = np.arange(n) / FPS
    return np.array([any(a <= s < b for a, b in rallies) for s in t], float)


def manual_labels_path(video: Path) -> Path:
    return LABELS / "manual" / f"{video_key(video)}.json"


def manual_frame_labels(n: int, data: dict, pauses: bool = True) -> np.ndarray | None:
    """Frame labels from a review: 1 in accepted rallies, 0 in rejected ones. Elsewhere: 0 if the whole video was
    reviewed, else -1 (ignored).
    In a partly reviewed video the moments just before and after a confirmed rally count as pause (pauses=True):
    without them the model only sees rallies of that video and learns little (measured, see module text).
    Cut ranges (intro, breaks between sets) are ignored (-1) in every case. None if nothing has been reviewed yet."""
    rallies = [r for r in data.get("rallies", []) if r.get("status") in ("accepted", "rejected")]
    if not data.get("fully_reviewed"):
        rallies = [r for r in rallies if r["end"] - r["start"] <= LEARN_MAX_UNEDITED or r.get("edited") or r.get("source") == "manual"]
    cuts = data.get("cuts", [])
    if not rallies and not data.get("fully_reviewed"):
        return None
    t = np.arange(n) / FPS
    if data.get("fully_reviewed"):
        y = np.zeros(n)
    else:
        y = np.full(n, -1.0)
        if pauses:
            a, b = PAUSE_NEAR
            for r in rallies:
                if r["status"] == "accepted":
                    y[(t >= r["start"] - b) & (t < r["start"] - a)] = 0.0
                    y[(t >= r["end"] + a) & (t < r["end"] + b)] = 0.0
    for r in rallies:
        y[(t >= r["start"]) & (t < r["end"])] = 1.0 if r["status"] == "accepted" else 0.0
    for c in cuts:
        y[(t >= c["start"]) & (t < c["end"])] = -1.0
    return y


def _embeddings_for_key(key: str, video: Path | None):
    """Embeddings of a reviewed video; from the cache if the video file is gone (moved or deleted)."""
    if video is not None and video.exists():
        return video_embeddings(video)
    cache = embed.ROOT / "output" / f"{key}.emb2.npy"
    return np.load(cache) if cache.exists() else None


def _reviews() -> dict:
    """All stored reviews: video key -> (video path or None, review)."""
    out = {}
    for p in sorted((LABELS / "manual").glob("*.json")):
        d = json.loads(p.read_text(encoding="utf-8"))
        out[p.stem] = ((ROOT / d["video"]).resolve() if d.get("video") else None, d)
    return out


def finished_videos() -> int:
    return sum(1 for _, d in _reviews().values() if d.get("fully_reviewed"))


def ready_for_own_model() -> bool:
    """An own model may replace the base model once enough videos are finished (always, if there is no base model)."""
    return BUNDLE_PATH.exists() or not BASE_PATH.exists() or finished_videos() >= MIN_OWN_VIDEOS


def training_data():
    """All reviewed videos: list of (key, features, labels)."""
    out = []
    for key, (video, review) in _reviews().items():
        E = _embeddings_for_key(key, video)
        if E is None:
            continue  # neither the video nor its analysis is there any more
        labels = manual_frame_labels(len(E), review)
        if labels is not None:
            out.append((key, make_features(E), labels))
    return out


def train_all(out: Path | None = None) -> dict:
    """Train on every reviewed video and store the bundle (PCA + classifier + reduced training data).
    Returns {"skipped": True, ...} while the base model is still the better choice."""
    out = out or BUNDLE_PATH
    if not ready_for_own_model():
        return {"skipped": True, "videos": finished_videos(), "frames": 0}
    data = training_data()
    if not data:
        raise RuntimeError("Keine geprüften Videos zum Lernen gefunden.")
    X = np.vstack([F[y >= 0] for _, F, y in data])
    rng = np.random.default_rng(0)
    sample = X[rng.choice(len(X), min(len(X), 40000), replace=False)]
    pca = PCA(PCA_DIMS, random_state=0).fit(sample)
    Z = pca.transform(X).astype(np.float32)
    y = np.concatenate([lab[lab >= 0] for _, _, lab in data])
    keys = np.concatenate([np.full(int((lab >= 0).sum()), key) for key, _, lab in data])
    clf = LogisticRegression(C=C, max_iter=3000).fit(Z, y)
    out.parent.mkdir(exist_ok=True)
    joblib.dump({"version": 2, "pca": pca, "clf": clf, "Z": Z, "y": y.astype(np.float32), "keys": keys}, out)
    _bundle_cache.clear()
    return {"skipped": False, "videos": len(data), "frames": int(len(y))}


def save_base_model(out: Path | None = None) -> int:
    """Write the weights-only base model from all reviewed videos (maintainer tool). Returns the number of videos."""
    data = training_data()
    X = np.vstack([F[y >= 0] for _, F, y in data])
    y = np.concatenate([lab[lab >= 0] for _, _, lab in data])
    clf = LogisticRegression(C=C, max_iter=3000).fit(X, y)
    out = out or BASE_PATH
    out.parent.mkdir(exist_ok=True)
    np.savez_compressed(out, coef=clf.coef_[0].astype(np.float32), intercept=clf.intercept_.astype(np.float32))
    return len(data)


_bundle_cache: dict = {}


def _bundle():
    if not BUNDLE_PATH.exists():
        return None
    stamp = model_stamp()
    if _bundle_cache.get("stamp") != stamp:
        _bundle_cache.clear()
        _bundle_cache.update(stamp=stamp, b=joblib.load(BUNDLE_PATH))
    return _bundle_cache["b"]


def has_bundle() -> bool:
    return BUNDLE_PATH.exists()


def model_stamp() -> str:
    """Changes whenever the model is retrained."""
    p = BUNDLE_PATH if BUNDLE_PATH.exists() else BASE_PATH
    st = p.stat()
    return f"{p.stem}-{st.st_mtime_ns}-{st.st_size}"


def base_probabilities(F: np.ndarray) -> np.ndarray:
    with np.load(BASE_PATH) as w:  # plain arrays: loading never runs code
        z = F @ w["coef"] + w["intercept"][0]
    return 1.0 / (1.0 + np.exp(-z))


def predict(video: Path, progress=None) -> np.ndarray:
    F = make_features(video_embeddings(video, progress))
    b = _bundle()
    if b is not None:
        return b["clf"].predict_proba(b["pca"].transform(F))[:, 1]
    if not BASE_PATH.exists():
        raise RuntimeError("Kein Erkennungsmodell vorhanden (models/base_model.npz fehlt).")
    return base_probabilities(F)


def can_adapt(review: dict | None) -> bool:
    return bool(review) and sum(1 for r in review.get("rallies", []) if r.get("status") == "accepted") >= ADAPT_MIN_RALLIES


def adapted(video: Path, review: dict, progress=None) -> np.ndarray | None:
    """Probabilities for one video from a model that also learned from your decisions in this very video."""
    b = _bundle()
    if b is None or not can_adapt(review):
        return None
    F = make_features(video_embeddings(video, progress))
    y = manual_frame_labels(len(F), review)
    if y is None or not (y == 0).any() or not (y == 1).any():
        return None
    Zv = b["pca"].transform(F)
    other = b["keys"] != video_key(video)  # its older labels in the bundle are replaced by the current ones
    m = y >= 0
    X = np.vstack([b["Z"][other], Zv[m]])
    yy = np.concatenate([b["y"][other], y[m]])
    w = np.concatenate([np.ones(int(other.sum())), np.full(int(m.sum()), ADAPT_WEIGHT)])
    clf = LogisticRegression(C=C, max_iter=3000).fit(X, yy, sample_weight=w)
    return clf.predict_proba(Zv)[:, 1]


_prob_cache: dict = {}  # (video key, kind) -> (stamp, probabilities)


def probabilities(video: Path, progress=None, review: dict | None = None) -> np.ndarray:
    """P(rally in play) per frame (FPS per second). With a review that has enough decisions, the model learns from
    them first (about a second). Results are kept in memory until the model or the review changes.
    Only the first call per video is slow (image analysis, cached on disk)."""
    key, stamp = video_key(video), model_stamp()
    if review is not None and can_adapt(review) and has_bundle():
        ck, st = (key, "adapted"), f"{stamp}|{review.get('rev')}"
        hit = _prob_cache.get(ck)
        if hit and hit[0] == st:
            return hit[1].copy()
        p = adapted(video, review, progress)
        if p is not None:
            _prob_cache[ck] = (st, p)
            return p.copy()
    ck = (key, "global")
    hit = _prob_cache.get(ck)
    if hit and hit[0] == stamp:
        return hit[1].copy()
    p = predict(video, progress=progress)
    if len(_prob_cache) > 60:
        _prob_cache.clear()
    _prob_cache[ck] = (stamp, p)
    return p.copy()
