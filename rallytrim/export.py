"""Cut rallies out of the source video with ffmpeg: one file per rally and/or one compilation, in selectable quality."""
import shutil
import subprocess
import tempfile
from pathlib import Path

# crf = quality (lower is better/larger), height = scale down to this height (None = keep the source size)
PRESETS = {
    "original": {"crf": 20, "height": None, "abitrate": "160k"},  # best quality
    "compact": {"crf": 25, "height": None, "abitrate": "128k"},   # clearly smaller files, same resolution
    "small": {"crf": 27, "height": 720, "abitrate": "128k"},      # 720p
}
AUDIO_KBPS = 128


def _enc_args(crf: int, height, abitrate: str) -> list[str]:
    vf = ["-vf", f"scale=-2:{height}"] if height else []
    return [*vf, "-c:v", "libx264", "-preset", "veryfast", "-crf", str(crf), "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", abitrate]


def cut(video: Path, start: float, end: float, out: Path, enc: list[str]):
    cmd = ["ffmpeg", "-v", "error", "-y", "-ss", f"{start:.3f}", "-i", str(video), "-t", f"{end - start:.3f}", *enc, str(out)]
    subprocess.run(cmd, check=True)


SAMPLE_SECONDS = 2.0


def sample_rate(video: Path, rallies, quality: str, samples: int = 3) -> float:
    """Bytes per second of video the preset produces for this video, measured by encoding a few short pieces taken
    from different rallies (the size of a re-encode depends mostly on the picture, so it cannot be read off the source)."""
    p = PRESETS["original" if quality == "size" else quality]
    enc = _enc_args(p["crf"], p["height"], p["abitrate"])
    picks = sorted({min(len(rallies) - 1, int((k + 0.5) * len(rallies) / samples)) for k in range(samples)})
    size, seconds = 0, 0.0
    tmp = Path(tempfile.mkdtemp())
    try:
        for i in picks:
            r = rallies[i]
            length = min(SAMPLE_SECONDS, r.end - r.start)
            start = r.start + (r.end - r.start - length) / 2
            out = tmp / f"sample_{i}.mp4"
            cut(video, start, start + length, out, enc)
            size += out.stat().st_size
            seconds += length
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    return size / max(seconds, 0.1)


def size_plan(total_seconds: float, max_mb: float):
    """Video bitrate (kbit/s) and output height that let a file of this length stay under max_mb (7 % safety margin)."""
    kbps = int(max_mb * 1024 * 1024 * 8 * 0.93 / max(total_seconds, 1) / 1000 - AUDIO_KBPS)
    kbps = max(kbps, 250)
    height = None if kbps >= 6000 else 720 if kbps >= 2500 else 540 if kbps >= 1200 else 432
    return kbps, height


def _two_pass(src: Path, dst: Path, kbps: int, height=None):
    """Encode src to dst at a fixed average bitrate (two passes, so the file size is predictable)."""
    log = str(Path(tempfile.mkdtemp()) / "pass")
    vf = ["-vf", f"scale=-2:{height}"] if height else []
    base = ["ffmpeg", "-v", "error", "-y", "-i", str(src), *vf, "-c:v", "libx264", "-preset", "medium", "-b:v", f"{kbps}k",
            "-maxrate", f"{int(kbps * 1.6)}k", "-bufsize", f"{kbps * 2}k", "-pix_fmt", "yuv420p", "-passlogfile", log]
    subprocess.run([*base, "-pass", "1", "-an", "-f", "null", "NUL"], check=True)
    subprocess.run([*base, "-pass", "2", "-c:a", "aac", "-b:a", f"{AUDIO_KBPS}k", "-movflags", "+faststart", str(dst)], check=True)


def _seconds(path: Path) -> float:
    out = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", str(path)],
                         capture_output=True, text=True, encoding="utf-8", errors="replace", check=True).stdout
    return float(out.strip())


def chapter_list(lengths, titles) -> list[tuple[float, float, str]]:
    """(start, end, title) of every piece in the joined video."""
    out, t = [], 0.0
    for length, title in zip(lengths, titles):
        out.append((t, t + length, title))
        t += length
    return out


def ffmetadata(chapters) -> str:
    def esc(s: str) -> str:
        return "".join("\\" + c if c in "=;#\\\n" else c for c in s)

    lines = [";FFMETADATA1"]
    for start, end, title in chapters:
        lines += ["[CHAPTER]", "TIMEBASE=1/1000", f"START={round(start * 1000)}", f"END={round(end * 1000)}", f"title={esc(title)}"]
    return "\n".join(lines) + "\n"


