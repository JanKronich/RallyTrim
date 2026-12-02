"""Tests for the phase-0 foundation: stable video ids, review format v2 with revisions, live proposals, job queue.

Run: .venv\\Scripts\\python -m unittest discover -s tests -v
Everything runs in a temporary folder with fake videos and a fake model; no GPU, no real labels are touched."""
import json
import shutil
import tempfile
import threading
import time
import unittest
from pathlib import Path

import numpy as np

from rallytrim import embed, jobs, model, review, store
from rallytrim.detect import propose

FPS = embed.FPS


def fake_probs(n_seconds=120, rallies=((10, 20), (40, 47), (70, 71), (90, 100))):
    """Probability curve with clear rallies at the given seconds."""
    p = np.full(n_seconds * FPS, 0.05)
    for a, b in rallies:
        p[a * FPS:b * FPS] = 0.95
    return p


class Sandbox(unittest.TestCase):
    """Points every path of the app at a temporary folder and replaces the model with a fake curve."""

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        (self.tmp / "Videos" / "Halle").mkdir(parents=True)
        (self.tmp / "labels" / "manual").mkdir(parents=True)
        (self.tmp / "output").mkdir()
        self._saved = {(review, "ROOT"): review.ROOT, (review, "VIDEO_DIRS"): review.VIDEO_DIRS,
                       (review, "LIBRARY"): review.LIBRARY, (review, "EXPORTS"): review.EXPORTS, (review, "HIDDEN"): review.HIDDEN,
                       (model, "ROOT"): model.ROOT, (model, "LABELS"): model.LABELS, (embed, "ROOT"): embed.ROOT,
                       (model, "probabilities"): model.probabilities, (review, "JOBS"): review.JOBS,
                       (model, "model_stamp"): model.model_stamp, (model, "has_bundle"): model.has_bundle}
        review.ROOT = model.ROOT = embed.ROOT = self.tmp
        review.VIDEO_DIRS = [self.tmp / "Videos"]
        review.LIBRARY = self.tmp / "labels" / "library.json"
        review.HIDDEN = self.tmp / "labels" / "hidden.json"
        review.EXPORTS = self.tmp / "Exporte"
        model.LABELS = self.tmp / "labels"
        self.prob_calls = 0

        self.model_version = "m1"
        model.model_stamp = lambda: self.model_version  # no real model file is touched
        model.has_bundle = lambda: False

        def probs(video, progress=None, review=None):
            self.prob_calls += 1
            if progress:
                progress(0.5, "Video wird analysiert")
            return fake_probs()

        model.probabilities = probs
        review.JOBS = jobs.JobManager(lanes=("gpu", "export", "media"))
        review._index_cache["at"] = 0.0
        self.client = review.app.test_client()

    def tearDown(self):
        # let background jobs finish first: one that is still running would write into the real folders once the
        # paths below are restored
        for job in review.JOBS.snapshot():
            review.JOBS.wait(job["name"], timeout=10)
        for (mod, name), value in self._saved.items():
            setattr(mod, name, value)
        review._index_cache["at"] = 0.0
        shutil.rmtree(self.tmp, ignore_errors=True)

    def video(self, name: str, size: int = 100) -> Path:
        p = self.tmp / "Videos" / "Halle" / name
        p.write_bytes(b"x" * size)
        review._index_cache["at"] = 0.0
        return p

    def analysed(self, video: Path):
        """Pretend the slow image analysis is done (embedding cache present)."""
        np.save(embed.cache_path(video), np.zeros((2, 2), np.float32))

    def key(self, video: Path) -> str:
        return embed.video_key(video)


class StableIds(Sandbox):
    def test_adding_a_video_does_not_redirect_saves(self):
        """The old list-position ids sent saves to the wrong video once a new video appeared."""
        b = self.video("b.mp4")
        self.analysed(b)
        kb = self.key(b)
        d = self.client.get(f"/api/review/{kb}").get_json()
        self.assertEqual(d["state"], "ready")
        self.video("a.mp4")  # sorts before b: with list positions, b's old id would now point at a
        r = self.client.post(f"/api/review/{kb}", json={"rev": d["rev"], "rallies": [{"start": 1, "end": 5, "status": "accepted"}]})
        self.assertEqual(r.status_code, 200)
        saved = json.loads(store.path(b).read_text(encoding="utf-8"))
        self.assertEqual(saved["rallies"][0]["start"], 1)
        self.assertFalse(store.path(self.tmp / "Videos" / "Halle" / "a.mp4").exists())

    def test_video_list_uses_keys(self):
        a = self.video("a.mp4")
        ids = [x["id"] for x in self.client.get("/api/videos").get_json()]
        self.assertEqual(ids, [self.key(a)])

    def test_unknown_key_is_404(self):
        self.assertEqual(self.client.get("/api/review/nope-12345678").status_code, 404)
        self.assertEqual(self.client.get("/video/nope-12345678").status_code, 404)


