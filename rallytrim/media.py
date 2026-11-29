"""Video facts (duration) and thumbnail sheets for the timeline and the video library, made with ffmpeg.

Thumbnails: one small picture every THUMB_INTERVAL seconds, 160 px wide, packed into sheets of COLS x ROWS pictures
(output/<video key>.thumbs/sheet_001.jpg ...). Only key frames are decoded, so a 5-minute 1080p video takes a few
seconds. The pictures are exact to about one key-frame interval, which is plenty for finding your way."""
import json
import math
import shutil
import subprocess
from pathlib import Path

from . import embed

THUMB_INTERVAL = 2.0
COLS = ROWS = 10
THUMB_W = 160
_probe_cache: dict = {}


def _stamp(video: Path) -> tuple:
    st = Path(video).stat()
    return str(Path(video).resolve()), st.st_size, st.st_mtime_ns


def duration(video: Path) -> float | None:
    """Length in seconds (ffprobe), cached in memory. None if the file cannot be read."""
    key = _stamp(video)
    if key in _probe_cache:
        return _probe_cache[key]
    try:
        out = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", str(video)],
                             capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=30).stdout.strip()
        d = float(out)
    except (ValueError, OSError, subprocess.SubprocessError):
        d = None
    _probe_cache[key] = d
    return d


def thumbs_dir(video: Path) -> Path:
    return embed.ROOT / "output" / f"{embed.video_key(video)}.thumbs"


def thumbs_meta(video: Path) -> dict | None:
    p = thumbs_dir(video) / "meta.json"
    return json.loads(p.read_text(encoding="utf-8")) if p.exists() else None


def make_thumbs(video: Path, progress=None) -> dict:
    """Create the thumbnail sheets (in a temporary folder that is swapped in when complete)."""
    import cv2

    final = thumbs_dir(video)
    tmp = final.with_name(final.name + ".tmp")
    shutil.rmtree(tmp, ignore_errors=True)
    tmp.mkdir(parents=True)
    total = duration(video) or 0
    cmd = ["ffmpeg", "-v", "error", "-nostdin", "-y", "-skip_frame", "nokey", "-i", str(video), "-an",
           "-vf", f"fps=1/{THUMB_INTERVAL:g},scale={THUMB_W}:-2,tile={COLS}x{ROWS}", "-q:v", "5",
           "-progress", "pipe:1", str(tmp / "sheet_%03d.jpg")]
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding="utf-8", errors="replace")
    for line in proc.stdout:  # "out_time_us=12345678" lines tell how far ffmpeg is
        if progress and total and line.startswith("out_time_us="):
            try:
                progress(int(line.split("=")[1]) / 1e6 / total, "Vorschaubilder")
            except ValueError:
                pass
    err = proc.stderr.read()
    if proc.wait() != 0:
        shutil.rmtree(tmp, ignore_errors=True)
        raise RuntimeError(f"ffmpeg konnte keine Vorschaubilder erzeugen: {err.strip()[:300]}")
    sheets = sorted(tmp.glob("sheet_*.jpg"))
    if not sheets:
        shutil.rmtree(tmp, ignore_errors=True)
        raise RuntimeError("ffmpeg hat keine Vorschaubilder erzeugt.")
    h, w = cv2.imread(str(sheets[0])).shape[:2]
    count = min(len(sheets) * COLS * ROWS, int(total // THUMB_INTERVAL) + 1) if total else len(sheets) * COLS * ROWS
    meta = {"interval": THUMB_INTERVAL, "cols": COLS, "rows": ROWS, "w": w // COLS, "h": h // ROWS,
            "sheets": len(sheets), "count": count, "duration": total}
    (tmp / "meta.json").write_text(json.dumps(meta), encoding="utf-8")
    shutil.rmtree(final, ignore_errors=True)
    tmp.rename(final)
    return meta


def poster(meta: dict, at: float = 0.2) -> dict:
    """Where the library card picture sits in the sheets: a frame at `at` of the video (avoids black first frames)."""
    i = min(meta["count"] - 1, max(0, math.floor(meta["count"] * at)))
    per = meta["cols"] * meta["rows"]
    return {"sheet": i // per + 1, "col": i % per % meta["cols"], "row": i % per // meta["cols"]}
