"""Background jobs (detection, training, export) in lanes with priorities, plus a change feed for the browser.

Each lane runs one job at a time: the GPU lane (detection, training) so two analyses never fight over the graphics
card, the export lane (ffmpeg) so an export does not wait behind a long detection. Within a lane the job with the
lowest priority number runs first (ties: oldest first), so the video you are looking at overtakes a folder batch.
A job is addressed by its name (e.g. "detect:<video key>"); submitting a name that is already waiting or running
returns that job instead of starting a second one (and raises its priority if the new request is more urgent)."""
import itertools
import queue
import threading
import time
import traceback

PRIORITY_NOW = 0  # the user is waiting for it (video opened, training, export)
PRIORITY_BACKGROUND = 1  # folder batch

_KEEP_FINISHED = 60  # finished jobs kept for the status display
_PUBLISH_EVERY = 0.25  # seconds between progress events of the same job


class Job:
    def __init__(self, name: str, fn, lane: str, priority: int, label: str, group: str | None, seq: int):
        self.name, self.fn, self.lane, self.priority, self.label, self.group, self.seq = name, fn, lane, priority, label, group, seq
        self.state = "queued"  # queued | running | done | error
        self.frac, self.text, self.msg = 0.0, "", ""
        self.created, self.started, self.finished = time.time(), None, None
        self.done = threading.Event()

    def public(self) -> dict:
        return {"name": self.name, "lane": self.lane, "label": self.label, "group": self.group, "state": self.state,
                "progress": {"frac": round(self.frac, 3), "text": self.text}, "msg": self.msg,
                "created": self.created, "finished": self.finished}


class JobManager:
    def __init__(self, lanes=("gpu", "export")):
        self._lock = threading.Condition()
        self._jobs: dict[str, Job] = {}
        self._finished: list[str] = []
        self._seq = itertools.count()
        self._subscribers: list[queue.Queue] = []
        self._last_pub: dict[str, float] = {}
        for lane in lanes:
            threading.Thread(target=self._worker, args=(lane,), daemon=True, name=f"jobs-{lane}").start()

    # ---- submitting and reading -------------------------------------------------------------------------------
    def submit(self, name: str, fn, lane: str = "gpu", priority: int = PRIORITY_NOW, label: str = "", group: str | None = None) -> Job:
        """fn(report) -> message; report(fraction 0..1, text) updates the progress."""
        with self._lock:
            old = self._jobs.get(name)
            if old and old.state in ("queued", "running"):
                if priority < old.priority:
                    old.priority = priority
                self._lock.notify_all()
                return old
            if old:
                self._forget(name)
            job = Job(name, fn, lane, priority, label or name, group, next(self._seq))
            self._jobs[name] = job
            self._lock.notify_all()
        self._publish(job, force=True)
        return job

    def get(self, name: str) -> Job | None:
        with self._lock:
            return self._jobs.get(name)

    def position(self, name: str) -> int:
        """How many jobs of the same lane run before this one (0 = running or next)."""
        with self._lock:
            job = self._jobs.get(name)
            if not job or job.state != "queued":
                return 0
            ahead = [j for j in self._jobs.values() if j.lane == job.lane and
                     (j.state == "running" or (j.state == "queued" and (j.priority, j.seq) < (job.priority, job.seq)))]
            return len(ahead)

    def pop_finished(self, name: str) -> Job | None:
        """Read a finished job once and forget it (so the next request starts a fresh one)."""
        with self._lock:
            job = self._jobs.get(name)
            if job and job.state in ("done", "error"):
                self._forget(name)
                return job
            return None

    def snapshot(self) -> list[dict]:
        with self._lock:
            return [j.public() for j in sorted(self._jobs.values(), key=lambda j: j.seq)]

    def group_summary(self, group: str) -> dict:
        """One job-like status for a group (e.g. all videos of a folder batch)."""
        with self._lock:
            js = [j for j in self._jobs.values() if j.group == group]
        if not js:
            return {"state": "idle", "msg": ""}
        done = [j for j in js if j.state in ("done", "error")]
        errors = [j for j in js if j.state == "error"]
        if len(done) == len(js):
            msg = f"{len(js)} Videos erkannt" + (f", {len(errors)} mit Fehler: {errors[0].msg}" if errors else "")
            return {"state": "error" if len(errors) == len(js) else "done", "msg": msg}
        run = next((j for j in js if j.state == "running"), None)
        frac = (len(done) + (run.frac if run else 0)) / len(js)
        text = f"Video {len(done) + 1}/{len(js)}: {run.label} – {run.text}" if run else f"{len(done)}/{len(js)} fertig, wartet"
        return {"state": "running", "msg": "", "progress": {"frac": round(frac, 3), "text": text}}

    def wait(self, name: str, timeout: float | None = None) -> Job | None:
        job = self.get(name)
        if job:
            job.done.wait(timeout)
        return job

    # ---- change feed ------------------------------------------------------------------------------------------
    def subscribe(self) -> queue.Queue:
        q = queue.Queue(maxsize=100)
        with self._lock:
            self._subscribers.append(q)
        return q

    def unsubscribe(self, q: queue.Queue):
        with self._lock:
            if q in self._subscribers:
                self._subscribers.remove(q)

    def _publish(self, job: Job, force: bool = False):
        now = time.time()
        if not force and now - self._last_pub.get(job.name, 0) < _PUBLISH_EVERY:
            return
        self._last_pub[job.name] = now
        event = job.public()
        with self._lock:
            subs = list(self._subscribers)
        for q in subs:
            try:
                q.put_nowait(event)
            except queue.Full:  # a stalled browser tab must not block the jobs
                pass

    # ---- workers ----------------------------------------------------------------------------------------------
    def _forget(self, name: str):
        self._jobs.pop(name, None)
        if name in self._finished:
            self._finished.remove(name)

    def _next(self, lane: str) -> Job:
        with self._lock:
            while True:
                ready = [j for j in self._jobs.values() if j.lane == lane and j.state == "queued"]
                if ready:
                    job = min(ready, key=lambda j: (j.priority, j.seq))
                    job.state, job.started = "running", time.time()
                    return job
                self._lock.wait()

    def _worker(self, lane: str):
        while True:
            job = self._next(lane)
            self._publish(job, force=True)

            def report(frac: float, text: str = "", job=job):
                job.frac, job.text = min(1.0, max(0.0, float(frac))), text
                self._publish(job)

            try:
                job.msg = job.fn(report) or ""
                job.state, job.frac = "done", 1.0
            except Exception as e:  # shown in the UI
                traceback.print_exc()
                job.state, job.msg = "error", f"{type(e).__name__}: {e}"
            job.finished = time.time()
            with self._lock:
                self._finished.append(job.name)
                while len(self._finished) > _KEEP_FINISHED:
                    self._jobs.pop(self._finished.pop(0), None)
            job.done.set()
            self._publish(job, force=True)