class ReviewFormat(Sandbox):
    def test_old_file_is_read_as_version_2(self):
        v = self.video("a.mp4")
        store.path(v).write_text(json.dumps({"fully_reviewed": True, "video": "x", "rallies": [
            {"start": 5, "end": 9, "status": "accepted"}, {"start": 1, "end": 3, "status": "rejected"}],
            "cuts": [{"start": 0, "end": 0.5}]}), encoding="utf-8")
        d = self.client.get(f"/api/review/{self.key(v)}").get_json()
        self.assertEqual((d["state"], d["version"], d["rev"]), ("ready", 2, 0))
        self.assertEqual([r["start"] for r in d["rallies"]], [1, 5])  # sorted
        self.assertTrue(all(r["id"].startswith("r") for r in d["rallies"]))
        self.assertNotIn("source", d["rallies"][0])  # origin of old entries is unknown, not invented
        self.assertTrue(d["fully_reviewed"])

    def test_save_checks_and_cleans(self):
        v = self.video("a.mp4")
        r = self.client.post(f"/api/review/{self.key(v)}", json={"rev": 0, "rallies": [
            {"id": "r1", "start": 9, "end": 12, "status": "accepted", "source": "manual", "edited": True},
            {"id": "r1", "start": 2, "end": 4, "status": "weird"},  # duplicate id, unknown status
            {"start": 5, "end": 4},  # end before start: dropped
            {"start": "x", "end": 3}],  # not a number: dropped
            "cuts": [{"start": 0, "end": 2}, {"start": 1, "end": 3}]})
        self.assertEqual(r.get_json()["rev"], 1)
        d = store.load(v)
        self.assertEqual([(x["start"], x["status"]) for x in d["rallies"]], [(2, "pending"), (9, "accepted")])
        self.assertEqual(len({x["id"] for x in d["rallies"]}), 2)
        self.assertEqual(d["cuts"], [{"start": 0, "end": 3}])  # merged
        self.assertEqual(d["rallies"][1]["source"], "manual")
        self.assertFalse(list(store.path(v).parent.glob("*.tmp")))  # atomic write leaves nothing behind

    def test_stale_revision_is_refused(self):
        v = self.video("a.mp4")
        k = self.key(v)
        body = {"rallies": [{"start": 1, "end": 4, "status": "accepted"}]}
        self.assertEqual(self.client.post(f"/api/review/{k}", json={**body, "rev": 0}).get_json()["rev"], 1)
        r = self.client.post(f"/api/review/{k}", json={**body, "rev": 0})  # second tab still on revision 0
        self.assertEqual(r.status_code, 409)
        self.assertTrue(r.get_json()["conflict"])
        self.assertEqual(self.client.post(f"/api/review/{k}", json={**body, "rev": 1}).status_code, 200)

    def test_invalid_body(self):
        v = self.video("a.mp4")
        self.assertEqual(self.client.post(f"/api/review/{self.key(v)}", json={"rallies": "no"}).status_code, 400)


class Proposals(Sandbox):
    def test_analysed_video_is_ready_at_once(self):
        v = self.video("a.mp4")
        self.analysed(v)
        d = self.client.get(f"/api/review/{self.key(v)}?min_len=3").get_json()
        self.assertEqual(d["state"], "ready")
        self.assertEqual(len(d["rallies"]), 3)  # the 1-s rally at 70 s (2 s with lead-in) is shorter than 3 s
        r = d["rallies"][0]
        self.assertEqual((r["status"], r["source"]), ("pending", "model"))
        self.assertGreater(r["confidence"], 0.5)
        self.assertEqual(d["params"]["min_len"], 3)

    def test_new_video_is_detected_in_the_background(self):
        v = self.video("a.mp4")
        k = self.key(v)
        d = self.client.get(f"/api/review/{k}").get_json()
        self.assertIn(d["state"], ("queued", "running", "ready"))
        review.JOBS.wait(f"detect:{k}", timeout=5)
        d = self.client.get(f"/api/review/{k}").get_json()
        self.assertEqual(d["state"], "ready")
        self.assertEqual(len(d["rallies"]), 3)

    def test_detection_error_is_reported_once(self):
        v = self.video("a.mp4")
        k = self.key(v)

        def broken(video, progress=None, review=None):
            raise RuntimeError("kaputt")

        model.probabilities = broken
        self.client.get(f"/api/review/{k}")
        review.JOBS.wait(f"detect:{k}", timeout=5)
        d = self.client.get(f"/api/review/{k}").get_json()
        self.assertEqual(d["state"], "error")
        self.assertIn("kaputt", d["msg"])

    def test_min_length_change_keeps_decisions(self):
        v = self.video("a.mp4")
        self.analysed(v)
        k = self.key(v)
        d = self.client.get(f"/api/review/{k}?min_len=3").get_json()
        rallies = d["rallies"]
        rallies[0]["status"] = "rejected"
        rallies.append({"id": "rmanual", "start": 110, "end": 115, "status": "accepted", "source": "manual"})
        self.client.post(f"/api/review/{k}", json={"rev": d["rev"], "rallies": rallies})
        d2 = self.client.post(f"/api/redetect/{k}", json={"min_len": 1.5}).get_json()
        self.assertEqual(d2["state"], "ready")
        starts = {(r["start"], r["status"]) for r in d2["rallies"]}
        self.assertIn((rallies[0]["start"], "rejected"), starts)  # decision kept
        self.assertIn((110, "accepted"), starts)  # manual rally kept
        self.assertEqual(len([r for r in d2["rallies"] if r["status"] == "pending"]), 3)  # the short one at 70 s now included
        self.assertEqual(d2["rev"], d["rev"] + 2)

    def test_proposals_preview_does_not_save(self):
        v = self.video("a.mp4")
        self.analysed(v)
        r = self.client.get(f"/api/proposals/{self.key(v)}?min_len=1").get_json()
        self.assertEqual(len(r["rallies"]), 4)
        self.assertIsNone(store.load(v))

    def test_probability_curve(self):
        v = self.video("a.mp4")
        self.assertEqual(self.client.get(f"/api/probs/{self.key(v)}").status_code, 409)  # not analysed yet
        self.analysed(v)
        r = self.client.get(f"/api/probs/{self.key(v)}").get_json()
        self.assertEqual((r["fps"], len(r["p"])), (FPS, 120 * FPS))
        self.assertTrue(0 < r["threshold"] < 1)


