"""Local review dashboard: check detected rallies in a video player, correct them, retrain the model.

Videos are addressed by their stable key (file name + short hash, see embed.video_key), never by a position in a
list, so adding a video can never make a page save its review into another video."""
import json
import queue
import threading
import time
import webbrowser
from pathlib import Path

from flask import Flask, Response, abort, jsonify, request, send_file

from . import embed, media, model, store
from .detect import ALGO_VERSION, END_PAD, STRICT_DEFAULT_SHIFT, STRICT_STEP, SURE_MARGIN, otsu, propose, subtract_cuts
from .embed import FPS, has_embeddings, video_key
from .jobs import PRIORITY_BACKGROUND, PRIORITY_NOW, JobManager
from .version import __version__, build_id

import numpy as np

RUNNING_BUILD = build_id()  # fingerprint of the code this server was started with
ROOT = Path(__file__).resolve().parents[1]
VIDEO_DIRS = [ROOT / "Videos"]
LIBRARY = ROOT / "labels" / "library.json"  # videos added through "Video öffnen" / "Ordner erkennen"
HIDDEN = ROOT / "labels" / "hidden.json"    # videos taken off the list (also those from Videos); file stays
VIDEO_EXTS = ("mp4", "mov", "mkv", "m4v")
app = Flask(__name__)
JOBS = JobManager(lanes=("gpu", "export", "media"))  # media: thumbnails, beside the GPU work
WEB = Path(__file__).with_name("web")
_batch = {"group": None, "n": 0}


# ---- videos ---------------------------------------------------------------------------------------------------
def library() -> list[Path]:
    if not LIBRARY.exists():
        return []
    return [Path(p) for p in json.loads(LIBRARY.read_text(encoding="utf-8")) if Path(p).exists()]


def hidden() -> set[str]:
    if not HIDDEN.exists():
        return set()
    try:
        return set(json.loads(HIDDEN.read_text(encoding="utf-8")))
    except (ValueError, OSError):
        return set()


def _write_hidden(items: set[str]):
    HIDDEN.parent.mkdir(exist_ok=True)
    HIDDEN.write_text(json.dumps(sorted(items), indent=1), encoding="utf-8")


def videos() -> list[Path]:
    found = []
    for d in VIDEO_DIRS:
        found += sorted(d.rglob("*.mp4"))
    found = [v for v in found if "output" not in v.parts]
    allv = found + [v for v in library() if v not in found]
    skip = hidden()
    return [v for v in allv if str(v.resolve()) not in skip]


_index_cache = {"at": 0.0, "index": {}}


def video_index(max_age: float = 2.0) -> dict[str, Path]:
    """Stable key -> video path, in display order. Cached briefly: the video element asks many times while seeking."""
    if time.time() - _index_cache["at"] > max_age:
        _index_cache["index"] = {video_key(v): v for v in videos()}
        _index_cache["at"] = time.time()
    return _index_cache["index"]


def video_by_key(key: str) -> Path:
    v = video_index().get(key) or video_index(max_age=0).get(key)  # retry fresh: the video may have just been added
    if v is None:
        abort(404)
    return v


def display_name(v: Path) -> str:
    return f"{v.parent.name}/{v.name}"


def add_to_library(paths: list[Path]):
    """Remember videos; ones that were taken off the list before come back (also those inside Videos)."""
    gone = hidden()
    back = {str(p.resolve()) for p in paths} & gone
    if back:
        _write_hidden(gone - back)
    known = set(videos())
    new = [p for p in paths if p not in known and not any(p.resolve() == q.resolve() for q in library())]
    if new:
        LIBRARY.parent.mkdir(exist_ok=True)
        LIBRARY.write_text(json.dumps([str(x) for x in library()] + [str(p) for p in new], indent=1), encoding="utf-8")
    _index_cache["at"] = 0.0


def pick(kind: str) -> str:
    """Native Windows dialog for a video file or a folder; returns '' if cancelled."""
    import subprocess

    if kind == "folder":
        dialog = "$f = New-Object System.Windows.Forms.FolderBrowserDialog; $f.Description = 'Ordner mit Videos auswaehlen'"
    else:
        dialog = ("$f = New-Object System.Windows.Forms.OpenFileDialog; $f.Filter = 'Videos|*.mp4;*.mov;*.mkv;*.m4v|Alle Dateien|*.*'; "
                  "$f.Title = 'Video auswaehlen'")
    ps = ("Add-Type -AssemblyName System.Windows.Forms; " + dialog + "; $top = New-Object System.Windows.Forms.Form -Property @{TopMost=$true}; "
          "if ($f.ShowDialog($top) -eq 'OK') { [Console]::OutputEncoding = [Text.Encoding]::UTF8; " + ("$f.SelectedPath" if kind == "folder" else "$f.FileName") + " }")
    return subprocess.run(["powershell", "-NoProfile", "-STA", "-Command", ps], capture_output=True, text=True, encoding="utf-8").stdout.strip()


