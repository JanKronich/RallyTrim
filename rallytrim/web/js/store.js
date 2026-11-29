// The review of one video while you work on it: data, selection, undo/redo and saving.
// Every change goes through change() (or a gesture for drags), so it can be undone and is saved right away.
import {api, enc, JSONPOST, sleep} from './util.js';
import * as ops from './ops.js';

const UNDO_LIMIT = 200;

export class Session extends EventTarget {
  constructor(key) {
    super();
    this.key = key;
    this.data = null;       // {rallies, cuts, fully_reviewed, ...}
    this.rev = 0;           // revision on the server this state is based on
    this.sel = [];          // selected rally ids; sel[0] is the main one
    this.selCut = -1;       // selected cut range (index) or -1
    this.undoStack = []; this.redoStack = [];
    this.dirty = false; this.saving = false; this.saveErr = null; this._saveT = null;
    this.closed = false;
    this.sureMargin = 0.22;  // proposals with a larger margin count as sure (set by the server)
  }

  emit(type, detail = {}) { this.dispatchEvent(new CustomEvent(type, {detail})); }

  /** Load the review; starts the detection if needed. onWait(state) shows progress. */
  async load(minLen, onWait) {
    for (;;) {
      const d = await api(`/api/review/${enc(this.key)}?min_len=${minLen}`);
      if (this.closed) return null;
      if (d.state === 'ready') { this._take(d); return this.data; }
      if (d.state === 'error' || d._status >= 400) throw new Error(d.msg || 'Das Video konnte nicht geladen werden.');
      onWait?.(d);
      await sleep(1000);
    }
  }

  _take(d) {
    this.data = {rallies: d.rallies || [], cuts: d.cuts || [], fully_reviewed: !!d.fully_reviewed, params: d.params || {}};
    this.rev = d.rev || 0;
    if (d.sure_margin != null) this.sureMargin = d.sure_margin;
    if (d.can_learn != null) this.canLearn = d.can_learn;
    this.renewed = d.renewed || null;
    this.sel = this.sel.filter(id => this.data.rallies.some(r => r.id === id));
  }

  // ---- reading --------------------------------------------------------------------------------------------
  get rallies() { return this.data ? this.data.rallies : []; }
  get cuts() { return this.data ? this.data.cuts : []; }
  get current() { return this.rallies.find(r => r.id === this.sel[0]) || null; }
  indexOf(id) { return this.rallies.findIndex(r => r.id === id); }

  select(ids, {add = false} = {}) {
    ids = [].concat(ids).filter(Boolean);
    if (add) {
      const s = new Set(this.sel);
      ids.forEach(id => s.has(id) ? s.delete(id) : s.add(id));
      this.sel = [...s];
    } else this.sel = ids;
    this.selCut = -1;
    this.emit('select');
  }
  selectCut(i) { this.selCut = i; this.sel = []; this.emit('select'); }

  // ---- changing (undoable) --------------------------------------------------------------------------------
  snapshot() { return structuredClone({rallies: this.data.rallies, cuts: this.data.cuts, fully_reviewed: this.data.fully_reviewed}); }

  /** fn(data) changes data in place (e.g. data.rallies = ops.split(...).rallies). Returning false cancels. */
  change(label, fn) {
    if (!this.data) return false;
    const before = this.snapshot();
    if (fn(this.data) === false) return false;
    this._pushUndo(label, before);
    this._changed(label);
    return true;
  }

  /** Drags: begin() once, live() while moving (shown, not saved), end() on release (one undo step). */
  begin() { return this.snapshot(); }
  live(fn) { fn(this.data); this.emit('change', {live: true}); }
  end(label, before, fn) {
    Object.assign(this.data, structuredClone(before)); // apply the final change to the state before the drag
    if (fn(this.data) === false) { this.emit('change', {}); return false; }
    this._pushUndo(label, before);
    this._changed(label);
    return true;
  }
  cancel(before) { Object.assign(this.data, structuredClone(before)); this.emit('change', {}); }

  _pushUndo(label, before) {
    this.undoStack.push({label, state: before});
    if (this.undoStack.length > UNDO_LIMIT) this.undoStack.shift();
    this.redoStack = [];
  }
  _changed(label) {
    this.data.rallies.sort((a, b) => a.start - b.start || a.end - b.end);
    this.sel = this.sel.filter(id => this.data.rallies.some(r => r.id === id));
    if (this.selCut >= this.data.cuts.length) this.selCut = -1;
    this.save();
    this.emit('change', {label});
  }

