// Timeline: a zoomable detail view (thumbnails, probability curve, Ballwechsel blocks with draggable borders)
// and an overview of the whole video. All editing with the mouse:
//   drag a border           -> move start/end (video shows the frame live, snaps to the curve; Alt = no snapping)
//   drag a border onto a neighbour -> both are merged
//   drag on free space      -> new Ballwechsel (in cut mode or with Shift: new cut range)
//   double-click a block    -> split there; double-click free space -> new Ballwechsel with default length
//   click a block           -> select and play (Ctrl/Shift: add to selection); drag a block -> scroll
//   click/drag the upper strip -> jump/scrub; mouse wheel -> scroll; Ctrl + wheel -> zoom; right click -> menu
import * as ops from './ops.js';
import {fmt, secs} from './util.js';

const L = {ruler: 18, stripTop: 19, stripH: 44, laneTop: 66, laneH: 50, H: 122};
const OV = {H: 36, top: 5, blockH: 18};
const HANDLE = 8;      // px around a border that grabs it
const SNAP_PX = 8;     // snapping distance
const MOVE_PX = 4;     // below this a press counts as a click
const MIN_SPAN = 2;    // closest zoom, seconds

const css = name => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

export class Timeline {
  constructor({detail, overview, tooltip, session, player, actions}) {
    Object.assign(this, {detail, overview, tooltip, session, player, actions});
    this.view = {t0: 0, t1: 30};
    this.duration = 0;
    this.probs = null; this.cross = [];
    this.thumbs = null; this.thumbKey = null; this.images = new Map();
    this.cutMode = false;
    this.drag = null; this.ovDrag = null;
    this.ghost = null; this.mergeHint = null; this.snapT = null;
    this.manualUntil = 0;
    this.needs = true;
    this._colors();
    this._hatch = this._makeHatch();
    this._bind();
    this._ro = new ResizeObserver(() => this._resize());
    this._ro.observe(detail); this._ro.observe(overview);
    this._resize();
    const loop = () => { if (this._dead) return; this._frame(); requestAnimationFrame(loop); };
    requestAnimationFrame(loop);
  }

  destroy() { this._dead = true; this._ro.disconnect(); this.hideTip(); }

  _colors() {
    this.c = {ok: css('--ok'), bad: css('--bad'), pending: css('--pending'), accent: css('--accent'), warn: css('--warn'),
      text: css('--text'), dim: css('--dim'), panel: css('--panel'), line: css('--line'), bg: css('--bg'), curve: css('--curve')};
  }
  _makeHatch() {
    const c = document.createElement('canvas'); c.width = c.height = 8;
    const x = c.getContext('2d');
    x.strokeStyle = 'rgba(240,193,75,.45)'; x.lineWidth = 2;
    x.beginPath(); x.moveTo(0, 8); x.lineTo(8, 0); x.moveTo(-2, 2); x.lineTo(2, -2); x.moveTo(6, 10); x.lineTo(10, 6); x.stroke();
    return c;
  }

  // ---- data ---------------------------------------------------------------------------------------------------
  setDuration(d) { if (d > 0 && d !== this.duration) { this.duration = d; if (this.view.t1 > d || this.view.t1 - this.view.t0 < MIN_SPAN) this.setView(0, Math.min(d, 60)); this.request(); } }
  setProbs(pr) { this.probs = pr; this.cross = pr ? ops.crossings(pr.p, pr.fps, pr.threshold) : []; this.request(); }
  setThumbs(key, meta) { this.thumbKey = key; this.thumbs = meta; this.request(); }
  setCutMode(on) { this.cutMode = on; this.request(); }
  request() { this.needs = true; }

  // ---- view -----------------------------------------------------------------------------------------------------
  get span() { return this.view.t1 - this.view.t0; }
  setView(t0, t1) {
    const D = this.duration || Math.max(t1, 1);
    let span = Math.max(MIN_SPAN, Math.min(D, t1 - t0));
    t0 = Math.max(0, Math.min(D - span, t0));
    this.view = {t0, t1: t0 + span};
    this.request();
  }
  fit(r) {
    if (!r) return;
    const pad = Math.max(3, (r.end - r.start) * 0.35);
    this.setView(r.start - pad, r.end + pad);
  }
  /** Keep a time visible (without changing the zoom). */
  reveal(t, margin = 0.1) {
    const s = this.span;
    if (t < this.view.t0 || t > this.view.t1) this.setView(t - s * margin, t - s * margin + s);
  }
  zoom(factor, atT = null) {
    const t = atT ?? (this.view.t0 + this.view.t1) / 2;
    const f = (t - this.view.t0) / this.span;
    const span = Math.max(MIN_SPAN, Math.min(this.duration || 1e9, this.span * factor));
    this.setView(t - f * span, t - f * span + span);
  }