# ---- detection --------------------------------------------------------------------------------------------------
def merge_proposals(review: dict | None, proposals: list[dict], after: float | None = None) -> list[dict]:
    """Keep every rally you decided on (accepted/rejected, also manual ones); replace the untouched proposals.
    after: only replace proposals from this time on (the part you are looking at stays as it is)."""
    old = (review or {}).get("rallies", [])
    kept = [r for r in old if r["status"] != "pending" or (after is not None and r["start"] < after)]
    new = [r for r in proposals if (after is None or r["start"] >= after)
           and not any(r["start"] < k["end"] and k["start"] < r["end"] for k in kept)]
    return sorted(kept + new, key=lambda r: r["start"])


def refresh(video: Path, min_len: float | None = None, progress=None, thr: float | None = None,
            strictness: int | None = None, after: float | None = None, adapt: bool = True,
            end_pad: float | None = None) -> dict:
    """(Re)compute the proposals of a video and store them. Slow only the first time (image analysis).
    adapt: let the model learn from your decisions in this video first (if there are enough).
    min_len / strictness: None = the values last used for this video."""
    current = store.load(video)
    params = (current or {}).get("params", {})
    min_len = params.get("min_len", 3.0) if min_len is None else min_len
    strictness = int(params.get("strictness", 0) if strictness is None else strictness)
    end_pad = float(params.get("end_pad", END_PAD) if end_pad is None else end_pad)
    use = current if adapt else None
    p = model.probabilities(video, progress=progress, review=use)
    learned = bool(use) and model.can_adapt(use) and model.has_bundle()

    def fn(review):
        review = review or {"fully_reviewed": False, "rallies": [], "cuts": []}
        review["rallies"] = merge_proposals(review, propose(p, FPS, min_len, review.get("cuts", []), thr, strictness, end_pad), after)
        review["params"] = {**review.get("params", {}), "min_len": min_len, "strictness": strictness, "end_pad": end_pad, "algo": ALGO_VERSION,
                            "model": model.model_stamp(), "learned": learned}
        return review

    return store.update(video, fn)


def detect_job(video: Path, min_len: float, priority: int = PRIORITY_NOW, group: str | None = None):
    return JOBS.submit(f"detect:{video_key(video)}", lambda report: (refresh(video, min_len, report), "ok")[1],
                       lane="gpu", priority=priority, label=video.name, group=group)


def job_state(name: str) -> dict:
    job = JOBS.get(name)
    if not job:
        return {"state": "idle", "msg": ""}
    out = job.public()
    if job.state == "queued":
        out["position"] = JOBS.position(name)
    return out


def _min_len(value, default: float = 3.0) -> float:
    try:
        return min(60.0, max(0.0, float(value)))
    except (TypeError, ValueError):
        return default


# ---- pages and API ----------------------------------------------------------------------------------------------
def _page(path: Path) -> Response:
    page = path.read_text(encoding="utf-8")
    page = page.replace("__VERSION__", __version__).replace("__BUILD__", RUNNING_BUILD)  # what this page was served with
    resp = Response(page, mimetype="text/html")
    resp.headers["Cache-Control"] = "no-cache"
    return resp


@app.get("/")
def index():
    return _page(WEB / "index.html")


@app.get("/web/<path:name>")
def web_file(name):
    """Scripts and styles of the dashboard; revalidated on every load so an update shows after F5."""
    f = (WEB / name).resolve()
    if not f.is_relative_to(WEB.resolve()) or not f.is_file():
        abort(404)
    resp = send_file(f, max_age=0)
    resp.headers["Cache-Control"] = "no-cache"
    return resp


@app.get("/api/version")
def api_version():
    """running = code this server was started with; disk = code on disk right now. They differ after an update."""
    disk = build_id()
    return jsonify({"version": __version__, "running": RUNNING_BUILD, "disk": disk, "outdated": RUNNING_BUILD != disk})


