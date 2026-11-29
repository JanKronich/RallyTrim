"""Review data of a video (labels/manual/<video key>.json): read, check, migrate and save it safely.

Format version 2:
    {"version": 2, "video": "...", "rev": 7, "fully_reviewed": false,
     "rallies": [{"id": "r1a2b3c", "start": 12.0, "end": 19.5, "status": "pending|accepted|rejected",
                  "source": "model|manual", "confidence": 0.93, "margin": 0.31, "edited": false, "auto": false, "star": false}],
     "cuts": [{"start": 0.0, "end": 41.5}], "params": {"min_len": 3.0}}

- rev counts the saves. A save must name the revision it was based on; if the file changed in the meantime
  (second tab, background detection) the save is refused with a conflict instead of silently overwriting.
- Older files (no version) are read as version 2: every rally gets an id; its origin stays unknown (no source).
- Files are written to a temporary file first and then swapped in, so a crash never leaves half a file."""
import json
import os
import secrets
import threading
import time
from pathlib import Path

from . import model

VERSION = 2
STATUSES = ("pending", "accepted", "rejected")
SOURCES = ("model", "manual")
_lock = threading.RLock()  # one writer at a time (requests and background jobs)


class Conflict(Exception):
    """The review was changed elsewhere since the client loaded it."""

    def __init__(self, current: dict):
        super().__init__("review changed in the meantime")
        self.current = current


def new_id() -> str:
    return "r" + secrets.token_hex(3)


def _num(x, default=None):
    try:
        x = float(x)
    except (TypeError, ValueError):
        return default
    return x if x == x and abs(x) != float("inf") else default


def clean_rally(r: dict) -> dict | None:
    """A checked copy of one rally, or None if it is unusable (missing times, end before start)."""
    if not isinstance(r, dict):
        return None
    start, end = _num(r.get("start")), _num(r.get("end"))
    if start is None or end is None:
        return None
    start = round(max(0.0, start), 2)
    end = round(end, 2)
    if end - start < 0.1:
        return None
    out = {"id": str(r.get("id") or new_id())[:32], "start": start, "end": end,
           "status": r.get("status") if r.get("status") in STATUSES else "pending"}
    if r.get("source") in SOURCES:
        out["source"] = r["source"]
    conf = _num(r.get("confidence"))
    if conf is not None:
        out["confidence"] = round(min(1.0, max(0.0, conf)), 3)
    margin = _num(r.get("margin"))
    if margin is not None:
        out["margin"] = round(min(1.0, max(-1.0, margin)), 3)
    if r.get("edited"):
        out["edited"] = True
    if r.get("star"):
        out["star"] = True  # highlight: goes into the "Best of" export
    if r.get("auto") and out["status"] == "accepted":  # taken over in bulk as "sure", not looked at yet
        out["auto"] = True
    return out


def clean_cuts(cuts) -> list[dict]:
    """Checked, sorted cut ranges; overlapping ones are merged."""
    out = []
    for c in cuts or []:
        if not isinstance(c, dict):
            continue
        a, b = _num(c.get("start")), _num(c.get("end"))
        if a is None or b is None or b - a < 0.1:
            continue
        out.append({"start": round(max(0.0, a), 2), "end": round(b, 2)})
    out.sort(key=lambda c: c["start"])
    merged = []
    for c in out:
        if merged and c["start"] <= merged[-1]["end"]:
            merged[-1]["end"] = max(merged[-1]["end"], c["end"])
        else:
            merged.append(c)
    return merged


def normalize(d: dict) -> dict:
    """Bring any review (old or new format) into checked version-2 form. Unknown extra keys are kept."""
    out = {k: v for k, v in d.items() if k not in ("rallies", "cuts")}
    out["version"] = VERSION
    out["rev"] = int(_num(d.get("rev"), 0))
    out["fully_reviewed"] = bool(d.get("fully_reviewed"))
    rallies, seen = [], set()
    for r in d.get("rallies") or []:
        c = clean_rally(r)
        if c is None:
            continue
        while c["id"] in seen:  # ids must be unique within the video
            c["id"] = new_id()
        seen.add(c["id"])
        rallies.append(c)
    out["rallies"] = sorted(rallies, key=lambda r: (r["start"], r["end"]))
    out["cuts"] = clean_cuts(d.get("cuts"))
    return out


def path(video: Path) -> Path:
    return model.manual_labels_path(video)


def load(video: Path) -> dict | None:
    p = path(video)
    if not p.exists():
        return None
    with _lock:
        return normalize(json.loads(p.read_text(encoding="utf-8")))


def _write(p: Path, data: dict):
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_name(p.name + ".tmp")
    tmp.write_text(json.dumps(data, indent=1, ensure_ascii=False), encoding="utf-8")
    for attempt in range(20):  # Windows: the target can be locked for a moment (virus scanner, reader)
        try:
            os.replace(tmp, p)
            return
        except PermissionError:
            if attempt == 19:
                raise
            time.sleep(0.05)


def video_ref(video: Path) -> str:
    root = model.ROOT
    video = Path(video)
    return video.relative_to(root).as_posix() if video.is_relative_to(root) else str(video)


def save(video: Path, data: dict, base_rev: int | None = None) -> dict:
    """Check and store a review; returns what was stored (with the new revision).
    base_rev: the revision the change was based on; None skips the check (server-side updates under update())."""
    with _lock:
        cur = load(video)
        cur_rev = cur["rev"] if cur else 0
        if base_rev is not None and cur is not None and int(base_rev) != cur_rev:
            raise Conflict(cur)
        d = normalize({**(cur or {}), **data})
        d["rev"] = cur_rev + 1
        d["video"] = video_ref(video)
        d["saved"] = time.strftime("%Y-%m-%dT%H:%M:%S")
        _write(path(video), d)
        return d


def backup(video: Path) -> Path | None:
    """Move the review of a video to labels/manual/_ersetzt/ (not read by the training) and return the new path.
    Nothing is deleted for good: copy the file back to labels/manual to restore it."""
    with _lock:
        p = path(video)
        if not p.exists():
            return None
        target = p.parent / "_ersetzt"
        target.mkdir(parents=True, exist_ok=True)
        dest = target / f"{p.stem}-{time.strftime('%Y%m%d-%H%M%S')}.json"
        os.replace(p, dest)
        return dest


def update(video: Path, fn) -> dict:
    """Read-modify-write under the lock: fn(review or None) -> new review dict."""
    with _lock:
        return save(video, fn(load(video)))
