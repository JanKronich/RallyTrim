"""Tests for the server side of the new interface (phase 1): pages, library, thumbnails, export options.

Run: .venv\\Scripts\\python -m unittest discover -s tests -t ."""
import json
import unittest

from pathlib import Path

from rallytrim import embed
from rallytrim import export as export_mod
from rallytrim import media, review, store
from tests.test_foundation import Sandbox


class Pages(Sandbox):
    def test_index_and_scripts(self):
        r = self.client.get("/")
        page = r.get_data(as_text=True)
        self.assertIn('/web/js/main.js?b=', page)
        self.assertNotIn("__BUILD__", page)  # filled in by the server
        self.assertEqual(self.client.get("/web/js/ops.js").status_code, 200)
        self.assertEqual(self.client.get("/web/../review.py").status_code, 404)
        self.assertEqual(self.client.get("/web/nope.js").status_code, 404)


class Library(Sandbox):
    def test_remove_hides_and_adding_again_brings_it_back(self):
        inside = self.video("a.mp4")          # inside Videos: found by itself, can be taken off the list as well
        outside = self.tmp / "Downloads" / "b.mp4"
        outside.parent.mkdir()
        outside.write_bytes(b"y" * 50)
        review.add_to_library([outside])
        self.analysed(inside)
        k = self.key(inside)
        self.client.get(f"/api/review/{k}")
        before = store.load(inside)
        self.assertEqual({v["name"] for v in self.client.get("/api/videos").get_json()}, {"a.mp4", "b.mp4"})
        self.assertTrue(self.client.post(f"/api/library/remove/{k}").get_json()["ok"])
        self.assertTrue(self.client.post(f"/api/library/remove/{self.key(outside)}", json={"mode": "hide"}).get_json()["ok"])
        self.assertEqual(self.client.get("/api/videos").get_json(), [])
        self.assertTrue(inside.exists() and outside.exists())     # files stay
        self.assertEqual(store.load(inside)["rallies"], before["rallies"])  # the review stays, too
        review.add_to_library([inside, outside])                  # "Video öffnen" again
        self.assertEqual({v["name"] for v in self.client.get("/api/videos").get_json()}, {"a.mp4", "b.mp4"})
        self.assertEqual(store.load(inside)["rallies"], before["rallies"])  # everything is back

    def test_purge_starts_from_scratch_and_keeps_a_safety_copy(self):
        v = self.video("a.mp4")
        self.analysed(v)
        k = self.key(v)
        d = self.client.get(f"/api/review/{k}").get_json()
        rallies = d["rallies"]
        rallies[0]["status"] = "accepted"
        self.client.post(f"/api/review/{k}", json={"rev": d["rev"], "rallies": rallies})
        self.assertEqual(self.client.post(f"/api/library/remove/{k}", json={"mode": "x"}).status_code, 400)
        r = self.client.post(f"/api/library/remove/{k}", json={"mode": "purge"}).get_json()
        self.assertTrue(r["ok"] and Path(r["backup"]).exists())
        self.assertIsNone(store.load(v))                            # no review any more, not used for learning
        self.assertFalse(embed.has_embeddings(v))                   # analysis gone
        self.assertEqual(json.loads(Path(r["backup"]).read_text(encoding="utf-8"))["rallies"][0]["status"], "accepted")
        self.assertIn("_ersetzt", Path(r["backup"]).parts)

    def test_reset_reads_the_video_in_again(self):
        v = self.video("a.mp4")
        self.analysed(v)
        k = self.key(v)
        d = self.client.get(f"/api/review/{k}").get_json()
        rallies = d["rallies"]; rallies[0]["status"] = "rejected"
        self.client.post(f"/api/review/{k}", json={"rev": d["rev"], "rallies": rallies})
        calls = self.prob_calls
        r = self.client.post(f"/api/library/reset/{k}").get_json()
        self.assertTrue(r["ok"])
        self.assertEqual(json.loads(Path(r["backup"]).read_text(encoding="utf-8"))["rallies"][0]["status"], "rejected")
        review.JOBS.wait(f"detect:{k}", timeout=5)
        d2 = self.client.get(f"/api/review/{k}").get_json()
        self.assertEqual(d2["state"], "ready")
        self.assertTrue(all(x["status"] == "pending" for x in d2["rallies"]))  # decisions are gone: fresh proposals
        self.assertGreater(self.prob_calls, calls)

    def test_nothing_is_deleted_while_a_job_runs(self):
        import threading
        v = self.video("a.mp4")
        k = self.key(v)
        gate = threading.Event()
        review.JOBS.submit(f"detect:{k}", lambda report: gate.wait(5))
        self.assertEqual(self.client.post(f"/api/library/reset/{k}").status_code, 409)
        self.assertEqual(self.client.post(f"/api/library/remove/{k}", json={"mode": "purge"}).status_code, 409)
        gate.set()

    def test_video_facts(self):
        v = self.video("a.mp4")
        self.analysed(v)
        self.client.get(f"/api/review/{self.key(v)}")
        info = self.client.get("/api/videos").get_json()[0]
        self.assertEqual((info["total"], info["pending"], info["accepted"]), (3, 3, 0))
        self.assertIsNone(info["thumbs"])