def health() -> list[dict]:
    """Does the computer have what the program needs? [{id, ok, level ('ok'|'warn'|'error'), title, detail}]"""
    import shutil
    import sys

    out = []

    def add(id, level, title, detail=""):
        out.append({"id": id, "ok": level == "ok", "level": level, "title": title, "detail": detail})

    for tool, hint in (("ffmpeg", "Installation: winget install Gyan.FFmpeg – danach Start.bat neu starten."),
                       ("ffprobe", "Gehört zu ffmpeg (winget install Gyan.FFmpeg).")):
        path = shutil.which(tool)
        add(tool, "ok" if path else "error", f"{tool} gefunden" if path else f"{tool} fehlt",
            path or f"Ohne {tool} gibt es keine Vorschaubilder und keinen Export. {hint}")
    try:
        import torch
        if torch.cuda.is_available():
            add("gpu", "ok", "Grafikkarte wird benutzt", torch.cuda.get_device_name(0))
        else:
            add("gpu", "warn", "Keine NVIDIA-Grafikkarte erkannt",
                "Die Erkennung läuft dann über den Prozessor und ist deutlich langsamer (Minuten pro Video statt Sekunden). "
                "Prüfe, ob PyTorch mit CUDA installiert ist (siehe README).")
    except Exception as e:  # PyTorch missing or broken
        add("gpu", "error", "PyTorch lässt sich nicht laden", f"{type(e).__name__}: {e}")
    for label, folder, need_gb in (("Programmordner (Analysen, Vorschaubilder)", ROOT / "output", 5), ("Exportordner", EXPORTS, 10)):
        base = folder if folder.exists() else ROOT
        free = shutil.disk_usage(base).free / 1024 ** 3
        add("disk-" + folder.name, "ok" if free >= need_gb else "warn" if free >= 1 else "error",
            f"{label}: {free:.0f} GB frei",
            "" if free >= need_gb else f"Das wird knapp: Exporte brauchen oft mehrere GB. Empfohlen: mindestens {need_gb} GB.")
    ok = model.has_bundle() or model.BASE_PATH.exists()
    add("model", "ok" if ok else "warn", "Erkennungsmodell vorhanden" if ok else "Noch kein Erkennungsmodell",
        "" if ok else "Es wird beim ersten Start aus deinen geprüften Videos gelernt. Ohne beschriftete Videos fehlen Vorschläge.")
    add("python", "ok" if sys.version_info >= (3, 11) else "warn", f"Python {sys.version.split()[0]}",
        "" if sys.version_info >= (3, 11) else "Empfohlen ist Python 3.11 oder neuer.")
    return out


@app.get("/api/health")
def api_health():
    items = health()
    return jsonify({"ok": all(i["level"] != "error" for i in items), "items": items})


@app.get("/api/videos")
def api_videos():
    out = []
    in_library = {str(p.resolve()) for p in library()}
    for key, v in video_index(max_age=0).items():
        d = store.load(v)
        rallies = d["rallies"] if d else []
        job = JOBS.get(f"detect:{key}")
        meta = media.thumbs_meta(v)
        out.append({"id": key, "name": v.name, "folder": v.parent.name, "path": str(v),
                    "duration": media.duration(v),
                    "total": len(rallies) if d else None,
                    "reviewed": sum(1 for r in rallies if r["status"] != "pending"),
                    "accepted": sum(1 for r in rallies if r["status"] == "accepted"),
                    "pending": sum(1 for r in rallies if r["status"] == "pending"),
                    "fully": bool(d and d.get("fully_reviewed")),
                    "detecting": bool(job and job.state in ("queued", "running")),
                    "exported": bool(export_files(v)),
                    "removable": True, "in_library": str(v.resolve()) in in_library,
                    "thumbs": meta, "poster": media.poster(meta) if meta else None})
    return jsonify(out)


def _busy(key: str) -> bool:
    return any((j := JOBS.get(f"{kind}:{key}")) and j.state in ("queued", "running") for kind in ("detect", "export", "thumbs"))


def purge_analysis(v: Path):
    """Forget everything computed from the video's pictures: analysis, thumbnails, remembered curve."""
    import shutil

    embed.drop_caches(v)
    shutil.rmtree(media.thumbs_dir(v), ignore_errors=True)
    for k in [k for k in model._prob_cache if k[0] == video_key(v)]:
        model._prob_cache.pop(k, None)
    JOBS.pop_finished(f"detect:{video_key(v)}")
    JOBS.pop_finished(f"thumbs:{video_key(v)}")


@app.post("/api/library/remove/<key>")
def api_library_remove(key):
    """Take a video off the list. The video file and its exports always stay.
    mode 'hide' (default): your review and the analysis stay, too, so adding the video again brings everything back.
    mode 'purge': the review is moved to labels/manual/_ersetzt (not used for learning any more), the analysis and the
    thumbnails are deleted: adding the video again starts from scratch."""
    v = video_by_key(key)
    mode = (request.get_json(silent=True) or {}).get("mode", "hide")
    if mode not in ("hide", "purge"):
        return jsonify({"ok": False, "msg": "Unbekannte Art des Entfernens."}), 400
    if _busy(key):
        return jsonify({"ok": False, "msg": "Für dieses Video läuft gerade etwas (Erkennung, Export oder Vorschaubilder). Bitte kurz warten."}), 409
    backup = None
    if mode == "purge":
        backup = store.backup(v)
        purge_analysis(v)
    p = str(v.resolve())
    _write_hidden(hidden() | {p})
    keep = [q for q in library() if str(q.resolve()) != p]
    LIBRARY.write_text(json.dumps([str(q) for q in keep], indent=1), encoding="utf-8")
    _index_cache["at"] = 0.0
    return jsonify({"ok": True, "mode": mode, "backup": str(backup) if backup else None})


