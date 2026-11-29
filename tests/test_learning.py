"""Tests for the detection of phase 3: threshold without cut ranges, strictness, pause labels, the model bundle,
learning from the decisions in one video, renewing outdated proposals.

Run: .venv\\Scripts\\python -m unittest discover -s tests -t ."""
import json
import shutil
import tempfile
import unittest
from pathlib import Path

import numpy as np

from rallytrim import embed, model, review, store
from rallytrim.detect import propose
from tests.test_foundation import Sandbox, fake_probs

FPS = embed.FPS


class Threshold(unittest.TestCase):
    def test_cut_warm_up_does_not_shift_the_threshold(self):
        """A long cut range is 'no play'; it must not pull the per-video threshold down."""
        p = np.full(400 * FPS, 0.3)                      # pauses look like 0.3 in this video
        for a in range(220, 400, 15):
            p[a * FPS:(a + 6) * FPS] = 0.7               # rallies of 6 s every 15 s
        p[:200 * FPS] = 0.0
        out = propose(p, FPS, 3, cuts=[{"start": 0, "end": 200}])
        self.assertEqual(len(out), 12)                    # one per rally, not one long block
        self.assertTrue(all(r["end"] - r["start"] < 9 for r in out))

    def test_strictness_separates_glued_rallies(self):
        p = np.full(120 * FPS, 0.1)
        for a in (10, 22, 34):
            p[a * FPS:(a + 8) * FPS] = 0.8   # three rallies ...
            p[(a + 8) * FPS:(a + 12) * FPS] = 0.42  # ... with pauses that still look a bit like play
        p[60 * FPS:] = 0.05
        n = {s: len(propose(p, FPS, 3, strictness=s)) for s in (-2, 0, 2)}
        self.assertLessEqual(n[-2], 1)  # generous: one long block
        self.assertEqual(n[2], 3)       # strict: three separate rallies


class Ends(unittest.TestCase):
    def test_strict_threshold_does_not_cut_off_the_end(self):
        """The strict threshold finds the rally; its end follows the curve down to the plain threshold."""
        p = np.full(120 * FPS, 0.05)
        for a in (10, 40, 70, 100):
            p[a * FPS:(a + 6) * FPS] = 0.6        # clear play ...
            p[(a + 6) * FPS:(a + 9) * FPS] = 0.26  # ... and its last seconds: between the plain and the strict threshold
        strict = propose(p, FPS, 3, end_pad=0)[0]
        self.assertGreaterEqual(strict["end"], 18.5)  # without following the curve down it ended at about 16.5
        self.assertEqual(propose(p, FPS, 3, end_pad=0.5)[0]["end"], strict["end"] + 0.5)

    def test_after_roll_never_runs_into_the_next_rally(self):
        p = np.full(60 * FPS, 0.05)
        p[10 * FPS:16 * FPS] = 0.7
        p[18 * FPS:24 * FPS] = 0.7   # next one 2 s later; its 1-s lead-in starts at 17 s
        out = propose(p, FPS, 3, end_pad=3)
        self.assertEqual(len(out), 2)
        self.assertLessEqual(out[0]["end"], out[1]["start"])


class PauseLabels(unittest.TestCase):
    def test_moments_around_a_confirmed_rally_count_as_pause(self):
        d = {"rallies": [{"start": 10, "end": 15, "status": "accepted"}, {"start": 30, "end": 34, "status": "rejected"}]}
        y = model.manual_frame_labels(50 * FPS, d)
        at = lambda t: y[int(t * FPS)]
        self.assertEqual((at(12), at(8), at(16), at(31)), (1, 0, 0, 0))
        self.assertEqual((at(5), at(20), at(40)), (-1, -1, -1))  # far away: unknown
        y2 = model.manual_frame_labels(50 * FPS, d, pauses=False)
        self.assertEqual(y2[int(8 * FPS)], -1)

    def test_long_unedited_decisions_are_left_out_until_the_video_is_finished(self):
        long = {"start": 10, "end": 40, "status": "rejected"}
        y = model.manual_frame_labels(60 * FPS, {"rallies": [long, {"start": 45, "end": 50, "status": "accepted"}]})
        self.assertEqual(y[int(20 * FPS)], -1)  # a 30-s block rejected as a whole: not learned
        y = model.manual_frame_labels(60 * FPS, {"rallies": [dict(long, edited=True), {"start": 45, "end": 50, "status": "accepted"}]})
        self.assertEqual(y[int(20 * FPS)], 0)  # you worked on it: learned
        y = model.manual_frame_labels(60 * FPS, {"fully_reviewed": True, "rallies": [long]})
        self.assertEqual(y[int(20 * FPS)], 0)  # finished video: everything counts