class Thumbnails(Sandbox):
    def setUp(self):
        super().setUp()
        self._make = media.make_thumbs

        def fake(video, progress=None):
            d = media.thumbs_dir(video)
            d.mkdir(parents=True)
            (d / "sheet_001.jpg").write_bytes(b"\xff\xd8jpg")
            meta = {"interval": 2.0, "cols": 10, "rows": 10, "w": 160, "h": 90, "sheets": 1, "count": 60, "duration": 120}
            (d / "meta.json").write_text(json.dumps(meta))
            return meta

        media.make_thumbs = fake

    def tearDown(self):
        media.make_thumbs = self._make
        super().tearDown()

    def test_made_in_background_then_served(self):
        v = self.video("a.mp4")
        k = self.key(v)
        first = self.client.get(f"/api/thumbs/{k}").get_json()
        self.assertIn(first["state"], ("queued", "running", "ready"))
        review.JOBS.wait(f"thumbs:{k}", timeout=5)
        meta = self.client.get(f"/api/thumbs/{k}").get_json()
        self.assertEqual((meta["state"], meta["count"]), ("ready", 60))
        self.assertEqual(self.client.get(f"/thumbs/{k}/sheet_001.jpg").status_code, 200)
        self.assertEqual(self.client.get(f"/thumbs/{k}/meta.json").status_code, 404)
        info = self.client.get("/api/videos").get_json()[0]
        self.assertEqual(info["poster"], {"sheet": 1, "col": 2, "row": 1})  # picture at 20 % of the video

    def test_poster_position(self):
        self.assertEqual(media.poster({"count": 1006, "cols": 10, "rows": 10}), {"sheet": 3, "col": 1, "row": 0})