@app.post("/api/library/reset/<key>")
def api_library_reset(key):
    """Read a video in completely anew: the review is moved to labels/manual/_ersetzt (a safety copy), the analysis and
    thumbnails are deleted, then the detection starts from scratch. Exports stay."""
    v = video_by_key(key)
    if _busy(key):
        return jsonify({"ok": False, "msg": "Für dieses Video läuft gerade etwas (Erkennung, Export oder Vorschaubilder). Bitte kurz warten."}), 409
    min_len = _min_len((request.get_json(silent=True) or {}).get("min_len"))
    backup = store.backup(v)
    purge_analysis(v)
    detect_job(v, min_len)
    return jsonify({"ok": True, "backup": str(backup) if backup else None})


@app.get("/api/thumbs/<key>")
def api_thumbs(key):
    """Thumbnail sheets of a video; created in the background on first request."""
    v = video_by_key(key)
    meta = media.thumbs_meta(v)
    if meta:
        return jsonify({"state": "ready", **meta})
    name = f"thumbs:{key}"
    finished = JOBS.pop_finished(name)
    if finished and finished.state == "error":
        return jsonify({"state": "error", "msg": finished.msg})
    job = JOBS.submit(name, lambda report: (media.make_thumbs(v, report), "ok")[1], lane="media",
                      label=f"Vorschaubilder {v.name}")
    return jsonify({"state": job.state})


@app.get("/thumbs/<key>/<name>")
def thumb_sheet(key, name):
    if not (name.startswith("sheet_") and name.endswith(".jpg")):
        abort(404)
    f = media.thumbs_dir(video_by_key(key)) / name
    if not f.is_file():
        abort(404)
    return send_file(f, max_age=3600)


@app.post("/api/add-video")
def api_add_video():
    """Native Windows file picker; the chosen video is remembered in labels/library.json."""
    out = pick("file")
    if not out:
        return jsonify({"ok": False})
    p = Path(out)
    add_to_library([p])
    return jsonify({"ok": True, "id": video_key(p)})


@app.post("/api/batch")
def api_batch():
    """Pick a folder and queue the detection of all its videos in the background, so they are ready to review."""
    if _batch["group"] and JOBS.group_summary(_batch["group"])["state"] == "running":
        return jsonify({"ok": False, "msg": "Es läuft bereits eine Ordner-Erkennung."})
    out = pick("folder")
    if not out:
        return jsonify({"ok": False, "msg": "Kein Ordner gewählt."})
    min_len = _min_len((request.get_json(silent=True) or {}).get("min_len"))
    found = sorted(p for ext in VIDEO_EXTS for p in Path(out).rglob(f"*.{ext}") if "output" not in p.parts)
    if not found:
        return jsonify({"ok": False, "msg": "Im Ordner wurden keine Videos gefunden."})
    add_to_library(found)
    todo = [v for v in found if store.load(v) is None]
    _batch["n"] += 1
    _batch["group"] = f"batch:{_batch['n']}"
    for v in todo:
        detect_job(v, min_len, PRIORITY_BACKGROUND, _batch["group"])
    return jsonify({"ok": True, "total": len(found), "todo": len(todo)})


@app.get("/video/<key>")
def video_file(key):
    return send_file(video_by_key(key), conditional=True)  # supports HTTP range requests for seeking


@app.get("/api/review/<key>")
def api_review(key):
    """The review of a video. Starts the detection if there is none yet (state running/queued until it is ready)."""
    v = video_by_key(key)
    name = f"detect:{key}"
    job = JOBS.get(name)
    if job and job.state in ("queued", "running"):
        JOBS.submit(name, job.fn, priority=PRIORITY_NOW)  # the user is waiting for this one now: move it to the front
        return jsonify({"state": job.state, **job_state(name)})
    d = store.load(v)
    if d is None:
        finished = JOBS.pop_finished(name)
        if finished and finished.state == "error":
            return jsonify({"state": "error", "msg": finished.msg})
        min_len = _min_len(request.args.get("min_len"))
        if has_embeddings(v):  # image analysis already done: proposals take milliseconds
            d = refresh(v, min_len)
        else:
            job = detect_job(v, min_len)
            return jsonify({"state": job.state, **job_state(name)})
    elif (not d.get("fully_reviewed") and any(r["status"] == "pending" for r in d["rallies"])
          and (d.get("params", {}).get("model") != model.model_stamp() or d.get("params", {}).get("algo") != ALGO_VERSION)
          and has_embeddings(v)):
        # the detection has improved since these proposals were made: renew the open ones (decisions stay)
        before = sum(1 for r in d["rallies"] if r["status"] == "pending")
        d = refresh(v)
        d["renewed"] = {"before": before, "after": sum(1 for r in d["rallies"] if r["status"] == "pending")}
    return jsonify({"state": "ready", "sure_margin": SURE_MARGIN, "can_learn": model.has_bundle(), **d})


