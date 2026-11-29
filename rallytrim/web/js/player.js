// The video player: plays the selected Ballwechsel ("clip mode", optionally looped) or the video freely.
// Seeking outside the clip switches to free playback; the mode is always shown, never changed silently.

export const FRAME = 1 / 30; // step for "single frame" (exact enough for 25-60 fps videos)

export class Player extends EventTarget {
  constructor(video) {
    super();
    this.v = video;
    this.clip = null;      // {start, end} while in clip mode
    this.loop = true;
    this._previewing = false;
    const check = () => this._check();
    video.addEventListener('timeupdate', check);
    this._iv = setInterval(check, 30); // also when the tab is throttled, the clip end is hit exactly
    video.addEventListener('seeking', () => {
      if (this.clip && !this._previewing && (video.currentTime < this.clip.start - 0.3 || video.currentTime > this.clip.end + 0.3)) this.free();
    });
    video.addEventListener('play', () => {
      // play pressed at the end of a clip that does not loop: continue from here
      if (this.clip && !this.loop && video.currentTime >= this.clip.end - 0.05) this.free();
      this.emit();
    });
    video.addEventListener('pause', () => this.emit());
    video.addEventListener('ratechange', () => this.emit());
  }

  emit() { this.dispatchEvent(new Event('state')); }
  get t() { return this.v.currentTime; }
  get duration() { return isFinite(this.v.duration) ? this.v.duration : 0; }
  get playing() { return !this.v.paused; }

  _check() {
    const c = this.clip;
    if (c && !this.v.paused && this.v.currentTime >= c.end) {
      if (this._onEnd) { // a walk-through: stop here and let it decide what comes next
        const fn = this._onEnd; this._onEnd = null;
        this.v.pause();
        fn();
      } else if (this.loop) this.v.currentTime = c.start;
      else { this.v.pause(); this.v.currentTime = c.end; }
    }
  }

  /** Play a range once and call onEnd when it is over (walk-throughs). */
  playRange(start, end, onEnd) {
    this.clip = {start, end};
    this._onEnd = onEnd;
    this.v.currentTime = start;
    this.v.play().catch(() => {});
    this.emit();
  }

  /** Play a Ballwechsel (from its start, or from `from`). */
  playClip(r, from = null) {
    if (!r) return;
    this._onEnd = null;
    this.clip = {start: r.start, end: r.end};
    this.v.currentTime = from ?? r.start;
    this.v.play().catch(() => {});
    this.emit();
  }
  /** Keep the clip borders in sync after an edit without restarting. */
  updateClip(r) { if (this.clip && r) { this.clip = {start: r.start, end: r.end}; this.emit(); } }
  free() { this._onEnd = null; if (this.clip) { this.clip = null; this.emit(); } }

  seek(t, {keepClip = false} = {}) {
    if (!keepClip) this.free();
    this.v.currentTime = Math.max(0, Math.min(this.duration || t, t));
  }
  /** Show a frame while dragging a border (no mode change, paused). */
  preview(t) {
    this._previewing = true;
    if (!this.v.paused) this.v.pause();
    if (this.v.fastSeek && Math.abs(this.v.currentTime - t) > 2) this.v.fastSeek(t); else this.v.currentTime = t;
    clearTimeout(this._pt); this._pt = setTimeout(() => { this._previewing = false; }, 300);
  }
  toggle() {
    if (!this.v.paused) { this.v.pause(); return; }
    if (this.clip && this.v.currentTime >= this.clip.end - 0.05) this.v.currentTime = this.clip.start;
    this.v.play().catch(() => {});
  }
  skip(dt) { this.seek(this.v.currentTime + dt, {keepClip: !!this.clip && this.v.currentTime + dt >= this.clip.start && this.v.currentTime + dt <= this.clip.end}); }
  step(frames) { this.v.pause(); this.skip(frames * FRAME); }
  setRate(r) { this.v.playbackRate = r; }
  setLoop(on) { this.loop = on; this.emit(); }
  destroy() { clearInterval(this._iv); this.v.pause(); this.v.removeAttribute('src'); this.v.load(); }
}