  undo() { return this._swap(this.undoStack, this.redoStack); }
  redo() { return this._swap(this.redoStack, this.undoStack); }
  _swap(from, to) {
    const step = from.pop();
    if (!step || !this.data) return null;
    to.push({label: step.label, state: this.snapshot()});
    Object.assign(this.data, structuredClone(step.state));
    this._changed(step.label);
    return step.label;
  }

  // ---- saving ---------------------------------------------------------------------------------------------
  // The server refuses a save based on an older revision (second tab); then the review is loaded again.
  get saveState() { return this.saveErr ? 'error' : (this.dirty || this.saving) ? 'saving' : 'saved'; }

  save() {
    if (!this.data) return;
    this.dirty = true; this.emit('savestate');
    clearTimeout(this._saveT); this._saveT = setTimeout(() => this.flush(), 250);
  }
  body() { return {rev: this.rev, fully_reviewed: this.data.fully_reviewed, rallies: this.data.rallies, cuts: this.data.cuts}; }

  async flush() {
    clearTimeout(this._saveT);
    if (!this.data || !this.dirty || this.saving) return;
    this.saving = true; this.dirty = false; this.emit('savestate');
    try {
      const r = await fetch(`/api/review/${enc(this.key)}`, JSONPOST(this.body()));
      const j = await r.json().catch(() => ({}));
      if (r.status === 409 && j.conflict) {
        this.saving = false; this.saveErr = null;
        const d = await api(`/api/review/${enc(this.key)}`);
        if (d.state === 'ready') { this._take(d); this.undoStack = []; this.redoStack = []; }
        this.emit('change', {reloaded: true}); this.emit('savestate');
        this.emit('conflict');
        return;
      }
      if (!r.ok || !j.ok) throw new Error(j.msg || `Server antwortet ${r.status}`);
      this.rev = j.rev; this.saveErr = null;
    } catch (e) {
      const m = String(e.message || e);
      this.saveErr = /fetch|network/i.test(m) ? 'keine Verbindung zum Programm' : m;
      this.dirty = true; this.saving = false; this.emit('savestate');
      this._saveT = setTimeout(() => this.flush(), 3000); // keep trying; nothing is lost while the page is open
      return;
    }
    this.saving = false; this.emit('savestate');
    if (this.dirty) this._saveT = setTimeout(() => this.flush(), 100);
    this.emit('saved');
  }

  async flushAll() {
    for (let i = 0; i < 100 && (this.dirty || this.saving); i++) {
      if (!this.saving) await this.flush(); else await sleep(50);
      if (this.saveErr) return false;
    }
    return true;
  }

  /** Send what is still open while the page closes. */
  flushOnClose() {
    if (this.data && this.dirty) fetch(`/api/review/${enc(this.key)}`, {...JSONPOST(this.body()), keepalive: true});
  }

  /** New proposals with the current model and minimum length; decisions stay. One undo step. */
  async redetect(minLen, opts = {}) {
    if (!(await this.flushAll())) throw new Error('Erst muss das Speichern wieder klappen.');
    const before = this.snapshot();
    const body = {...opts};
    if (minLen != null) body.min_len = minLen;
    const r = await api(`/api/redetect/${enc(this.key)}`, JSONPOST(body));
    if (r.state === 'ready') {
      this._take(r);
      this._pushUndo('Neu erkennen', before);
      this.emit('change', {label: 'Neu erkennen'});
      return 'ready';
    }
    if (r._status >= 400) throw new Error(r.msg || 'Neu erkennen ging nicht.');
    return 'running'; // video not analysed yet: the caller waits for the background detection and reloads
  }

  /** Learning while you review: the detection learns from your (saved) decisions in this video and renews the open
   *  proposals after `after`. Runs while you go on working: the result is merged into the state as it is then,
   *  so nothing you do meanwhile is lost. Returns {before, after} counts of open proposals behind `after`. */
  async learn(after) {
    if (!(await this.flushAll())) return null;
    const r = await api(`/api/proposals/${enc(this.key)}?adapt=1`);
    if (!r.ok || this.closed || !this.data) return null;
    const open = () => this.rallies.filter(x => x.status === 'pending' && x.start >= after).length;
    const n0 = open();
    this.change('Mitgelernt', d => { d.rallies = ops.mergeProposals(d.rallies, r.rallies, after); });
    return {before: n0, after: open(), learned: r.learned};
  }

  close() { this.closed = true; clearTimeout(this._saveT); }
}