@app.post("/api/review/<key>")
def api_save(key):
    """Save your decisions. 'rev' must be the revision the page loaded; otherwise 409 (changed elsewhere)."""
    v = video_by_key(key)
    body = request.get_json(silent=True)
    if not isinstance(body, dict) or not isinstance(body.get("rallies"), list):
        return jsonify({"ok": False, "msg": "Ungültige Daten."}), 400
    try:
        d = store.save(v, {"fully_reviewed": bool(body.get("fully_reviewed")), "rallies": body["rallies"],
                           "cuts": body.get("cuts", [])}, base_rev=body.get("rev"))
    except store.Conflict as c:
        return jsonify({"ok": False, "conflict": True, "rev": c.current["rev"],
                        "msg": "Die Prüfung wurde inzwischen an anderer Stelle geändert (zweiter Tab?)."}), 409
    return jsonify({"ok": True, "rev": d["rev"], "saved": d["saved"]})


@app.post("/api/redetect/<key>")
def api_redetect(key):
    """New proposals with the current model and settings; your decisions stay. Immediate if the video was analysed."""
    v = video_by_key(key)
    body = request.get_json(silent=True) or {}
    min_len = _min_len(body.get("min_len")) if body.get("min_len") is not None else None
    strict = body.get("strictness")
    strict = int(max(-2, min(2, int(strict)))) if isinstance(strict, (int, float)) else None
    after = float(body["after"]) if isinstance(body.get("after"), (int, float)) else None
    end_pad = min(3.0, max(0.0, float(body["end_pad"]))) if isinstance(body.get("end_pad"), (int, float)) else None
    if has_embeddings(v):
        return jsonify({"state": "ready", "sure_margin": SURE_MARGIN, "can_learn": model.has_bundle(),
                        **refresh(v, min_len, strictness=strict, after=after, adapt=body.get("adapt", True) is not False, end_pad=end_pad)})
    job = detect_job(v, min_len if min_len is not None else 3.0)
    return jsonify({"state": job.state, **job_state(job.name)})


@app.get("/api/probs/<key>")
def api_probs(key):
    """Per-frame probability curve (for the timeline). Only once the video has been analysed."""
    v = video_by_key(key)
    if not has_embeddings(v):
        return jsonify({"ok": False, "msg": "Das Video wurde noch nicht analysiert."}), 409
    d = store.load(v) or {}
    p = model.probabilities(v, review=d or None)
    sm = np.convolve(p, np.ones(3) / 3, mode="same")
    t = np.arange(len(p)) / FPS
    inside = np.ones(len(p), bool)
    for c in d.get("cuts", []):
        inside &= ~((t >= c["start"]) & (t < c["end"]))
    thr = otsu(sm[inside]) if inside.any() else otsu(sm)
    thr += STRICT_STEP * (STRICT_DEFAULT_SHIFT + int(d.get("params", {}).get("strictness", 0)))
    return jsonify({"ok": True, "fps": FPS, "threshold": round(float(thr), 3), "p": [round(float(x), 3) for x in p]})


@app.get("/api/proposals/<key>")
def api_proposals(key):
    """Preview of the proposals with other settings, without saving anything."""
    v = video_by_key(key)
    if not has_embeddings(v):
        return jsonify({"ok": False, "msg": "Das Video wurde noch nicht analysiert."}), 409
    d = store.load(v) or {}
    params = d.get("params", {})
    thr = request.args.get("threshold", type=float)
    strict = request.args.get("strictness", params.get("strictness", 0), type=int)
    min_len = _min_len(request.args.get("min_len"), params.get("min_len", 3.0))
    adapt = request.args.get("adapt", "1") != "0"
    use = d if (adapt and d) else None
    p = model.probabilities(v, review=use)
    return jsonify({"ok": True, "learned": bool(use) and model.can_adapt(use) and model.has_bundle(),
                    "rallies": propose(p, FPS, min_len, d.get("cuts", []), thr, strict, params.get("end_pad", END_PAD))})


def train_job():
    def fn(report):
        r = model.train_all()
        if r["skipped"]:
            return (f"Noch das mitgelieferte Grundmodell: ein eigenes Modell entsteht ab {model.MIN_OWN_VIDEOS} fertig geprüften Videos "
                    f"(bisher {r['videos']}).")
        return f"{r['videos']} geprüfte Videos gelernt ({r['frames']} Bilder)"

    return JOBS.submit("train", fn, lane="gpu", label="Erkennung lernt dazu")


@app.post("/api/train")
def api_train():
    return jsonify({"state": train_job().state})


@app.get("/api/job/<path:name>")
def api_job(name):
    if name == "batch":
        return jsonify(JOBS.group_summary(_batch["group"]) if _batch["group"] else {"state": "idle", "msg": ""})
    return jsonify(job_state(name))


@app.get("/api/jobs")
def api_jobs():
    return jsonify(JOBS.snapshot())