class ExportOptions(Sandbox):
    def setUp(self):
        super().setUp()
        self.calls = []
        self._export = export_mod.export

        def fake(video, rallies, out, **kw):
            self.calls.append((len(rallies), kw))
            return {"clips": [], "compilation": None, "note": ""}

        export_mod.export = fake
        self.v = self.video("a.mp4")
        self.k = self.key(self.v)
        store.save(self.v, {"rallies": [{"start": 1, "end": 5, "status": "accepted"}, {"start": 10, "end": 15, "status": "pending"},
                                        {"start": 20, "end": 25, "status": "rejected"}]})

    def tearDown(self):
        export_mod.export = self._export
        super().tearDown()

    def run_export(self, body):
        r = self.client.post(f"/api/export/{self.k}", json=body)
        if r.status_code == 200:
            review.JOBS.wait(f"export:{self.k}", timeout=5)
        return r

    def test_all_but_rejected(self):
        self.assertEqual(self.run_export({"include": "all"}).status_code, 200)
        self.assertEqual(self.calls[-1][0], 2)

    def test_only_confirmed_is_the_default_for_the_old_page(self):
        self.assertEqual(self.run_export({}).status_code, 200)
        self.assertEqual(self.calls[-1][0], 1)

    def test_only_highlights(self):
        store.save(self.v, {"rallies": [{"start": 1, "end": 5, "status": "accepted", "star": True},
                                        {"start": 10, "end": 15, "status": "pending", "star": True},
                                        {"start": 20, "end": 25, "status": "rejected", "star": True},
                                        {"start": 30, "end": 35, "status": "accepted"}]})
        self.assertEqual(store.load(self.v)["rallies"][0]["star"], True)   # the mark is kept when saving
        self.assertEqual(self.run_export({"include": "starred"}).status_code, 200)
        self.assertEqual(self.calls[-1][0], 2)                              # a rejected one is no highlight any more
        store.save(self.v, {"rallies": [{"start": 1, "end": 5, "status": "accepted"}]})
        r = self.run_export({"include": "starred"})
        self.assertEqual(r.status_code, 400)
        self.assertIn("★", r.get_json()["msg"])

    def test_several_qualities_at_once(self):
        self.assertEqual(self.run_export({"include": "all", "qualities": ["original", "size"], "max_mb": 100}).status_code, 200)
        self.assertEqual(self.calls[-1][1]["quality"], ["original", "size"])
        self.assertEqual(self.run_export({"qualities": ["original", "huge"]}).status_code, 400)
        self.assertEqual(self.run_export({"qualities": ["size"], "max_mb": 1}).status_code, 400)

    def test_outputs_and_validation(self):
        self.run_export({"include": "all", "individual": False, "compilation": True})
        self.assertEqual((self.calls[-1][1]["individual"], self.calls[-1][1]["compilation"]), (False, True))
        self.assertEqual(self.run_export({"individual": False, "compilation": False}).status_code, 400)
        self.assertEqual(self.run_export({"include": "x"}).status_code, 400)
        store.save(self.v, {"rallies": [{"start": 1, "end": 5, "status": "pending"}]})
        self.assertEqual(self.run_export({"include": "accepted"}).status_code, 400)


if __name__ == "__main__":
    unittest.main()


class Certainty(unittest.TestCase):
    def test_margin_and_sure_flag_are_kept(self):
        from rallytrim.detect import SURE_MARGIN, propose
        from tests.test_foundation import fake_probs
        out = propose(fake_probs(), 2, 3)
        self.assertTrue(all("margin" in r and -1 <= r["margin"] <= 1 for r in out))
        self.assertGreater(out[0]["margin"], SURE_MARGIN)  # a clear rally in the fake curve
        r = store.clean_rally({"start": 1, "end": 4, "status": "accepted", "auto": True, "margin": 0.3})
        self.assertEqual((r["auto"], r["margin"]), (True, 0.3))
        self.assertNotIn("auto", store.clean_rally({"start": 1, "end": 4, "status": "pending", "auto": True}))


class SureMarginInResponse(Sandbox):
    def test_review_tells_the_page_what_counts_as_sure(self):
        from rallytrim.detect import SURE_MARGIN
        v = self.video("a.mp4")
        self.analysed(v)
        d = self.client.get(f"/api/review/{self.key(v)}").get_json()
        self.assertEqual(d["sure_margin"], SURE_MARGIN)
        self.assertFalse(d["can_learn"])  # base model only: no learning while reviewing yet


class Health(Sandbox):
    def test_checks_report_what_is_missing(self):
        import shutil
        saved = shutil.which
        shutil.which = lambda name: None  # as if ffmpeg were not installed
        try:
            r = self.client.get("/api/health").get_json()
        finally:
            shutil.which = saved
        items = {i["id"]: i for i in r["items"]}
        self.assertFalse(r["ok"])
        self.assertEqual((items["ffmpeg"]["level"], items["ffprobe"]["level"]), ("error", "error"))
        self.assertIn("winget", items["ffmpeg"]["detail"])
        self.assertIn(items["python"]["level"], ("ok", "warn"))
        self.assertTrue(any(i["id"].startswith("disk-") for i in r["items"]))
