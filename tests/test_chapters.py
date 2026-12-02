"""Chapter marks in the compilation (needs ffmpeg and ffprobe)."""
import json
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

from rallytrim import review
from rallytrim.detect import Rally
from rallytrim.export import chapter_list, export, ffmetadata, timestamp_list


class Text(unittest.TestCase):
    def test_lists(self):
        ch = chapter_list([4.0, 70.0, 5.0], ["A", "B=x", "C"])
        self.assertEqual([(a, b) for a, b, _ in ch], [(0, 4), (4, 74), (74, 79)])
        self.assertEqual(timestamp_list(ch), "0:00 A\n0:04 B=x\n1:14 C\n")
        self.assertIn("title=B\=x", ffmetadata(ch))

    def test_titles_mark_highlights(self):
        d = {"rallies": [{"start": 10, "end": 15, "star": True}, {"start": 20, "end": 25}]}
        self.assertEqual(review.chapter_titles(d, [Rally(10, 15, 0), Rally(20, 25, 0)]), ["Ballwechsel 1 ★", "Ballwechsel 2"])


@unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "ffmpeg not installed")
class Compilation(unittest.TestCase):
    def test_compilation_has_chapters_in_all_modes(self):
        tmp = Path(tempfile.mkdtemp())
        try:
            src = tmp / "src.mp4"
            subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc=size=320x180:rate=30:duration=12", "-f", "lavfi",
                            "-i", "sine=duration=12", "-shortest", "-pix_fmt", "yuv420p", str(src)], check=True)
            rallies = [Rally(1, 3, 0), Rally(5, 8, 0)]
            for quality, max_mb in (("original", None), ("size", 50)):
                res = export(src, rallies, tmp / quality, quality=quality, max_mb=max_mb, titles=["Ballwechsel 1", "Ballwechsel 2 ★"])
                out = subprocess.run(["ffprobe", "-v", "error", "-print_format", "json", "-show_chapters", str(res["compilation"])],
                                     capture_output=True, text=True, encoding="utf-8", check=True).stdout
                chapters = json.loads(out)["chapters"]
                self.assertEqual([c["tags"]["title"] for c in chapters], ["Ballwechsel 1", "Ballwechsel 2 ★"])
                self.assertAlmostEqual(float(chapters[1]["start_time"]), 2.0, delta=0.15)
                self.assertEqual((tmp / quality / "src_Kapitel.txt").read_text(encoding="utf-8").splitlines()[1], "0:02 Ballwechsel 2 ★")
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    def test_several_qualities_in_one_run(self):
        tmp = Path(tempfile.mkdtemp())
        try:
            src = tmp / "Spiel ü.mp4"
            subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc=size=640x480:rate=30:duration=12", "-f", "lavfi",
                            "-i", "sine=duration=12", "-shortest", "-pix_fmt", "yuv420p", str(src)], check=True)
            rallies = [Rally(1, 3, 0), Rally(5, 8, 0)]
            res = export(src, rallies, tmp / "out", quality=["size", "compact", "original"], max_mb=50)
            names = sorted(p.name for p in (tmp / "out").glob("*_compilation.mp4"))
            self.assertEqual(names, ["Spiel ü_kompakt_compilation.mp4", "Spiel ü_original_compilation.mp4", "Spiel ü_verschicken_compilation.mp4"])
            self.assertEqual([q for q, _, _ in res["compilations"]], ["original", "compact", "size"])
            self.assertEqual(len(list((tmp / "out").glob("rally_*.mp4"))), 2)  # the clips only once
            # a later export with one quality removes the others and uses the plain name again
            export(src, rallies, tmp / "out", quality="original", individual=False)
            self.assertEqual([p.name for p in (tmp / "out").glob("*.mp4")], ["Spiel ü_compilation.mp4"])
        finally:
            shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    unittest.main()