@app.get("/api/events")
def api_events():
    """Server-sent events: one message per job change (progress, done, error)."""
    q = JOBS.subscribe()

    def gen():
        try:
            yield f"event: snapshot\ndata: {json.dumps(JOBS.snapshot())}\n\n"
            while True:
                try:
                    yield f"data: {json.dumps(q.get(timeout=15))}\n\n"
                except queue.Empty:
                    yield ": ping\n\n"  # keeps the connection open and notices closed tabs
        finally:
            JOBS.unsubscribe(q)

    return Response(gen(), mimetype="text/event-stream", headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


# ---- export -----------------------------------------------------------------------------------------------------
EXPORTS = ROOT / "Exporte"


def export_dir(v: Path) -> Path:
    """Exporte/<video name>/ ; a video that merely shares the name with an earlier export gets its own folder."""
    d = EXPORTS / v.stem
    marker = d / ".source"
    if marker.exists() and marker.read_text(encoding="utf-8") != str(v.resolve()):
        d = EXPORTS / video_key(v)
    return d


def export_files(v: Path) -> list[Path]:
    d = export_dir(v)
    return sorted(d.glob("rally_*.mp4")) + sorted(d.glob("*_compilation.mp4")) if d.exists() else []


@app.post("/api/open-export/<key>")
def api_open_export(key):
    """Show the export folder of this video in Windows Explorer."""
    import os

    out = export_dir(video_by_key(key))
    if not out.exists():
        return jsonify({"ok": False, "msg": "Noch nichts exportiert."})
    os.startfile(out)
    return jsonify({"ok": True})


@app.get("/api/export-files/<key>")
def api_export_files(key):
    files = export_files(video_by_key(key))
    return jsonify([{"name": f.name, "mb": round(f.stat().st_size / 1048576, 1), "compilation": f.name.endswith("_compilation.mp4")} for f in files])


@app.get("/download/<key>/<name>")
def download(key, name):
    f = next((f for f in export_files(video_by_key(key)) if f.name == name), None)  # only files of this export, no free paths
    if f is None:
        abort(404)
    return send_file(f, as_attachment=True, download_name=f.name)


@app.get("/media/export/<key>/<name>")
def export_inline(key, name):
    """An exported file for playing in the page (preview), not as a download."""
    f = next((f for f in export_files(video_by_key(key)) if f.name == name), None)
    if f is None:
        abort(404)
    return send_file(f, conditional=True)


@app.get("/download-zip/<key>")
def download_zip(key):
    import shutil
    import tempfile
    import zipfile

    v = video_by_key(key)
    files = export_files(v)
    if not files:
        abort(404)
    tmpdir = Path(tempfile.mkdtemp())
    tmp = tmpdir / f"{v.stem}_Rallies.zip"
    with zipfile.ZipFile(tmp, "w", zipfile.ZIP_STORED) as z:  # videos are already compressed
        for f in files:
            z.write(f, f.name)
    resp = send_file(tmp, as_attachment=True, download_name=tmp.name)
    resp.call_on_close(lambda: shutil.rmtree(tmpdir, ignore_errors=True))  # temp zip is removed after the download
    return resp


def chapter_titles(review: dict | None, rallies) -> list[str]:
    """One title per exported piece, numbered in export order; highlights get a star."""
    stars = [(r["start"], r["end"]) for r in (review or {}).get("rallies", []) if r.get("star")]
    return [f"Ballwechsel {i}" + (" ★" if any(r.start < b and a < r.end for a, b in stars) else "")
            for i, r in enumerate(rallies, 1)]


def selected_rallies(review: dict | None, include: str):
    """The pieces an export of `include` ('all' | 'accepted' | 'starred') consists of; cut ranges are left out."""
    from .detect import Rally

    wanted = ("accepted", "pending") if include in ("all", "starred") else ("accepted",)
    cuts = (review or {}).get("cuts", [])
    return [Rally(a, b, 0) for r in (review or {}).get("rallies", [])
            if r["status"] in wanted and (include != "starred" or r.get("star"))
            for a, b in subtract_cuts(r["start"], r["end"], cuts) if b - a >= 0.5]


_rate_cache: dict = {}  # (video key, quality) -> bytes per second


@app.post("/api/estimate/<key>")
def api_estimate(key):
    """Expected size of an export. Takes a few seconds the first time per video and quality (sample encodes)."""
    from .export import sample_rate

    v = video_by_key(key)
    body = request.get_json(silent=True) or {}
    include, quality = body.get("include", "all"), body.get("quality", "original")
    if include not in ("all", "accepted", "starred") or quality not in ("original", "compact", "small", "size"):
        return jsonify({"ok": False, "msg": "Unbekannte Auswahl."}), 400
    rallies = selected_rallies(store.load(v), include)
    if not rallies:
        return jsonify({"ok": True, "seconds": 0, "mb": 0, "compilation_mb": 0})
    seconds = sum(r.end - r.start for r in rallies)
    preset = "original" if quality == "size" else quality
    cache_key = (key, preset)
    if cache_key not in _rate_cache:
        try:
            _rate_cache[cache_key] = sample_rate(v, rallies, preset)
        except Exception as e:  # ffmpeg missing or unreadable video: no estimate, the export itself reports details
            return jsonify({"ok": False, "msg": f"Keine Schätzung möglich ({type(e).__name__})."}), 500
    mb = _rate_cache[cache_key] * seconds / 1048576
    comp, limited = mb, False
    if quality == "size":
        try:
            limit = float(body.get("max_mb"))
        except (TypeError, ValueError):
            limit = None
        if limit and mb > limit:
            comp, limited = limit * 0.95, True
    return jsonify({"ok": True, "seconds": round(seconds, 1), "mb": round(mb, 1), "compilation_mb": round(comp, 1), "limited": limited})


# ---- drag & drop: a browser never tells where a dropped file lives, so it is copied into Videos/ ----------------
def _safe_name(name: str) -> str:
    name = "".join(c for c in Path(str(name).replace("\\", "/")).name if c not in '<>:"|?*' and ord(c) >= 32)
    return name.strip(" .")


def _find_same(name: str, size: int) -> Path | None:
    """A video with this name and size that the app already knows (listed or taken off the list)."""
    candidates = videos() + [Path(p) for p in hidden()]
    return next((p for p in candidates if p.name.lower() == name.lower() and p.is_file() and p.stat().st_size == size), None)


def _added(p: Path):
    add_to_library([p])
    key = video_key(p)
    if store.load(p) is None and not has_embeddings(p):
        detect_job(p, _min_len(request.args.get("min_len")), PRIORITY_BACKGROUND)
    return key


@app.post("/api/upload/check")
def api_upload_check():
    """Is this video already there? Then nothing needs to be copied."""
    body = request.get_json(silent=True) or {}
    name, size = _safe_name(body.get("name", "")), body.get("size")
    if Path(name).suffix.lower().lstrip(".") not in VIDEO_EXTS or not isinstance(size, int):
        return jsonify({"ok": False, "msg": f"„{name}“ ist kein unterstütztes Video ({', '.join(VIDEO_EXTS)})."}), 400
    p = _find_same(name, size)
    return jsonify({"ok": True, "id": _added(p) if p else None})


@app.put("/api/upload")
def api_upload():
    """Store a dropped video in Videos/ (streamed to disk). PUT on purpose: other web sites cannot send it here
    without the browser asking this server first, which it never allows."""
    import shutil

    name = _safe_name(request.args.get("name", ""))
    folder = _safe_name(request.args.get("folder", ""))
    size = request.content_length
    if Path(name).suffix.lower().lstrip(".") not in VIDEO_EXTS or not size:
        return jsonify({"ok": False, "msg": "Kein unterstütztes Video."}), 400
    target_dir = VIDEO_DIRS[0] / folder if folder and folder != "output" else VIDEO_DIRS[0]
    target_dir.mkdir(parents=True, exist_ok=True)
    if shutil.disk_usage(target_dir).free < size + 1024 ** 3:
        return jsonify({"ok": False, "msg": "Nicht genug Speicherplatz für eine Kopie des Videos."}), 507
    target, n = target_dir / name, 2
    while target.exists():  # never overwrite
        target = target_dir / f"{Path(name).stem} ({n}){Path(name).suffix}"
        n += 1
    part = target.with_name(target.name + ".part")
    written = 0
    try:
        with open(part, "wb") as f:
            while chunk := request.stream.read(1 << 20):
                f.write(chunk)
                written += len(chunk)
        if written != size:
            raise OSError("Übertragung abgebrochen")
        part.rename(target)
    except OSError as e:
        part.unlink(missing_ok=True)
        return jsonify({"ok": False, "msg": f"Konnte nicht gespeichert werden: {e}"}), 500
    return jsonify({"ok": True, "id": _added(target)})


@app.post("/api/export/<key>")
def api_export(key):
    from .export import export

    v = video_by_key(key)
    d = store.load(v)
    body = request.get_json(silent=True) or {}
    include = body.get("include", "accepted")  # all = everything except rejected; accepted = only confirmed; starred = highlights
    if include not in ("all", "accepted", "starred"):
        return jsonify({"ok": False, "msg": "Unbekannte Auswahl."}), 400
    acc = selected_rallies(d, include)
    if not acc:
        return jsonify({"ok": False, "msg": {"all": "Keine Ballwechsel zum Exportieren.", "accepted": "Keine bestätigten Ballwechsel zum Exportieren.",
                                             "starred": "Keine Highlights (★) markiert."}[include]}), 400
    individual, compilation = bool(body.get("individual", True)), bool(body.get("compilation", True))
    if not (individual or compilation):
        return jsonify({"ok": False, "msg": "Bitte Einzelclips und/oder Zusammenschnitt wählen."}), 400
    out = export_dir(v)
    qualities = body.get("qualities") or [body.get("quality", "original")]
    max_mb = body.get("max_mb")
    if not isinstance(qualities, list) or not all(q in ("original", "compact", "small", "size") for q in qualities):
        return jsonify({"ok": False, "msg": "Unbekannte Qualität."}), 400
    if "size" in qualities:
        try:
            max_mb = float(max_mb)
        except (TypeError, ValueError):
            return jsonify({"ok": False, "msg": "Bitte eine maximale Größe in MB angeben."}), 400
        if not 5 <= max_mb <= 5000:
            return jsonify({"ok": False, "msg": "Die maximale Größe muss zwischen 5 und 5000 MB liegen."}), 400

    def fn(report):
        out.mkdir(parents=True, exist_ok=True)
        (out / ".source").write_text(str(v.resolve()), encoding="utf-8")
        res = export(v, acc, out, progress=lambda f, t: report(f, t), quality=qualities, max_mb=max_mb,
                     individual=individual, compilation=compilation, titles=chapter_titles(d, acc))
        labels = {"original": "Original", "compact": "Kompakt", "small": "Klein (720p)", "size": f"Größenlimit {max_mb or 0:.0f} MB"}
        msg = f"{len(acc)} Ballwechsel exportiert (Qualität: {', '.join(labels[q] for q in qualities)})."
        for q, path, note in res.get("compilations", []):
            msg += f" {note}" if note else f" {labels[q]}: {path.stat().st_size / 1048576:.1f} MB."
        return msg

    name = f"export:{key}"
    if (job := JOBS.get(name)) and job.state in ("queued", "running"):
        return jsonify({"ok": False, "msg": "Dieser Export läuft bereits."}), 409
    JOBS.submit(name, fn, lane="export", label=f"Export {v.name}")
    return jsonify({"ok": True})


# ---- server -----------------------------------------------------------------------------------------------------
def _port_busy(port: int) -> bool:
    import socket

    with socket.socket() as s:
        s.settimeout(0.5)
        return s.connect_ex(("127.0.0.1", port)) == 0


def stop_other_dashboards(port: int) -> int:
    """Windows lets a second server bind a busy port without an error, so an old dashboard can silently keep answering
    with old code (new page, old server). Before starting, stop every other RallyTrim dashboard for the same port
    (started as `-m rallytrim review [--port N]`), including the launcher process of an old one.
    Dashboards on other ports are left alone. Returns how many processes were stopped."""
    import os
    import re
    import subprocess

    # UTF-8 on both sides: command lines of other programs can contain any character (with the Windows default
    # code page one such character made the start fail in 0.11.0)
    ps = ("[Console]::OutputEncoding = [Text.Encoding]::UTF8; "
          "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId)|$($_.ParentProcessId)|$($_.CommandLine)\" }")
    out = subprocess.run(["powershell", "-NoProfile", "-Command", ps], capture_output=True, text=True,
                         encoding="utf-8", errors="replace").stdout or ""
    procs = {}
    for line in out.splitlines():
        pid, ppid, cmd = (line.split("|", 2) + ["", ""])[:3]
        if pid.strip().isdigit() and ppid.strip().isdigit():
            procs[int(pid)] = (int(ppid), cmd)
    protected, cur = set(), os.getpid()  # this process and all its parents (launcher, shell, ...) must never be stopped
    while cur in procs and cur not in protected:
        protected.add(cur)
        cur = procs[cur][0]
    stopped = 0
    for pid, (_, cmd) in procs.items():
        if pid in protected or not re.search(r"rallytrim\s+review", cmd):
            continue
        m = re.search(r"--port[ =](\d+)", cmd)
        if (int(m.group(1)) if m else 8765) == port:
            subprocess.run(["taskkill", "/PID", str(pid), "/F"], capture_output=True)
            stopped += 1
    return stopped


def serve(port: int = 8765, open_browser: bool = True):
    try:
        stopped = stop_other_dashboards(port)
    except Exception as e:  # only a precaution: never let it keep the dashboard from starting
        print(f"Hinweis: ältere Dashboard-Prozesse konnten nicht geprüft werden ({type(e).__name__}: {e}).")
        stopped = 0
    if stopped:
        print(f"{stopped} noch laufende(r) älterer Dashboard-Prozess(e) wurde(n) beendet, damit sicher diese Version läuft.")
        time.sleep(1.0)
    first = port
    while _port_busy(port) and port < first + 10:  # port taken by some other program: use the next free one
        port += 1
    if port != first:
        print(f"Port {first} ist von einem anderen Programm belegt, es wird Port {port} benutzt.")
    if open_browser:
        threading.Timer(1.5, webbrowser.open, args=[f"http://127.0.0.1:{port}"]).start()
    if not model.has_bundle() and model.ready_for_own_model() and model.finished_videos():
        print("Das eigene Erkennungsmodell wird aus deinen Prüfungen aufgebaut (im Hintergrund) ...")
        train_job()
    print(f"RallyTrim {__version__} (Build {RUNNING_BUILD})")
    print(f"Dashboard laeuft auf http://127.0.0.1:{port}  (dieses Fenster zum Beenden schliessen)")
    app.run(host="127.0.0.1", port=port, threaded=True)
