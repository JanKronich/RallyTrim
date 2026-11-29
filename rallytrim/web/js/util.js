// Small helpers shared by all views.

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
export const enc = encodeURIComponent;
export const sleep = ms => new Promise(r => setTimeout(r, ms));
export const JSONPOST = body => ({method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)});

/** Element factory: h('button', {class: 'x', onclick}, 'text', child, ...) */
export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k === 'html') el.innerHTML = v;
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, v);
  }
  for (const c of children.flat()) if (c != null && c !== false) el.append(c instanceof Node ? c : String(c));
  return el;
}

/** 83.4 -> "1:23.4" */
export const fmt = t => {
  if (!isFinite(t)) return '–';
  const m = Math.floor(t / 60), s = t - m * 60;
  return `${m}:${s.toFixed(1).padStart(4, '0')}`;
};
/** 3725 -> "1 h 02 min", 330 -> "5:30 min" */
export const fmtLong = t => {
  if (!isFinite(t) || t == null) return '';
  if (t >= 3600) return `${Math.floor(t / 3600)} h ${String(Math.floor(t % 3600 / 60)).padStart(2, '0')} min`;
  return `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')} min`;
};
export const secs = t => `${t.toFixed(1).replace('.', ',')} s`;

export async function api(url, opts) {
  const r = await fetch(url, opts);
  let j = {};
  try { j = await r.json(); } catch (e) { /* not json */ }
  if (!r.ok && j.ok === undefined) j.ok = false;
  j._status = r.status;
  return j;
}

// ---- toasts: short messages at the bottom, optionally with an action button ("Rückgängig") ----
export function toast(text, {kind = 'info', ms = null, action = null} = {}) {
  if (ms == null) ms = action ? 9000 : 4000; // with an undo button it stays longer
  let box = $('#toasts');
  if (!box) { box = h('div', {id: 'toasts'}); document.body.append(box); }
  const el = h('div', {class: `toast ${kind}`}, h('span', {}, text));
  if (action) el.append(h('button', {class: 'link', onclick: () => { action.run(); el.remove(); }}, action.label));
  el.append(h('button', {class: 'x', title: 'Schließen', onclick: () => el.remove()}, '×'));
  box.append(el);
  while (box.children.length > 4) box.firstChild.remove();
  if (ms) setTimeout(() => el.remove(), ms);
  return el;
}

/** Stored per-browser preferences (minimum length, export quality, ...); never fails. */
export const pref = {
  get(k, d) { try { const v = localStorage.getItem('tt_' + k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem('tt_' + k, JSON.stringify(v)); } catch (e) { /* private mode */ } },
};

/** A dialog with a text and buttons; resolves with the `value` of the clicked button (null = closed with Esc/outside).
 *  buttons: [{label, value, kind: 'primary'|'danger'|''}]. */
export function dialog({title, body, buttons}) {
  return new Promise(resolve => {
    const o = h('div', {class: 'overlay', style: {zIndex: 80}});
    const done = v => { document.removeEventListener('keydown', onKey, true); o.remove(); resolve(v); };
    const onKey = e => { if (e.key === 'Escape') { e.stopPropagation(); done(null); } };
    document.addEventListener('keydown', onKey, true);
    o.addEventListener('click', e => { if (e.target === o) done(null); });
    o.append(h('div', {class: 'card', style: {maxWidth: '560px'}},
      h('h3', {style: {marginTop: 0}}, title),
      h('div', {class: 'dlgbody'}, body),
      h('div', {class: 'row', style: {marginTop: '16px', justifyContent: 'flex-end'}},
        buttons.map(b => h('button', {class: b.kind || '', onclick: () => done(b.value)}, b.label)))));
    document.body.append(o);
    o.querySelector('button.primary, button.danger, button')?.focus();
  });
}