class Bundle(unittest.TestCase):
    """Train the reduced model on synthetic embeddings, including a video whose file is gone."""

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        (self.tmp / "labels" / "manual").mkdir(parents=True)
        (self.tmp / "output").mkdir()
        self.saved = {k: getattr(model, k) for k in ("ROOT", "LABELS", "BUNDLE_PATH", "BASE_PATH", "PCA_DIMS")}
        self.saved_embed_root = embed.ROOT
        model.ROOT = embed.ROOT = self.tmp
        model.LABELS = self.tmp / "labels"
        model.BUNDLE_PATH = self.tmp / "models" / "rally_model.joblib"
        model.BASE_PATH = self.tmp / "models" / "base_model.npz"
        model.PCA_DIMS = 16
        model._bundle_cache.clear(); model._prob_cache.clear()
        self.rng = np.random.default_rng(0)
        self.direction = self.rng.normal(size=2048)

    def tearDown(self):
        for k, v in self.saved.items():
            setattr(model, k, v)
        embed.ROOT = self.saved_embed_root
        model._bundle_cache.clear(); model._prob_cache.clear()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def fake_video(self, name, rallies, strength=1.0, keep_file=True, direction=None):
        n = 300 * FPS
        t = np.arange(n) / FPS
        on = np.zeros(n)
        for a, b in rallies:
            on[(t >= a) & (t < b)] = 1
        d = self.direction if direction is None else direction
        E = (self.rng.normal(size=(n, 2048)) + np.outer(on * strength, d)).astype(np.float32)
        v = self.tmp / "videos" / name
        v.parent.mkdir(exist_ok=True)
        v.write_bytes(name.encode() * 10)
        key = embed.video_key(v)
        np.save(self.tmp / "output" / f"{key}.emb2.npy", E)
        if not keep_file:
            v.unlink()
        return v, key

    def review_for(self, v, key, rallies, fully=True):
        d = {"video": str(v), "fully_reviewed": fully, "rallies": [{"start": a, "end": b, "status": "accepted"} for a, b in rallies]}
        (self.tmp / "labels" / "manual" / f"{key}.json").write_text(json.dumps(d))
        return d

    def test_train_without_video_file_then_learn_for_one_video(self):
        ral = [(a, a + 6) for a in range(10, 290, 20)]
        v1, k1 = self.fake_video("a.mp4", ral, keep_file=False)  # file deleted, analysis still there
        self.review_for(v1, k1, ral)
        v2, k2 = self.fake_video("b.mp4", ral)
        self.review_for(v2, k2, ral)
        used = model.train_all()
        self.assertEqual(used["videos"], 2)
        self.assertTrue(model.BUNDLE_PATH.exists())
        # a new hall where rallies look different (mostly another direction): the first decisions help
        new_r = [(a, a + 5) for a in range(15, 290, 18)]
        other = 0.15 * self.direction + self.rng.normal(size=2048) * 0.25
        v3, k3 = self.fake_video("c.mp4", new_r, direction=other)
        part = {"rev": 4, "fully_reviewed": False,
                "rallies": [{"start": a, "end": b, "status": "accepted"} for a, b in new_r[:5]]}
        self.assertTrue(model.can_adapt(part))
        t = np.arange(300 * FPS) / FPS
        truth = np.zeros(len(t))
        for a, b in new_r:
            truth[(t >= a) & (t < b)] = 1
        later = t >= 100
        def gap(p):  # how clearly rallies stand out from pauses in the part not reviewed yet
            return p[later & (truth == 1)].mean() - p[later & (truth == 0)].mean()
        g_global, g_learned = gap(model.probabilities(v3)), gap(model.probabilities(v3, review=part))
        self.assertGreater(g_learned, g_global + 0.2)
        self.assertIsNone(model.adapted(v3, {"rallies": part["rallies"][:2]}))  # too few decisions yet


