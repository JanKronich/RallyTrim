"""Turn ball-hit onsets into rally segments (hit chains), with lead-in padding and a minimum length."""
from dataclasses import dataclass

import numpy as np


@dataclass
class Rally:
    start: float
    end: float
    hits: int

    @property
    def duration(self) -> float:
        return self.end - self.start


def hit_chains(onsets: np.ndarray, max_gap: float = 1.8, min_hits: int = 4, pad_start: float = 1.0, pad_end: float = 0.8):
    """Group consecutive onsets whose spacing stays below max_gap; keep chains with at least min_hits."""
    rallies, cur = [], []
    for t in onsets:
        if cur and t - cur[-1] > max_gap:
            if len(cur) >= min_hits:
                rallies.append(Rally(max(0.0, cur[0] - pad_start), cur[-1] + pad_end, len(cur)))
            cur = []
        cur.append(t)
    if len(cur) >= min_hits:
        rallies.append(Rally(max(0.0, cur[0] - pad_start), cur[-1] + pad_end, len(cur)))
    return rallies


def subtract_cuts(start: float, end: float, cuts) -> list[tuple[float, float]]:
    """The parts of [start, end] that lie outside all cut ranges ({"start","end"} dicts)."""
    parts = [(start, end)]
    for c in cuts:
        nxt = []
        for a, b in parts:
            if c["end"] <= a or c["start"] >= b:
                nxt.append((a, b))
                continue
            if c["start"] > a:
                nxt.append((a, c["start"]))
            if c["end"] < b:
                nxt.append((c["end"], b))
        parts = nxt
    return parts


def otsu(values: np.ndarray, bins: int = 64) -> float:
    """Threshold that best separates the two modes of a score distribution (per-video calibration)."""
    hist, edges = np.histogram(values, bins=bins, range=(0, 1))
    centers = (edges[:-1] + edges[1:]) / 2
    w0 = np.cumsum(hist)
    w1 = w0[-1] - w0
    m0 = np.cumsum(hist * centers) / np.maximum(w0, 1)
    m1 = (np.sum(hist * centers) - np.cumsum(hist * centers)) / np.maximum(w1, 1)
    return float(centers[np.argmax(w0 * w1 * (m0 - m1) ** 2)])


def segments_from_probs(p: np.ndarray, fps: float, thr: float | None = 0.5, smooth: int = 3, bridge: float = 2.0,
                        pad_start: float = 1.0, min_len: float = 3.0, end_thr: float | None = None, pad_end: float = 0.0):
    """Frame probabilities -> rallies runs of 'playing' frames, start padded, short ones dropped.

    thr=None picks the threshold per video with Otsu's method.
    end_thr: after finding the runs with `thr`, let each run's end go on while the curve stays above end_thr (a lower
    threshold), but never into the next run: if it would reach it, it ends at the lowest point between the two.
    So a strict thr can separate glued rallies without cutting off their ends. pad_end: extra seconds at the end,
    never into the next rally."""
    sm = np.convolve(p, np.ones(smooth) / smooth, mode="same") if smooth > 1 else p
    if thr is None:
        thr = otsu(sm)
    on = sm > thr
    runs, i = [], 0
    while i < len(on):
        if on[i]:
            j = i
            while j < len(on) and on[j]:
                j += 1
            runs.append([i, j])
            i = j
        else:
            i += 1
    merged = []
    for r in runs:
        if merged and (r[0] - merged[-1][1]) / fps <= bridge:
            merged[-1][1] = r[1]
        else:
            merged.append(r)
    core_end = [r[1] for r in merged]  # where play ends by the main threshold: the minimum length is judged on this
    if end_thr is not None and end_thr < thr:
        for k, r in enumerate(merged):
            limit = merged[k + 1][0] if k + 1 < len(merged) else len(sm)
            b = r[1]
            while b < limit and sm[b] > end_thr:
                b += 1
            if k + 1 < len(merged) and b >= limit:  # runs into the next rally: end at the lowest point between them
                gap = sm[r[1]:limit]
                b = r[1] + int(np.argmin(gap)) if len(gap) else r[1]
            r[1] = b
    out = []
    for k, (a, b) in enumerate(merged):
        start, end = max(0.0, a / fps - pad_start), b / fps + pad_end
        if k + 1 < len(merged):  # neither the after-roll nor the next lead-in may make two rallies overlap
            end = min(end, max(b / fps, merged[k + 1][0] / fps - pad_start))
        end = min(end, len(sm) / fps)
        if core_end[k] / fps - start >= min_len:  # the after-roll and the longer end do not make a short burst a rally
            out.append(Rally(start, end, int(b - a)))
    return out


