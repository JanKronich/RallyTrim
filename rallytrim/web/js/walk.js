// Walk-throughs: let the video run and only step in when something is wrong.
//  'rallies' (Durchschauen): plays the proposals one after another. K = right, X = wrong, both jump on at once.
//            A proposal that plays to its end without objection counts as right (if that option is on).
//  'gaps'    (Lücken durchsuchen): plays everything that is neither a Ballwechsel nor cut, fast. N marks a missed
//            Ballwechsel where you are; the walk then pauses so you can fix its borders, Space goes on.
import * as ops from './ops.js';

export const MAX_UNATTENDED = 8; // confirmations in a row without any input, then it stops and asks

export class Walk extends EventTarget {
  constructor({session, player, timeline, mode, which = 'pending', autoConfirm = true, rate = 1.5, quickLen = 5}) {
    super();
    Object.assign(this, {s: session, player, tl: timeline, mode, which, autoConfirm, rate, quickLen});
    this.active = false; this.paused = false; this.note = '';
    this.i = 0; this.queue = [];
    this.done = 0; // gaps: seconds already looked through
    this.unattended = 0; // proposals confirmed in a row just by playing through
  }

  emit() { this.dispatchEvent(new Event('change')); }

  start() {
    this.oldRate = this.player.v.playbackRate;
    this.oldLoop = this.player.loop;
    this.player.setLoop(false);
    this.active = true; this.paused = false;
    if (this.mode === 'rallies') {
      this.queue = this.s.rallies.filter(r => this.which === 'all' || r.status === 'pending' || (this.which === 'auto' && r.auto)).map(r => r.id);
      const cur = this.s.current ? this.queue.indexOf(this.s.current.id) : -1;
      this.i = Math.max(0, cur);
      if (!this.queue.length) return this.stop('Keine Vorschläge zum Durchschauen.');
    } else {
      // from the playback position on (put it at the start to look through the whole video)
      this.cursor = this.player.t < 1 ? 0 : this.player.t;
      this.from = this.cursor;
      this.total = ops.gaps(this.s.rallies, this.s.cuts, this.player.duration)
        .reduce((a, g) => a + Math.max(0, g.end - Math.max(g.start, this.cursor)), 0);
      if (!this.total) return this.stop('Keine Lücken: das ganze Video ist schon eingeteilt.');
    }
    this._play();
  }

  stop(note = '') {
    if (!this.active) return;
    this.active = false;
    this.player.free();
    this.player.v.pause();
    this.player.setRate(this.oldRate);
    this.player.setLoop(this.oldLoop);
    this.note = note;
    this.emit();
  }

  // ---- rallies ----------------------------------------------------------------------------------------------
  get current() { return this.mode === 'rallies' ? this.s.rallies.find(r => r.id === this.queue[this.i]) : null; }
  get position() { return this.mode === 'rallies' ? `${Math.min(this.i + 1, this.queue.length)} / ${this.queue.length}` : ''; }

  _play() {
    if (!this.active) return;
    this.paused = false;
    if (this.mode === 'gaps') return this._playGap();
    while (this.i < this.queue.length && !this.current) this.i++; // deleted meanwhile
    const r = this.current;
    if (!r) return this.stop('Durchgeschaut – fertig.');
    this.s.select(r.id);
    if (r.start < this.tl.view.t0 || r.end > this.tl.view.t1) this.tl.fit(r);
    this.player.setRate(this.rate);
    this.player.playRange(r.start, r.end, () => this._ended());
    this.emit();
  }
  _ended() {
    const r = this.current;
    if (r && this.autoConfirm && r.status === 'pending') {
      this.s.change('Durchgeschaut', d => { d.rallies = ops.setStatus(d.rallies, [r.id], 'accepted'); });
      this.unattended++;
    }
    this.i++;
    if (this.unattended >= MAX_UNATTENDED) { // nobody reacted for a while: do not go on confirming blindly
      this.unattended = 0;
      this.paused = true; this.asking = true;
      this.emit();
      return;
    }
    this._play();
  }
  decide(status) {
    this.unattended = 0; this.asking = false;
    const r = this.current;
    if (!r) return;
    this.s.change(status === 'accepted' ? 'Bestätigt' : 'Verworfen', d => { d.rallies = ops.setStatus(d.rallies, [r.id], status); });
    this.i++;
    this._play();
  }
  next() { if (this.mode === 'gaps') return this._skipGap(); this.i = Math.min(this.queue.length, this.i + 1); this._play(); }
  prev() { if (this.mode === 'gaps') return; this.i = Math.max(0, this.i - 1); this._play(); }