class BaseModel(Bundle):
    test_train_without_video_file_then_learn_for_one_video = None  # only the setup is shared

    def test_base_model_is_used_until_enough_videos_are_finished(self):
        ral = [(a, a + 6) for a in range(10, 290, 20)]
        v1, k1 = self.fake_video("a.mp4", ral)
        self.review_for(v1, k1, ral)
        self.assertEqual(model.save_base_model(), 1)
        self.assertEqual(set(np.load(model.BASE_PATH).files), {"coef", "intercept"})  # weights only
        r = model.train_all()
        self.assertTrue(r["skipped"])                       # one finished video: keep the base model
        self.assertFalse(model.BUNDLE_PATH.exists())
        t = np.arange(300 * FPS) / FPS
        on = np.array([any(a <= x < b for a, b in ral) for x in t])
        p = model.predict(v1)
        self.assertGreater(p[on].mean(), p[~on].mean() + 0.5)
        for name in ("b.mp4", "c.mp4"):
            v, k = self.fake_video(name, ral)
            self.review_for(v, k, ral)
        self.assertFalse(model.train_all()["skipped"])      # third finished video: own model
        self.assertTrue(model.BUNDLE_PATH.exists())


class Renewing(Sandbox):
    def test_outdated_open_proposals_are_renewed_on_opening(self):
        v = self.video("a.mp4")
        self.analysed(v)
        k = self.key(v)
        d = self.client.get(f"/api/review/{k}").get_json()
        rallies = d["rallies"]
        rallies[0]["status"] = "rejected"
        self.client.post(f"/api/review/{k}", json={"rev": d["rev"], "rallies": rallies})
        self.assertNotIn("renewed", self.client.get(f"/api/review/{k}").get_json())  # same model: nothing to do
        self.model_version = "m2"  # the model was retrained
        d2 = self.client.get(f"/api/review/{k}").get_json()
        self.assertEqual(d2["renewed"], {"before": 2, "after": 2})
        self.assertEqual(d2["rallies"][0]["status"], "rejected")  # decisions stay
        self.assertEqual(d2["params"]["model"], "m2")

    def test_proposals_from_an_older_method_are_renewed(self):
        from rallytrim import detect
        v = self.video("a.mp4")
        self.analysed(v)
        k = self.key(v)
        self.client.get(f"/api/review/{k}")
        d = store.load(v)
        d["params"]["algo"] = detect.ALGO_VERSION - 1  # made with the previous way of finding the ends
        store.save(v, d)
        d2 = self.client.get(f"/api/review/{k}").get_json()
        self.assertIn("renewed", d2)
        self.assertEqual(d2["params"]["algo"], detect.ALGO_VERSION)

    def test_after_roll_is_remembered(self):
        v = self.video("a.mp4")
        self.analysed(v)
        k = self.key(v)
        first = self.client.get(f"/api/review/{k}").get_json()["rallies"][0]
        d = self.client.post(f"/api/redetect/{k}", json={"end_pad": 1.5}).get_json()
        self.assertEqual(d["params"]["end_pad"], 1.5)
        self.assertAlmostEqual(d["rallies"][0]["end"], first["end"] + 1.0, places=2)  # default was 0.5

    def test_renew_only_after_a_time(self):
        v = self.video("a.mp4")
        self.analysed(v)
        k = self.key(v)
        d = self.client.get(f"/api/review/{k}").get_json()
        first = d["rallies"][0]
        moved = dict(first, end=first["end"] - 1)  # an open proposal you have not decided on, slightly different
        self.client.post(f"/api/review/{k}", json={"rev": d["rev"], "rallies": [moved] + d["rallies"][1:]})
        d2 = self.client.post(f"/api/redetect/{k}", json={"after": 30}).get_json()
        self.assertEqual(d2["rallies"][0]["end"], moved["end"])  # before 30 s: left alone
        self.assertEqual(d2["params"]["min_len"], 3)  # remembered from the first detection

    def test_strictness_is_remembered(self):
        v = self.video("a.mp4")
        self.analysed(v)
        k = self.key(v)
        self.client.get(f"/api/review/{k}")
        d = self.client.post(f"/api/redetect/{k}", json={"strictness": 2, "min_len": 1.5}).get_json()
        self.assertEqual(d["params"]["strictness"], 2)
        self.assertEqual(self.client.post(f"/api/redetect/{k}", json={}).get_json()["params"]["strictness"], 2)


if __name__ == "__main__":
    unittest.main()