  W(c = this.detail) { return c.clientWidth; }
  x(t) { return (t - this.view.t0) / this.span * this.W(); }
  tAt(x) { return Math.max(0, Math.min(this.duration || Infinity, this.view.t0 + x / this.W() * this.span)); }
  ovX(t) { return this.duration ? t / this.duration * this.W(this.overview) : 0; }
  ovT(x) { return Math.max(0, Math.min(this.duration, x / this.W(this.overview) * this.duration)); }

  _resize() {
    const dpr = window.devicePixelRatio || 1;
    for (const [c, H] of [[this.detail, L.H], [this.overview, OV.H]]) {
      c.style.height = H + 'px';
      c.width = Math.round(c.clientWidth * dpr); c.height = Math.round(H * dpr);
      c.getContext('2d').setTransform(dpr, 0, 0, dpr, 0, 0);
    }
    this.request();
  }

  // ---- drawing ------------------------------------------------------------------------------------------------
  _frame() {
    const p = this.player;
    if (p.playing && !this.drag && Date.now() > this.manualUntil) {
      const t = p.t, s = this.span;
      if (t > this.view.t1 - s * 0.03 || t < this.view.t0) this.setView(t - s * 0.1, t - s * 0.1 + s);
    }
    // the playhead moves every frame: cheap enough to redraw everything
    if (this.needs || p.playing || this.drag || this._lastT !== p.t) {
      this.needs = false; this._lastT = p.t;
      this._drawDetail(); this._drawOverview();
    }
  }

  _rallyColor(r, alpha) {
    const c = r.status === 'accepted' ? this.c.ok : r.status === 'rejected' ? this.c.bad : this.c.pending;
    if (alpha == null) return c;
    const m = /^#([0-9a-f]{6})$/i.exec(c); // the theme colours are #rrggbb
    if (!m) return c;
    const n = parseInt(m[1], 16);
    return `rgba(${n >> 16},${(n >> 8) & 255},${n & 255},${alpha})`;
  }