  /** The open proposals behind the current one were renewed (learning): take the new ones into the queue. */
  requeue() {
    if (this.mode !== 'rallies' || !this.active) return;
    const exists = id => this.s.rallies.some(r => r.id === id);
    const seen = this.queue.slice(0, this.i).filter(exists);
    const cur = this.current;
    const from = cur ? cur.start : this.player.t;
    const rest = this.s.rallies.filter(r => r.start > from && (this.which === 'all' || r.status === 'pending' || (this.which === 'auto' && r.auto))).map(r => r.id);
    this.queue = [...seen, ...(cur ? [cur.id] : []), ...rest.filter(id => !seen.includes(id))];
    this.i = seen.length;
    this.emit();
  }

  // ---- gaps -------------------------------------------------------------------------------------------------
  _gapAt(t) { return ops.gaps(this.s.rallies, this.s.cuts, this.player.duration).find(g => g.end > t + 0.25); }
  get progress() { return this.total ? Math.min(1, this.done / this.total) : 0; }

  _playGap() {
    const g = this._gapAt(this.cursor);
    if (!g) return this.stop('Alle Lücken durchgesehen.');
    const from = Math.max(g.start, this.cursor);
    this.gap = {start: from, end: g.end};
    if (from < this.tl.view.t0 || from > this.tl.view.t1) this.tl.setView(from - 2, from - 2 + Math.max(30, this.tl.span));
    this.s.select([]);
    this.player.setRate(this.rate);
    this.player.playRange(from, g.end, () => { this.done += g.end - from; this.cursor = g.end; this._playGap(); });
    this.emit();
  }
  _skipGap() {
    if (!this.gap) return;
    this.done += this.gap.end - Math.max(this.gap.start, this.player.t);
    this.cursor = this.gap.end;
    this._playGap();
  }
  /** A missed Ballwechsel is on screen right now: create it (starting a bit earlier) and stop to fine-tune. */
  mark() {
    const t = this.player.t;
    const start = Math.max(this.gap ? this.gap.start : 0, t - 2);
    const res = ops.quickAdd(this.s.rallies, this.s.cuts, start, this.quickLen, this.player.duration);
    if (res.error) return res.error;
    this.s.change('Verpassten Ballwechsel angelegt', d => { d.rallies = res.rallies; });
    const r = this.s.rallies.find(x => x.id === res.id);
    this.done += Math.max(0, t - (this.gap?.start ?? t));
    this.cursor = r.end;
    this.paused = true;
    this.s.select(r.id);
    this.player.setRate(1);
    this.player.setLoop(true);
    this.player.playClip(r); // loop it: drag its borders until they fit, then Space goes on
    this.emit();
    return null;
  }

  // ---- both -------------------------------------------------------------------------------------------------
  togglePause() {
    if (!this.active) return;
    this.unattended = 0; this.asking = false;
    if (this.paused) { // go on
      this.player.setLoop(false);
      if (this.mode === 'gaps') { const sel = this.s.current; if (sel) this.cursor = Math.max(this.cursor, sel.end); this._play(); }
      else if (this.player.clip && this.player.t < this.player.clip.end - 0.1) { this.paused = false; this.player.playRange(this.player.t, this.player.clip.end, () => this._ended()); this.emit(); }
      else this._play();
    } else {
      this.paused = true;
      this.player.v.pause();
      this.emit();
    }
  }
  /** Something else was done with the mouse: hold on, so nothing runs away. */
  interrupt() { if (this.active && !this.paused) { this.paused = true; this.player.v.pause(); this.player.free(); this.emit(); } }
  setRate(r) { this.rate = r; if (this.active && !this.paused) this.player.setRate(r); this.emit(); }
}