# A proposal counts as "sure" when its margin reaches this value. Measured with scripts/confidence_eval.py
# (leave-one-video-out on 6 fully reviewed videos, 2026-11-15): from 0.22 on, 97 % of the proposals matched a rally
# of the user (IoU >= 0.5) - but only about 6 % of all proposals got there. The margin separates right from wrong
# only moderately (AUC 0.79), so "sure" is kept strict.
SURE_MARGIN = 0.22


# Strictness ("Trennschärfe", -2 .. +2) shifts the per-video threshold in steps of STRICT_STEP. A higher threshold
# separates rallies better; a lower one glues neighbouring rallies together over the short pauses. Measured on 6 fully
# reviewed videos (leave-one-video-out, 2026-11-15): threshold + 1 step found as many rallies (57 % vs 56 %) with clearly
# better precision (62 % vs 55 %); lower thresholds were much worse (37 %). So the default (strictness 0) is Otsu + 1 step.
STRICT_STEP = 0.06
STRICT_DEFAULT_SHIFT = 1
# The stricter threshold also cut off the ends of rallies, worst in videos whose curve is low overall (one phone video:
# 1.5 s on average). Since 0.11.2 the ends go on down to the plain per-video threshold, plus an after-roll (Nachlauf).
# Measured (6 reviewed videos, leave-one-video-out): ends more than 1 s too early 10 % -> 5-7 %, found rallies unchanged.
END_PAD = 0.5
# Changes whenever the way proposals are made changes: open proposals made with an older one are renewed on opening.
ALGO_VERSION = 2


def propose(p: np.ndarray, fps: float, min_len: float = 3.0, cuts=(), thr: float | None = None,
            strictness: int = 0, end_pad: float = END_PAD) -> list[dict]:
    """Rally proposals for the review: cut ranges count as 'no play' and no proposal reaches into them.
    The threshold is chosen per video (Otsu) from the frames outside the cut ranges only: counting a long cut
    warm-up as "no play" shifted it so far that one phone video got 0 of 75 rallies (fixed in 0.11).
    confidence = mean smoothed probability inside the proposal without its 1-s lead-in;
    margin = confidence minus the threshold of this video (the best of the measures tried, see SURE_MARGIN)."""
    p = np.asarray(p, float).copy()
    t = np.arange(len(p)) / fps
    inside = np.ones(len(p), bool)
    for c in cuts:
        cut = (t >= c["start"]) & (t < c["end"])
        p[cut] = 0.0
        inside &= ~cut
    sm = np.convolve(p, np.ones(3) / 3, mode="same")
    end_thr = None
    if thr is None:  # automatic per video; strictness shifts it (an explicit threshold is used as given)
        base = otsu(sm[inside]) if inside.any() else otsu(sm)
        thr = base + STRICT_STEP * (STRICT_DEFAULT_SHIFT + strictness)
        end_thr = min(base, thr)
    thr = float(np.clip(thr, 0.02, 0.98))
    out = []
    for r in segments_from_probs(p, fps, thr=thr, bridge=1.0, min_len=min_len, end_thr=end_thr, pad_end=end_pad):
        for a, b in subtract_cuts(r.start, r.end, cuts):
            if b - a < min_len:
                continue
            core = sm[(t >= a + 1.0) & (t < b)]
            core = core if len(core) else sm[(t >= a) & (t < b)]
            conf = float(core.mean()) if len(core) else 0.0
            out.append({"start": round(a, 2), "end": round(b, 2), "status": "pending", "source": "model",
                        "confidence": round(conf, 3), "margin": round(conf - thr, 3)})
    return out


def match_iou(pred, gt, thr: float = 0.5):
    """Greedy one-to-one matching at the given IoU; returns (true positives, n pred, n gt)."""
    used, tp = set(), 0
    for g0, g1 in gt:
        best, bj = 0.0, None
        for j, r in enumerate(pred):
            if j in used:
                continue
            inter = max(0.0, min(r.end, g1) - max(r.start, g0))
            iou = inter / (max(r.end, g1) - min(r.start, g0))
            if iou > best:
                best, bj = iou, j
        if bj is not None and best >= thr:
            used.add(bj)
            tp += 1
    return tp, len(pred), len(gt)


def evaluate(pred, gt, min_len=4.0):
    """Recall of GT rallies (any overlap >=50% of the GT rally) and precision of predictions >= min_len."""
    def overlap(a0, a1, b0, b1):
        return max(0.0, min(a1, b1) - max(a0, b0))

    hit = sum(1 for a, b in gt if sum(overlap(r.start, r.end, a, b) for r in pred) >= 0.5 * (b - a))
    long_pred = [r for r in pred if r.duration >= min_len]
    ok = sum(1 for r in long_pred if sum(overlap(r.start, r.end, a, b) for a, b in gt) >= 0.5 * r.duration)
    return hit, len(gt), ok, len(long_pred)