class ProposeFunction(unittest.TestCase):
    def test_cuts_are_respected(self):
        out = propose(fake_probs(), FPS, min_len=3, cuts=[{"start": 0, "end": 15}])
        self.assertTrue(all(r["start"] >= 15 for r in out))
        self.assertEqual(out[0]["start"], 15)  # the part of the first rally after the cut, still >= 3 s

    def test_threshold_override(self):
        p = fake_probs()
        p[30 * FPS:36 * FPS] = 0.4  # a weak candidate
        self.assertEqual(len(propose(p, FPS, 4, thr=0.6)), 3)
        self.assertEqual(len(propose(p, FPS, 4, thr=0.3)), 4)


class JobQueue(unittest.TestCase):
    def test_priority_dedupe_and_errors(self):
        jm = jobs.JobManager(lanes=("gpu",))
        gate, order = threading.Event(), []

        def blocker(report):
            gate.wait(5)
            order.append("first")

        def step(name):
            def fn(report):
                report(0.5, "halb")
                order.append(name)
                return name
            return fn

        jm.submit("first", blocker)
        time.sleep(0.05)
        jm.submit("bg", step("bg"), priority=jobs.PRIORITY_BACKGROUND)
        jm.submit("now", step("now"), priority=jobs.PRIORITY_NOW)
        jm.submit("bg2", step("bg2"), priority=jobs.PRIORITY_BACKGROUND)
        self.assertEqual(jm.position("bg2"), 3)  # first (running), now, bg
        again = jm.submit("bg2", step("other"), priority=jobs.PRIORITY_NOW)  # same name: same job, raised priority
        self.assertIs(again, jm.get("bg2"))
        jm.submit("bad", lambda report: 1 / 0, priority=jobs.PRIORITY_BACKGROUND)
        gate.set()
        jm.wait("bad", timeout=5)
        self.assertEqual(order, ["first", "now", "bg2", "bg"])
        self.assertEqual(jm.get("bad").state, "error")
        self.assertIn("ZeroDivisionError", jm.get("bad").msg)
        self.assertEqual(jm.get("now").msg, "now")

    def test_events_and_group_summary(self):
        jm = jobs.JobManager(lanes=("gpu",))
        q = jm.subscribe()
        jm.submit("a", lambda r: "ok", group="g")
        jm.submit("b", lambda r: "ok", group="g")
        jm.wait("b", timeout=5)
        jm.wait("a", timeout=5)
        names = set()
        while not q.empty():
            names.add(q.get()["name"])
        self.assertEqual(names, {"a", "b"})
        self.assertEqual(jm.group_summary("g")["state"], "done")
        self.assertEqual(jm.group_summary("none")["state"], "idle")

    def test_export_lane_runs_beside_gpu_lane(self):
        jm = jobs.JobManager()
        gate = threading.Event()
        jm.submit("long", lambda r: gate.wait(5) and "ok")
        jm.submit("export", lambda r: "done", lane="export")
        self.assertEqual(jm.wait("export", timeout=2).state, "done")  # did not wait for the GPU job
        gate.set()


if __name__ == "__main__":
    unittest.main()
