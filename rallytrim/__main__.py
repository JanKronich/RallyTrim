"""Command line: python -m rallytrim {review,cut,train-all} ..."""
import argparse
import json
from pathlib import Path

from .detect import segments_from_probs
from .embed import FPS
from . import model
from .version import __version__, build_id


def main():
    ap = argparse.ArgumentParser(prog="rallytrim", description="Cut the rallies out of long racket and ball sport videos, locally.")
    ap.add_argument("--version", action="version", version=f"RallyTrim {__version__} (Build {build_id()})")
    sub = ap.add_subparsers(dest="cmd", required=True)

    c = sub.add_parser("cut", help="detect rallies in a video and cut them")
    c.add_argument("video", type=Path)
    c.add_argument("--out", type=Path, help="output folder (default: output/<video name>)")
    c.add_argument("--mode", choices=["individual", "compilation", "both"], default="both")
    c.add_argument("--min-len", type=float, default=3.0, help="drop rallies shorter than this many seconds")
    c.add_argument("--threshold", type=float, default=None, help="fixed threshold 0-1 (default: automatic per video)")
    c.add_argument("--bridge", type=float, default=1.0, help="merge rallies separated by at most this many seconds")
    c.add_argument("--dry-run", action="store_true", help="only list detected rallies, do not cut")

    sub.add_parser("train-all", help="train the detection on all reviewed videos")
    r = sub.add_parser("review", help="open the review dashboard in the browser")
    r.add_argument("--port", type=int, default=8765)
    r.add_argument("--no-browser", action="store_true", help="do not open the browser automatically")

    a = ap.parse_args()
    if a.cmd == "review":
        from .review import serve
        serve(a.port, open_browser=not a.no_browser)
        return
    if a.cmd == "train-all":
        print(model.train_all())
        return
    p = model.predict(a.video)
    rallies = segments_from_probs(p, FPS, thr=a.threshold, bridge=a.bridge, min_len=a.min_len)
    out = a.out or Path("output") / a.video.stem
    out.mkdir(parents=True, exist_ok=True)
    (out / "rallies.json").write_text(json.dumps([{"start": r.start, "end": r.end} for r in rallies], indent=1))
    for i, r in enumerate(rallies, 1):
        print(f"{i:2d}  {r.start:7.1f}s - {r.end:7.1f}s  ({r.duration:.1f}s)")
    print(f"{len(rallies)} rallies, {sum(r.duration for r in rallies):.0f}s of video")
    if not a.dry_run:
        from .export import export
        export(a.video, rallies, out, individual=a.mode in ("individual", "both"), compilation=a.mode in ("compilation", "both"))
        print(f"written to {out}")


main()

