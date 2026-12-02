// Fine trim (optional): after checking a video, go through the borders only - the first and the last seconds of every
// Ballwechsel - and move them with single key presses. Nothing here is needed for exporting.
import {Player} from '../player.js';
import {Session} from '../store.js';
import * as ops from '../ops.js';
import {api, enc, fmt, h, pref, toast} from '../util.js';

const STEP = 0.3, FINE = 0.1;   // seconds per key press (with Shift: fine)
const SHOWN = 2.0;              // seconds played at the start / end of a Ballwechsel
const CONTEXT = 2.0;            // seconds outside the Ballwechsel shown with "Mit Umfeld"

export async function mount(root, {key}, app) {
  const s = new Session(key);
  let dead = false, ids = [], i = 0, side = 'start', context = false, before = null;
  const back = () => app.go(`#/review/${enc(key)}`);

  const video = h('video', {preload: 'auto', playsinline: true});
  const title = h('div', {class: 'badge-n'});
  const info = h('div', {class: 'trim-info'}, 'Wird geladen …');
  const bar = h('div', {class: 'trim-bar'});
  const btn = (label, tip, onclick, cls = '') => h('button', {title: tip, onclick, class: cls}, label);
  const ctxBtn = btn('👁 Mit Umfeld', 'Auch zeigen, was davor bzw. danach abgeschnitten wird (V)', () => { context = !context; play(); });
  const page = h('div', {class: 'present'},
    h('div', {class: 'screen'}, video, title),
    h('div', {class: 'trim-panel'}, info, bar),
    h('div', {class: 'controls'},
      btn('⏪ Zurück', 'Zum vorigen Rand (↑)', () => go(-1)),
      btn('◀ Früher', `Rand ${String(STEP).replace('.', ',')} s früher (←, mit Umschalt feiner)`, () => nudge(-STEP)),
      btn('Später ▶', `Rand ${String(STEP).replace('.', ',')} s später (→, mit Umschalt feiner)`, () => nudge(STEP)),
      btn('⌖ Rand = jetzt', 'Rand auf die gerade gezeigte Stelle setzen (I)', () => here()),
      ctxBtn,
      btn('↶', 'Rückgängig (Strg+Z)', () => undo()),
      btn('✓ Passt, weiter', 'Nächster Rand (Enter)', () => go(1), 'primary'),
      btn('✕ Beenden', 'Zurück zum Prüfen (Esc). Alle Änderungen sind schon gespeichert.', back)));
  root.append(page);

  const player = new Player(video);
  player.setLoop(true);
  video.src = `/video/${enc(key)}`;
  video.addEventListener('click', () => player.toggle());

  const current = () => s.rallies.find(r => r.id === ids[i]);

  function play() {
    const r = current();
    if (!r) return;
    const clip = side === 'start'
      ? {start: Math.max(0, r.start - (context ? CONTEXT : 0)), end: Math.min(r.end, r.start + SHOWN)}
      : {start: Math.max(r.start, r.end - SHOWN), end: r.end + (context ? CONTEXT : 0)};
    player.playClip(clip);
    render();
  }

  function render() {
    const r = current();
    if (!r) return;
    const t = side === 'start' ? r.start : r.end;
    const moved = before && before.id === r.id ? t - before[side] : 0;
    title.textContent = `${i + 1} / ${ids.length} · ${side === 'start' ? 'Anfang' : 'Ende'}`;
    info.replaceChildren(
      h('b', {}, `${side === 'start' ? 'Anfang' : 'Ende'} bei ${fmt(t)}`),
      h('span', {class: 'dim'}, ` · Länge ${(r.end - r.start).toFixed(1).replace('.', ',')} s`),
      Math.abs(moved) > 0.005 ? h('span', {style: {color: 'var(--warn)'}}, ` · ${moved > 0 ? '+' : '−'}${Math.abs(moved).toFixed(1).replace('.', ',')} s verschoben`) : '',
      h('div', {class: 'dim small'}, 'Enter = passt · ← → = verschieben · I = Rand auf jetzt · V = Umfeld · ↑ = zurück · Esc = beenden'));
    ctxBtn.classList.toggle('on', context);
    const from = Math.max(0, r.start - CONTEXT), to = r.end + CONTEXT, pc = x => `${(x - from) / (to - from) * 100}%`;
    bar.replaceChildren(h('i', {class: 'keep', style: {left: pc(r.start), width: `${(r.end - r.start) / (to - from) * 100}%`}}),
      h('i', {class: 'edge', style: {left: pc(t)}}), h('i', {class: 'pos', 'data-from': from, 'data-to': to}));
  }

  function remember() { const r = current(); if (r && before?.id !== r.id) before = {id: r.id, start: r.start, end: r.end}; }

  function setBorder(t) {
    const r = current();
    if (!r) return;
    remember();
    const next = ops.trimEdge(s.rallies, s.cuts, r.id, side, t, player.duration || Infinity);
    const got = next.find(x => x.id === r.id)[side];
    if (Math.abs(got - r[side]) < 0.005) return toast('Weiter geht es nicht: Nachbar, Ausschnitt oder Mindestlänge.', {ms: 2000});
    s.change(side === 'start' ? 'Start verschoben' : 'Ende verschoben', d => { d.rallies = next; });
    play();
  }
  function nudge(d) { const r = current(); if (r) setBorder(r[side] + d); }
  function here() { setBorder(video.currentTime); }
  function undo() { if (s.undo()) play(); else toast('Nichts rückgängig zu machen.', {ms: 1500}); }

  function go(d) {
    if (d > 0) {
      if (side === 'start') side = 'end';
      else if (i < ids.length - 1) { i++; side = 'start'; }
      else { toast('Fertig – alle Ränder durchgesehen.', {kind: 'ok', ms: 5000}); return back(); }
    } else {
      if (side === 'end') side = 'start';
      else if (i > 0) { i--; side = 'end'; }
    }
    pref.set(`trim_${key}`, current()?.id || null);
    play();
  }

  function onKey(e) {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); return undo(); }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    if (k === 'ArrowLeft') nudge(e.shiftKey ? -FINE : -STEP);
    else if (k === 'ArrowRight') nudge(e.shiftKey ? FINE : STEP);
    else if (k === 'Enter' || k === 'ArrowDown') go(1);
    else if (k === 'ArrowUp' || k === 'Backspace') go(-1);
    else if (k === ' ') player.toggle();
    else if (k === 'i') here();
    else if (k === 'v') { context = !context; play(); }
    else if (k === ',') { video.pause(); player.skip(-1 / 30); }
    else if (k === '.') { video.pause(); player.skip(1 / 30); }
    else if (k === 'Escape') back();
    else return;
    e.preventDefault();
    e.stopPropagation();
  }

  const tick = setInterval(() => {
    const p = bar.querySelector('.pos');
    if (p) p.style.left = `${Math.max(0, Math.min(100, (video.currentTime - +p.dataset.from) / (+p.dataset.to - +p.dataset.from) * 100))}%`;
  }, 50);
  const onUnload = e => { if (s.dirty || s.saving) { e.preventDefault(); e.returnValue = ''; } };
  const onHide = () => s.flushOnClose();
  window.addEventListener('beforeunload', onUnload);
  window.addEventListener('pagehide', onHide);

  function cleanup() {
    dead = true; clearInterval(tick);
    document.removeEventListener('keydown', onKey);
    window.removeEventListener('beforeunload', onUnload); window.removeEventListener('pagehide', onHide);
    s.close(); player.destroy(); app.setSave(null);
  }

  s.addEventListener('savestate', () => app.setSave(s.saveState, s.saveErr));
  s.addEventListener('change', e => { if (e.detail.reloaded) play(); else render(); });
  try { await s.load(pref.get('min_len', 3)); } catch (e) { info.textContent = 'Fehler: ' + e.message; return cleanup; }
  if (dead) return () => {};
  ids = s.rallies.filter(r => r.status !== 'rejected').map(r => r.id);
  if (!ids.length) { info.replaceChildren('Keine Ballwechsel zum Zuschneiden. ', h('button', {onclick: back}, 'Zum Prüfen')); return cleanup; }
  i = Math.max(0, ids.indexOf(pref.get(`trim_${key}`, null)));   // go on where you stopped last time
  document.addEventListener('keydown', onKey);
  const start = () => play();
  if (video.readyState >= 1) start(); else video.addEventListener('loadedmetadata', start, {once: true});

  return async () => { await s.flushAll(); cleanup(); };
}
