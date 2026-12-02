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


QUALITIES = ("original", "compact", "small", "size")  # best first
FILE_LABELS = {"original": "original", "compact": "kompakt", "small": "720p", "size": "verschicken"}


def _preset_of(quality: str) -> str:
    return "original" if quality == "size" else quality  # the size limit starts from original quality


def compilation_name(video: Path, quality: str, several: bool) -> str:
    return f"{video.stem}_{FILE_LABELS[quality]}_compilation.mp4" if several else f"{video.stem}_compilation.mp4"


def export(video: Path, rallies, out_dir: Path, individual: bool = True, compilation: bool = True, progress=None,
           quality="original", max_mb: float | None = None, titles: list[str] | None = None):
    """quality: 'original' | 'compact' | 'small' | 'size', or a list of several of them: then there is one compilation per
    quality. The single clips are written once, in the best quality chosen. With 'size' the compilation is encoded to
    stay under max_mb (resolution is lowered automatically if needed).
    Returns {'clips': [...], 'compilation': first Path|None, 'compilations': [(quality, Path, note)], 'note': str}."""
    chosen = [quality] if isinstance(quality, str) else list(quality)
    qualities = [q for q in QUALITIES if q in chosen]
    if not qualities or len(qualities) != len(set(chosen)):
        raise ValueError("Unbekannte Qualität.")
    if "size" in qualities and (not max_mb or max_mb <= 0):
        raise ValueError("Für das Größenlimit wird eine maximale Größe in MB gebraucht.")
    out_dir.mkdir(parents=True, exist_ok=True)
    # remove files of an earlier export, so a re-export with fewer rallies leaves no stale rally_NN files behind
    for old in [*out_dir.glob("rally_*.mp4"), *out_dir.glob("*_compilation.mp4"), *out_dir.glob("*_Kapitel.txt")]:
        old.unlink(missing_ok=True)
    total = sum(r.end - r.start for r in rallies)
    # every encoding (preset) is cut only once; 'original' and 'size' share theirs
    presets = list(dict.fromkeys(_preset_of(q) for q in qualities)) if compilation else [_preset_of(qualities[0])]
    steps = len(rallies) * len(presets) + (len(qualities) if compilation else 0) or 1
    done = 0
    parts: dict[str, list[Path]] = {}
    work = Path(tempfile.mkdtemp())
    try:
        for n, preset in enumerate(presets):
            p = PRESETS[preset]
            enc = _enc_args(p["crf"], p["height"], p["abitrate"])
            keep = individual and n == 0  # the single clips: the first preset is the best one
            folder = out_dir if keep else work / preset
            folder.mkdir(parents=True, exist_ok=True)
            parts[preset] = []
            for i, r in enumerate(rallies, 1):
                if progress:
                    progress(done / steps, f"Rally {i}/{len(rallies)} wird geschnitten" + (f" ({FILE_LABELS[preset]})" if len(presets) > 1 else ""))
                target = folder / f"rally_{i:02d}_{int(r.start)}s_to_{int(round(r.end))}s.mp4"
                cut(video, r.start, r.end, target, enc)
                parts[preset].append(target)
                done += 1
        compilations = []
        if compilation and rallies:
            names = titles or [f"Ballwechsel {i}" for i in range(1, len(rallies) + 1)]
            chapters = None
            for q in qualities:
                if progress:
                    progress(done / steps, "Zusammenschnitt wird erstellt" + (f" ({FILE_LABELS[q]})" if len(qualities) > 1 else ""))
                pieces = parts[_preset_of(q)]
                comp = out_dir / compilation_name(video, q, len(qualities) > 1)
                note = _join(pieces, comp, q, total, max_mb, work)
                # chapter marks, so a player like VLC can jump from rally to rally
                chapters = chapter_list([_seconds(p) for p in pieces], names)
                add_chapters(comp, chapters)
                compilations.append((q, comp, note))
                done += 1
            (out_dir / f"{video.stem}_Kapitel.txt").write_text(timestamp_list(chapters), encoding="utf-8")
        clips = parts[presets[0]] if individual else []
        return {"clips": clips, "compilation": compilations[0][1] if compilations else None, "compilations": compilations,
                "note": " ".join(note for _, _, note in compilations if note)}
    finally:
        shutil.rmtree(work, ignore_errors=True)


def _join(pieces, comp: Path, quality: str, total: float, max_mb: float | None, work: Path) -> str:
    """Join the pieces into comp; for 'size' re-encode if that is too big. Returns a note for the user."""
    listing = work / "list.txt"
    listing.write_text("".join(f"file '{p.resolve().as_posix()}'\n" for p in pieces), encoding="utf-8")
    joined = comp if quality != "size" else work / "joined.mp4"
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "concat", "-safe", "0", "-i", str(listing), "-c", "copy", str(joined)], check=True)
    if quality != "size":
        return ""
    if joined.stat().st_size <= max_mb * 1048576 * 0.98:  # already under the limit: keep the original quality
        shutil.copy(joined, comp)
        return f"Zusammenschnitt {comp.stat().st_size / 1048576:.0f} MB, schon unter dem Limit von {max_mb:.0f} MB (Originalqualität)."
    kbps, height = size_plan(total, max_mb)  # too big: re-encode to use the whole size budget
    _two_pass(joined, comp, kbps, height)
    if comp.stat().st_size > max_mb * 1048576:  # rare: retry once with a lower bitrate
        _two_pass(joined, comp, int(kbps * 0.85), height)
    mb = comp.stat().st_size / 1048576
    if mb > max_mb:
        return (f"Zusammenschnitt {mb:.0f} MB (Limit {max_mb:.0f} MB) – Limit trotz niedriger Qualität nicht erreicht, "
                "bitte weniger Rallies oder ein größeres Limit wählen.")
    return f"Zusammenschnitt {mb:.0f} MB (Limit {max_mb:.0f} MB)."