  _drawDetail() {
    const ctx = this.detail.getContext('2d'), W = this.W(), H = L.H, c = this.c;
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = c.bg; ctx.fillRect(0, 0, W, H);
    // ruler
    const steps = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1200];
    const step = steps.find(s => s / this.span * W >= 70) || 1200;
    ctx.fillStyle = c.dim; ctx.strokeStyle = c.line; ctx.font = '11px system-ui, Segoe UI, sans-serif'; ctx.textBaseline = 'top';
    ctx.beginPath();
    for (let t = Math.ceil(this.view.t0 / step) * step; t <= this.view.t1; t += step) {
      const x = Math.round(this.x(t)) + 0.5;
      ctx.moveTo(x, 12); ctx.lineTo(x, L.ruler);
      ctx.fillText(step < 1 ? fmt(t) : fmt(t).replace(/\.\d$/, ''), x + 3, 2);
    }
    ctx.stroke();
    // thumbnails
    this._drawStrip(ctx, W);
    // lane background with the probability curve ("how sure is the detection that a rally is on")
    const top = L.laneTop, lh = L.laneH;
    ctx.fillStyle = c.panel; ctx.fillRect(0, top, W, lh);
    if (this.probs) {
      const {p, fps, threshold} = this.probs;
      ctx.beginPath(); ctx.moveTo(0, top + lh);
      for (let x = 0; x <= W; x += 2) {
        const v = p[Math.min(p.length - 1, Math.max(0, Math.floor(this.tAt(x) * fps)))] || 0;
        ctx.lineTo(x, top + lh - v * (lh - 6));
      }
      ctx.lineTo(W, top + lh); ctx.closePath();
      ctx.fillStyle = c.curve; ctx.fill();
      const ty = top + lh - threshold * (lh - 6);
      ctx.setLineDash([3, 4]); ctx.strokeStyle = c.dim; ctx.beginPath(); ctx.moveTo(0, ty); ctx.lineTo(W, ty); ctx.stroke(); ctx.setLineDash([]);
    }
    // cut ranges
    const s = this.session;
    s.cuts.forEach((cu, i) => {
      if (cu.end < this.view.t0 || cu.start > this.view.t1) return;
      const x0 = this.x(cu.start), x1 = this.x(cu.end);
      ctx.fillStyle = 'rgba(20,24,26,.55)'; ctx.fillRect(x0, L.stripTop, x1 - x0, H - L.stripTop);
      ctx.fillStyle = ctx.createPattern(this._hatch, 'repeat'); ctx.fillRect(x0, top, x1 - x0, lh);
      ctx.strokeStyle = c.warn; ctx.lineWidth = i === s.selCut ? 2.5 : 1;
      ctx.strokeRect(x0 + 0.5, top + 0.5, x1 - x0 - 1, lh - 1); ctx.lineWidth = 1;
      if (x1 - x0 > 90) { ctx.fillStyle = c.warn; ctx.fillText('✂ ausgeschnitten', Math.max(x0, 0) + 6, top + 4); }
    });
    // Ballwechsel blocks
    const sel = new Set(s.sel), bt = top + 5, bh = lh - 10;
    s.rallies.forEach((r, i) => {
      if (r.end < this.view.t0 || r.start > this.view.t1) return;
      const x0 = this.x(r.start), x1 = this.x(r.end), w = Math.max(2, x1 - x0);
      const isSel = sel.has(r.id), merge = this.mergeHint === r.id;
      ctx.fillStyle = this._rallyColor(r, r.status === 'rejected' ? 0.22 : r.status === 'pending' ? 0.35 : r.auto ? 0.22 : 0.45);
      ctx.fillRect(x0, bt, w, bh);
      if (merge) { ctx.fillStyle = 'rgba(90,169,255,.35)'; ctx.fillRect(x0, bt, w, bh); }
      ctx.strokeStyle = isSel ? c.accent : this._rallyColor(r);
      ctx.lineWidth = isSel ? 2.5 : 1.5;
      if ((r.status === 'pending' || r.auto) && !isSel) ctx.setLineDash([5, 3]);
      ctx.strokeRect(x0 + 0.5, bt + 0.5, w - 1, bh - 1);
      ctx.setLineDash([]); ctx.lineWidth = 1;
      if (w > 26) {
        ctx.fillStyle = r.star ? c.warn : c.text; ctx.textBaseline = 'middle';
        const label = (r.star ? '★ ' : '') + (r.status === 'rejected' ? `${i + 1} ✗` : r.status === 'accepted' ? (r.auto ? `${i + 1} ✓?` : `${i + 1} ✓`) : `${i + 1}`);
        ctx.fillText(label, Math.max(x0, 0) + 5, bt + bh / 2);
        ctx.textBaseline = 'top';
      }
      if (isSel || this._hoverId === r.id) { // grips at the borders
        ctx.fillStyle = isSel ? c.accent : c.text;
        for (const gx of [x0, x1]) { ctx.fillRect(gx - 2.5, bt + bh * 0.2, 5, bh * 0.6); }
      }
    });
    // new rally / cut being drawn
    if (this.ghost) {
      const x0 = this.x(Math.min(this.ghost.a, this.ghost.b)), x1 = this.x(Math.max(this.ghost.a, this.ghost.b));
      if (this.ghost.cut) { ctx.fillStyle = ctx.createPattern(this._hatch, 'repeat'); ctx.fillRect(x0, top, x1 - x0, lh); ctx.strokeStyle = c.warn; }
      else { ctx.fillStyle = 'rgba(74,210,149,.30)'; ctx.fillRect(x0, bt, x1 - x0, bh); ctx.strokeStyle = c.ok; }
      ctx.setLineDash([4, 3]); ctx.strokeRect(x0 + 0.5, bt + 0.5, x1 - x0 - 1, bh - 1); ctx.setLineDash([]);
      ctx.fillStyle = c.text; ctx.fillText(secs(Math.abs(this.ghost.b - this.ghost.a)), x0 + 4, top - 14);
    }
    if (this.snapT != null) {
      const x = Math.round(this.x(this.snapT)) + 0.5;
      ctx.strokeStyle = c.accent; ctx.setLineDash([2, 2]); ctx.beginPath(); ctx.moveTo(x, L.stripTop); ctx.lineTo(x, H); ctx.stroke(); ctx.setLineDash([]);
    }
    // playhead
    const px = Math.round(this.x(this.player.t)) + 0.5;
    if (px >= 0 && px <= W) {
      ctx.strokeStyle = c.warn; ctx.lineWidth = 2; ctx.beginPath(); ctx.moveTo(px, 0); ctx.lineTo(px, H); ctx.stroke(); ctx.lineWidth = 1;
      ctx.fillStyle = c.warn; ctx.beginPath(); ctx.moveTo(px - 6, 0); ctx.lineTo(px + 6, 0); ctx.lineTo(px, 8); ctx.closePath(); ctx.fill();
    }
  }

  _sheet(n) {
    if (!this.images.has(n)) {
      const img = new Image();
      img.onload = () => this.request();
      img.src = `/thumbs/${encodeURIComponent(this.thumbKey)}/sheet_${String(n).padStart(3, '0')}.jpg`;
      this.images.set(n, img);
    }
    const img = this.images.get(n);
    return img.complete && img.naturalWidth ? img : null;
  }
  /** Draw thumbnail i at (x, y, w, h). Returns false if it is not loaded yet. */
  drawThumb(ctx, i, x, y, w, h) {
    const m = this.thumbs;
    if (!m) return false;
    i = Math.max(0, Math.min(m.count - 1, i));
    const per = m.cols * m.rows, img = this._sheet(Math.floor(i / per) + 1);
    if (!img) return false;
    const k = i % per;
    ctx.drawImage(img, (k % m.cols) * m.w, Math.floor(k / m.cols) * m.h, m.w, m.h, x, y, w, h);
    return true;
  }
  thumbIndex(t) { return this.thumbs ? Math.round(t / this.thumbs.interval) : 0; }

  _drawStrip(ctx, W) {
    const y = L.stripTop, hgt = L.stripH, m = this.thumbs;
    ctx.fillStyle = '#0b0e0f'; ctx.fillRect(0, y, W, hgt);
    if (!m) {
      ctx.fillStyle = this.c.dim; ctx.fillText('Vorschaubilder werden erstellt …', 8, y + hgt / 2 - 6);
      return;
    }
    const tw = Math.max(20, m.w * hgt / m.h);
    for (let x = 0; x < W; x += tw) this.drawThumb(ctx, this.thumbIndex(this.tAt(x + tw / 2)), x, y, tw - 1, hgt);
  }

  _drawOverview() {
    const ctx = this.overview.getContext('2d'), W = this.W(this.overview), c = this.c, D = this.duration;
    ctx.clearRect(0, 0, W, OV.H);
    ctx.fillStyle = c.panel; ctx.fillRect(0, 0, W, OV.H);
    if (!D) return;
    if (this.probs) { // tiny curve along the bottom
      const {p, fps} = this.probs;
      ctx.beginPath(); ctx.moveTo(0, OV.H);
      for (let x = 0; x <= W; x += 1) ctx.lineTo(x, OV.H - (p[Math.min(p.length - 1, Math.floor(this.ovT(x) * fps))] || 0) * 10);
      ctx.lineTo(W, OV.H); ctx.closePath(); ctx.fillStyle = c.curve; ctx.fill();
    }
    for (const cu of this.session.cuts) {
      ctx.fillStyle = ctx.createPattern(this._hatch, 'repeat');
      ctx.fillRect(this.ovX(cu.start), 0, this.ovX(cu.end) - this.ovX(cu.start), OV.H);
    }
    const sel = new Set(this.session.sel);
    for (const r of this.session.rallies) {
      const x0 = this.ovX(r.start), w = Math.max(2, this.ovX(r.end) - x0);
      ctx.fillStyle = this._rallyColor(r, r.status === 'rejected' ? 0.5 : r.status === 'pending' ? 0.75 : 1);
      ctx.fillRect(x0, OV.top, w, OV.blockH);
      if (sel.has(r.id)) { ctx.strokeStyle = c.accent; ctx.lineWidth = 2; ctx.strokeRect(x0 - 1, OV.top - 2, w + 2, OV.blockH + 4); ctx.lineWidth = 1; }
    }
    // the part shown in the detail view
    const vx0 = this.ovX(this.view.t0), vx1 = this.ovX(this.view.t1);
    ctx.fillStyle = 'rgba(90,169,255,.12)'; ctx.fillRect(vx0, 0, vx1 - vx0, OV.H);
    ctx.strokeStyle = c.accent; ctx.strokeRect(vx0 + 0.5, 0.5, Math.max(3, vx1 - vx0) - 1, OV.H - 1);
    if (this.ovDrag?.mode === 'range' && this.ovDrag.moved) {
      const a = this.ovX(this.ovDrag.a), b = this.ovX(this.ovDrag.b);
      ctx.fillStyle = 'rgba(90,169,255,.25)'; ctx.fillRect(Math.min(a, b), 0, Math.abs(b - a), OV.H);
    }
    const px = Math.round(this.ovX(this.player.t)) + 0.5;
    ctx.strokeStyle = c.warn; ctx.lineWidth = 2; ctx.beginPath(); ctx.moveTo(px, 0); ctx.lineTo(px, OV.H); ctx.stroke(); ctx.lineWidth = 1;
  }

  // ---- hit testing --------------------------------------------------------------------------------------------
  hit(x, y) {
    const t = this.tAt(x);
    if (y < L.laneTop - 2) return {kind: 'strip', t};
    const s = this.session, sel = new Set(s.sel);
    const order = [...s.rallies.filter(r => sel.has(r.id)), ...s.rallies.filter(r => !sel.has(r.id))];
    for (const r of order) { // borders first: they are what you want to grab
      const x0 = this.x(r.start), x1 = this.x(r.end), mid = (x0 + x1) / 2;
      if (Math.abs(x - x0) <= HANDLE && x <= mid) return {kind: 'edge', id: r.id, edge: 'start', t};
      if (Math.abs(x - x1) <= HANDLE && x >= mid) return {kind: 'edge', id: r.id, edge: 'end', t};
    }
    for (let i = 0; i < s.cuts.length; i++) {
      const cu = s.cuts[i], x0 = this.x(cu.start), x1 = this.x(cu.end), mid = (x0 + x1) / 2;
      if (Math.abs(x - x0) <= HANDLE && x <= mid) return {kind: 'cutedge', index: i, edge: 'start', t};
      if (Math.abs(x - x1) <= HANDLE && x >= mid) return {kind: 'cutedge', index: i, edge: 'end', t};
    }
    const r = s.rallies.find(r => t >= r.start && t < r.end);
    if (r) return {kind: 'block', id: r.id, t};
    const ci = s.cuts.findIndex(cu => t >= cu.start && t < cu.end);
    if (ci >= 0) return {kind: 'cut', index: ci, t};
    return {kind: 'empty', t};
  }

  _snapCandidates(excludeId) {
    const own = this.session.rallies.find(r => r.id === excludeId);
    const edges = this.session.rallies.filter(r => r.id !== excludeId).flatMap(r => [r.start, r.end]);
    return [...this.cross, ...edges, ...this.session.cuts.flatMap(c => [c.start, c.end])].filter(t => !own || (t !== own.start && t !== own.end));
  }
  _snap(t, e, excludeId) {
    if (e.altKey) { this.snapT = null; return t; }
    const s = ops.snap(t, this._snapCandidates(excludeId), SNAP_PX / this.W() * this.span);
    this.snapT = s !== t ? s : null;
    return s;
  }

  // ---- mouse --------------------------------------------------------------------------------------------------
  _bind() {
    const d = this.detail, o = this.overview;
    const pos = (e, c) => { const b = c.getBoundingClientRect(); return {x: e.clientX - b.left, y: e.clientY - b.top}; };

    d.addEventListener('pointerdown', e => {
      if (e.button !== 0) return;
      const {x, y} = pos(e, d), hit = this.hit(x, y);
      d.setPointerCapture(e.pointerId);
      this.actions.closeMenu?.();
      this.drag = {hit, x0: x, moved: false, add: e.ctrlKey || e.metaKey || e.shiftKey, view0: {...this.view}};
      if (hit.kind === 'edge' || hit.kind === 'cutedge') this.drag.before = this.session.begin();
      if (hit.kind === 'strip') { this.player.seek(hit.t); this.manualUntil = Date.now() + 1500; }
      this.hideTip();
    });
    d.addEventListener('pointermove', e => {
      const {x, y} = pos(e, d);
      if (!this.drag) return this._hover(x, y, e);
      const g = this.drag, t = this.tAt(x);
      if (Math.abs(x - g.x0) > MOVE_PX) g.moved = true;
      if (!g.moved) return;
      const h = g.hit;
      if (h.kind === 'edge') {
        const before = g.before.rallies;
        const res = ops.dragEdge(before, h.id, h.edge, this._snap(t, e, h.id), this.duration);
        g.t = res.t; this.mergeHint = res.mergeId;
        this.session.live(dd => { dd.rallies = before.map(r => r.id === h.id ? {...r, [h.edge]: res.t} : r); });
        this.player.preview(res.t);
      } else if (h.kind === 'cutedge') {
        const tt = this._snap(t, e, null);
        g.t = tt;
        this.session.live(dd => { dd.cuts = g.before.cuts.map((c, i) => i === h.index ? {...c, [h.edge]: tt} : c); });
        this.player.preview(tt);
      } else if (h.kind === 'strip') {
        this.player.seek(t); this.manualUntil = Date.now() + 1500;
      } else if (h.kind === 'empty') {
        this.ghost = {a: h.t, b: this._snap(t, e, null), cut: this.cutMode || e.shiftKey};
      } else if (h.kind === 'block' || h.kind === 'cut') { // grab and scroll
        const dt = (x - g.x0) / this.W() * (g.view0.t1 - g.view0.t0);
        this.setView(g.view0.t0 - dt, g.view0.t1 - dt);
        this.manualUntil = Date.now() + 3000;
        d.style.cursor = 'grabbing';
      }
      this.request();
    });
    const up = e => {
      const g = this.drag;
      if (!g) return;
      this.drag = null; this.mergeHint = null; this.snapT = null; d.style.cursor = '';
      const h = g.hit, s = this.session;
      if (h.kind === 'edge') {
        if (!g.moved) { s.cancel(g.before); this.actions.clickRally(h.id, g.add); }
        else {
          const before = g.before.rallies, merged = ops.dragEdge(before, h.id, h.edge, g.t, this.duration).mergeId;
          s.end(merged ? 'Ballwechsel zusammengefügt' : (h.edge === 'start' ? 'Start verschoben' : 'Ende verschoben'), g.before,
            dd => { dd.rallies = ops.setEdge(before, h.id, h.edge, g.t, this.duration); });
          this.actions.edgeMoved(g.t, h.edge);
        }
      } else if (h.kind === 'cutedge') {
        if (!g.moved) { s.cancel(g.before); s.selectCut(h.index); }
        else s.end('Ausschnitt geändert', g.before, dd => { dd.cuts = ops.setCutEdge(g.before.cuts, h.index, h.edge, g.t, this.duration); });
      } else if (h.kind === 'empty') {
        const gh = this.ghost; this.ghost = null;
        if (gh && g.moved) this.actions.drawn(gh.a, gh.b, gh.cut);
        else { this.player.seek(h.t); s.select([]); }
      } else if (h.kind === 'block' && !g.moved) this.actions.clickRally(h.id, g.add);
      else if (h.kind === 'cut' && !g.moved) { s.selectCut(h.index); this.player.seek(h.t); }
      this.request();
    };
    d.addEventListener('pointerup', up);
    d.addEventListener('pointercancel', e => { if (this.drag?.before) this.session.cancel(this.drag.before); this.drag = null; this.ghost = null; this.mergeHint = null; this.request(); });
    d.addEventListener('pointerleave', () => { this._hoverId = null; this.hideTip(); this.request(); });
    d.addEventListener('dblclick', e => {
      const {x, y} = pos(e, d), hit = this.hit(x, y);
      if (hit.kind === 'block') this.actions.split(hit.t, hit.id);
      else if (hit.kind === 'empty') this.actions.quickAdd(hit.t);
    });
    d.addEventListener('contextmenu', e => {
      e.preventDefault();
      const {x, y} = pos(e, d);
      this.actions.menu(e.clientX, e.clientY, this.hit(x, y));
    });
    const wheel = (e, c) => {
      e.preventDefault();
      const {x} = pos(e, c);
      if (e.ctrlKey || e.metaKey) this.zoom(Math.exp(e.deltaY * 0.0025), c === this.detail ? this.tAt(x) : this.ovT(x));
      else {
        const dx = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
        const dt = dx / this.W() * this.span;
        this.setView(this.view.t0 + dt, this.view.t1 + dt);
      }
      this.manualUntil = Date.now() + 3000;
    };
    d.addEventListener('wheel', e => wheel(e, d), {passive: false});
    o.addEventListener('wheel', e => wheel(e, o), {passive: false});

    // overview: drag the blue window to scroll, drag elsewhere to zoom to that range, click to jump there
    o.addEventListener('pointerdown', e => {
      if (e.button !== 0 || !this.duration) return;
      o.setPointerCapture(e.pointerId);
      const {x} = pos(e, o), t = this.ovT(x);
      const inside = x >= this.ovX(this.view.t0) - 3 && x <= this.ovX(this.view.t1) + 3;
      this.ovDrag = inside ? {mode: 'window', off: t - this.view.t0, x0: x} : {mode: 'range', a: t, b: t, x0: x};
    });
    o.addEventListener('pointermove', e => {
      const {x} = pos(e, o), t = this.ovT(x), g = this.ovDrag;
      if (!g) return this._ovHover(x, e);
      if (Math.abs(x - g.x0) > MOVE_PX) g.moved = true;
      if (g.mode === 'window' && g.moved) { const s = this.span; this.setView(t - g.off, t - g.off + s); this.manualUntil = Date.now() + 3000; }
      if (g.mode === 'range') g.b = t;
      this.request();
    });
    o.addEventListener('pointerup', e => {
      const g = this.ovDrag; this.ovDrag = null;
      if (!g) return;
      const {x} = pos(e, o), t = this.ovT(x);
      if (g.mode === 'range' && g.moved && Math.abs(g.b - g.a) >= MIN_SPAN) { this.setView(Math.min(g.a, g.b), Math.max(g.a, g.b)); this.manualUntil = Date.now() + 3000; }
      else if (!g.moved) { const s = this.span; this.setView(t - s / 2, t + s / 2); this.player.seek(t); this.manualUntil = Date.now() + 1500; }
      this.request();
    });
    o.addEventListener('pointerleave', () => this.hideTip());
  }

  _hover(x, y, e) {
    const hit = this.hit(x, y);
    const cur = {edge: 'ew-resize', cutedge: 'ew-resize', block: 'pointer', cut: 'pointer', strip: 'pointer', empty: 'crosshair'}[hit.kind];
    this.detail.style.cursor = cur;
    const id = hit.kind === 'block' || hit.kind === 'edge' ? hit.id : null;
    if (id !== this._hoverId) { this._hoverId = id; this.request(); }
    const s = this.session;
    let info = fmt(hit.t);
    if (id) {
      const i = s.indexOf(id), r = s.rallies[i];
      info += ` · Ballwechsel ${i + 1} (${secs(r.end - r.start)})`;
      if (hit.kind === 'edge') info += ` · ${hit.edge === 'start' ? 'Start' : 'Ende'} ziehen`;
    } else if (hit.kind === 'empty') info += this.cutMode ? ' · ziehen: Bereich ausschneiden' : ' · ziehen: neuer Ballwechsel';
    else if (hit.kind === 'cut' || hit.kind === 'cutedge') info += ' · ausgeschnitten';
    this.showTip(e.clientX, this.detail.getBoundingClientRect().top, hit.t, info);
  }
  _ovHover(x, e) { this.showTip(e.clientX, this.overview.getBoundingClientRect().top, this.ovT(x), fmt(this.ovT(x))); }

  showTip(clientX, top, t, text) {
    const tip = this.tooltip;
    if (!tip) return;
    let cv = tip.querySelector('canvas');
    if (this.thumbs) {
      const w = 176, hh = Math.round(176 * this.thumbs.h / this.thumbs.w);
      if (!cv) { cv = document.createElement('canvas'); tip.prepend(cv); }
      if (cv.width !== w || cv.height !== hh) { cv.width = w; cv.height = hh; }
      if (!this.drawThumb(cv.getContext('2d'), this.thumbIndex(t), 0, 0, w, hh)) cv.getContext('2d').clearRect(0, 0, w, hh);
    } else if (cv) cv.remove();
    tip.querySelector('span').textContent = text;
    tip.hidden = false;
    const r = tip.getBoundingClientRect();
    tip.style.left = Math.max(4, Math.min(window.innerWidth - r.width - 4, clientX - r.width / 2)) + 'px';
    tip.style.top = Math.max(4, top - r.height - 8) + 'px';
  }
  hideTip() { if (this.tooltip) this.tooltip.hidden = true; }
}