def timestamp_list(chapters) -> str:
    """"0:00 Ballwechsel 1" lines, e.g. to paste into a video description."""
    def clock(t: float) -> str:
        s = int(t)
        return f"{s // 3600}:{s % 3600 // 60:02d}:{s % 60:02d}" if s >= 3600 else f"{s // 60}:{s % 60:02d}"

    return "".join(f"{clock(start)} {title}\n" for start, _, title in chapters)


def add_chapters(video_file: Path, chapters):
    """Write chapter marks into an MP4 without re-encoding."""
    tmp = Path(tempfile.mkdtemp())
    try:
        meta, out = tmp / "chapters.txt", tmp / "out.mp4"
        meta.write_text(ffmetadata(chapters), encoding="utf-8")
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", str(video_file), "-i", str(meta), "-map", "0", "-map_metadata", "1",
                        "-map_chapters", "1", "-c", "copy", "-movflags", "+faststart", str(out)], check=True)
        shutil.move(str(out), str(video_file))
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def export(video: Path, rallies, out_dir: Path, individual: bool = True, compilation: bool = True, progress=None,
           quality: str = "original", max_mb: float | None = None, titles: list[str] | None = None):
    """quality: 'original' | 'compact' | 'small' | 'size'. With 'size' the compilation is encoded to stay under max_mb
    (resolution is lowered automatically if needed) and the single clips use the same resolution.
    Returns {'clips': [...], 'compilation': Path|None, 'note': str}."""
    out_dir.mkdir(parents=True, exist_ok=True)
    # remove files of an earlier export, so a re-export with fewer rallies leaves no stale rally_NN files behind
    for old in [*out_dir.glob("rally_*.mp4"), *out_dir.glob("*_compilation.mp4"), *out_dir.glob("*_Kapitel.txt")]:
        old.unlink(missing_ok=True)
    total = sum(r.end - r.start for r in rallies)
    note, kbps = "", None
    if quality == "size":
        if not max_mb or max_mb <= 0:
            raise ValueError("Für das Größenlimit wird eine maximale Größe in MB gebraucht.")
        kbps, height = size_plan(total, max_mb)
        p = PRESETS["original"]  # clips stay in original quality; only the compilation is fitted to the limit
        enc = _enc_args(p["crf"], p["height"], p["abitrate"])
    else:
        p = PRESETS[quality]
        enc = _enc_args(p["crf"], p["height"], p["abitrate"])
    parts = []
    for i, r in enumerate(rallies, 1):
        if progress:
            progress((i - 1) / (len(rallies) + 1), f"Rally {i}/{len(rallies)} wird geschnitten")
        name = f"rally_{i:02d}_{int(r.start)}s_to_{int(round(r.end))}s.mp4"
        target = out_dir / name if individual else Path(tempfile.mkdtemp()) / name
        cut(video, r.start, r.end, target, enc)
        parts.append(target)
    comp = None
    if compilation and parts:
        if progress:
            progress(len(rallies) / (len(rallies) + 1), "Zusammenschnitt wird erstellt")
        with tempfile.NamedTemporaryFile("w", suffix=".txt", delete=False) as f:
            f.writelines(f"file '{p.resolve().as_posix()}'\n" for p in parts)
        comp = out_dir / f"{video.stem}_compilation.mp4"
        joined = comp if quality != "size" else Path(tempfile.mkdtemp()) / "joined.mp4"
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "concat", "-safe", "0", "-i", f.name, "-c", "copy", str(joined)], check=True)
        Path(f.name).unlink(missing_ok=True)
        if quality == "size":
            if joined.stat().st_size <= max_mb * 1048576 * 0.98:  # already under the limit: keep the original quality
                shutil.copy(joined, comp)
                note = f"Zusammenschnitt {comp.stat().st_size / 1048576:.0f} MB, schon unter dem Limit von {max_mb:.0f} MB (Originalqualität)"
            else:  # too big: re-encode to use the whole size budget
                _two_pass(joined, comp, kbps, height)
                if comp.stat().st_size > max_mb * 1048576:  # rare: retry once with a lower bitrate
                    _two_pass(joined, comp, int(kbps * 0.85), height)
                mb = comp.stat().st_size / 1048576
                note = f"Zusammenschnitt {mb:.0f} MB (Limit {max_mb:.0f} MB)"
                if mb > max_mb:
                    note += " – Limit trotz niedriger Qualität nicht erreicht, bitte weniger Rallies oder ein größeres Limit wählen"
        # chapter marks, so a player like VLC can jump from rally to rally
        names = titles or [f"Ballwechsel {i}" for i in range(1, len(parts) + 1)]
        chapters = chapter_list([_seconds(p) for p in parts], names)
        add_chapters(comp, chapters)
        (out_dir / f"{video.stem}_Kapitel.txt").write_text(timestamp_list(chapters), encoding="utf-8")
    return {"clips": parts, "compilation": comp, "note": note}
