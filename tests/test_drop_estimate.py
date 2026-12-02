"""Drag & drop upload and the size estimate of an export."""
import unittest

from rallytrim import export as export_mod
from rallytrim import review, store
from tests.test_foundation import Sandbox


class Upload(Sandbox):
    def put(self, name, data, folder=""):
        return self.client.put(f"/api/upload?name={name}&folder={folder}", data=data, content_type="application/octet-stream")

    def names(self):
        return sorted(v["name"] for v in self.client.get("/api/videos").get_json())

    def test_copies_into_videos_and_never_overwrites(self):
        r = self.put("a.mp4", b"x" * 100).get_json()
        self.assertTrue(r["ok"] and r["id"])
        target = self.tmp / "Videos" / "a.mp4"
        self.assertEqual(target.read_bytes(), b"x" * 100)
        self.assertTrue(self.put("a.mp4", b"y" * 50).get_json()["ok"])
        self.assertEqual(target.read_bytes(), b"x" * 100)
        self.assertEqual(self.names(), ["a (2).mp4", "a.mp4"])
        self.assertFalse(list((self.tmp / "Videos").rglob("*.part")))

    def test_names_cannot_leave_the_folder(self):
        self.assertTrue(self.put("..%2F..%2Fevil.mp4", b"z" * 10, folder="..%2F..").get_json()["ok"])
        self.assertFalse((self.tmp.parent / "evil.mp4").exists())
        self.assertTrue(list((self.tmp / "Videos").rglob("evil.mp4")))

    def test_only_videos_and_not_empty(self):
        self.assertEqual(self.put("a.exe", b"x").status_code, 400)
        self.assertEqual(self.put("a.mp4", b"").status_code, 400)
        self.assertEqual(self.client.post("/api/upload/check", json={"name": "a.txt", "size": 3}).status_code, 400)

    def test_known_video_is_not_copied_again_and_comes_back_if_hidden(self):
        v = self.video("a.mp4", size=100)
        r = self.client.post("/api/upload/check", json={"name": "a.mp4", "size": 100}).get_json()
        self.assertEqual(r["id"], self.key(v))
        review.JOBS.wait(f"detect:{self.key(v)}", timeout=5)  # looking it up started its detection
        self.client.post(f"/api/library/remove/{self.key(v)}")
        self.assertEqual(self.names(), [])
        self.client.post("/api/upload/check", json={"name": "a.mp4", "size": 100})
        self.assertEqual(self.names(), ["a.mp4"])
        self.assertIsNone(self.client.post("/api/upload/check", json={"name": "a.mp4", "size": 99}).get_json()["id"])


class Estimate(Sandbox):
    def setUp(self):
        super().setUp()
        self._rate = export_mod.sample_rate
        self.calls = 0

        def fake(video, rallies, quality, samples=3):
            self.calls += 1
            return 1048576.0 if quality == "original" else 262144.0  # 1 MB/s and 0.25 MB/s

        export_mod.sample_rate = fake
        review._rate_cache.clear()
        self.v = self.video("a.mp4")
        self.k = self.key(self.v)
        store.save(self.v, {"rallies": [{"start": 0, "end": 10, "status": "accepted", "star": True},
                                        {"start": 20, "end": 30, "status": "pending"},
                                        {"start": 40, "end": 50, "status": "rejected"}]})

    def tearDown(self):
        export_mod.sample_rate = self._rate
        review._rate_cache.clear()
        super().tearDown()

    def est(self, **body):
        return self.client.post(f"/api/estimate/{self.k}", json=body).get_json()

    def test_follows_selection_quality_and_limit(self):
        self.assertEqual((self.est(include="all")["mb"], self.est(include="accepted")["mb"], self.est(include="starred")["mb"]), (20, 10, 10))
        self.assertEqual(self.calls, 1)  # measured once per video and quality
        self.assertEqual(self.est(include="all", quality="small")["mb"], 5)
        r = self.est(include="all", quality="size", max_mb=8)
        self.assertTrue(r["limited"])
        self.assertEqual((r["compilation_mb"], r["mb"]), (7.6, 20))
        self.assertFalse(self.est(include="all", quality="size", max_mb=500)["limited"])

    def test_bad_input(self):
        self.assertEqual(self.client.post(f"/api/estimate/{self.k}", json={"include": "x"}).status_code, 400)


if __name__ == "__main__":
    unittest.main()
