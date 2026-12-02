// Editing operations on the rally list (Ballwechsel) and the cut ranges — pure functions, no DOM.
// Every function returns new arrays; the input is never changed. Times are seconds.
// A rally: {id, start, end, status: 'pending'|'accepted'|'rejected', source?, confidence?, edited?}
// A cut range (Ausschnitt, e.g. warm-up): {start, end}

export const MIN_LEN = 0.5; // shortest rally the editor allows, in seconds

export const newId = () => 'r' + Math.random().toString(16).slice(2, 8);
const r2 = t => Math.round(t * 100) / 100;
const sorted = list => [...list].sort((a, b) => a.start - b.start || a.end - b.end);
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

export function byId(rallies, id) { return rallies.find(r => r.id === id); }

/** Index of the rally that contains time t, or -1. */
export function rallyAt(rallies, t) { return rallies.findIndex(r => t >= r.start && t < r.end); }

/** Free space around t (between the neighbouring rallies/cuts and the video ends). */
export function freeSpace(rallies, cuts, t, duration = Infinity, ignoreId = null) {
  let lo = 0, hi = duration;
  for (const x of [...rallies, ...cuts]) {
    if (x.id != null && x.id === ignoreId) continue;
    if (x.end <= t) lo = Math.max(lo, x.end);
    if (x.start >= t) hi = Math.min(hi, x.start);
    if (x.start < t && t < x.end) return null; // t lies inside
  }
  return {lo, hi};
}

/** New rally from a to b (either order), trimmed to the free space around its start point. */
export function createRally(rallies, cuts, a, b, {duration = Infinity, status = 'accepted', id = newId()} = {}) {
  let [s, e] = a <= b ? [a, b] : [b, a];
  const anchor = a; // the free space is looked up where the mouse went down
  const space = freeSpace(rallies, cuts, clamp(anchor, 0, duration), duration);
  if (!space) return {rallies, error: 'Hier liegt schon ein Ballwechsel oder ein Ausschnitt.'};
  s = clamp(s, space.lo, space.hi); e = clamp(e, space.lo, space.hi);
  if (e - s < MIN_LEN) return {rallies, error: 'Zu kurz (unter 0,5 s) oder kein Platz bis zum Nachbarn.'};
  const r = {id, start: r2(s), end: r2(e), status, source: 'manual'};
  return {rallies: sorted([...rallies, r]), id};
}

/** "Neuer Ballwechsel hier": starts at t with a default length, stops at the next rally or cut. */
export function quickAdd(rallies, cuts, t, len, duration = Infinity) {
  const space = freeSpace(rallies, cuts, t, duration);
  if (!space) return {rallies, error: 'Hier liegt schon ein Ballwechsel oder ein Ausschnitt.'};
  return createRally(rallies, cuts, t, Math.min(t + len, space.hi), {duration});
}

/** Where an edge may go while dragging: stays inside the video, keeps MIN_LEN, may run into a neighbour
 *  (that is shown as "will be merged" and merged on release). Returns {t, mergeId}. */
export function dragEdge(rallies, id, edge, t, duration = Infinity) {
  const i = rallies.findIndex(r => r.id === id);
  const r = rallies[i];
  if (edge === 'start') {
    t = clamp(t, 0, r.end - MIN_LEN);
    const prev = rallies[i - 1];
    return {t: r2(t), mergeId: prev && t < prev.end ? prev.id : null};
  }
  t = clamp(t, r.start + MIN_LEN, duration);
  const next = rallies[i + 1];
  return {t: r2(t), mergeId: next && t > next.start ? next.id : null};
}

/** Apply an edge move (after dragEdge). Running into a neighbour merges both. Edited rallies count as confirmed. */
export function setEdge(rallies, id, edge, t, duration = Infinity) {
  const {t: tt, mergeId} = dragEdge(rallies, id, edge, t, duration);
  let out = rallies.map(r => r.id === id ? {...r, [edge]: tt, edited: true, status: r.status === 'pending' ? 'accepted' : r.status} : r);
  if (mergeId) out = merge(out, [id, mergeId]).rallies;
  return sorted(out);
}

/** Split the rally that contains t into two at t. Both parts keep the status; the second gets a new id. */
export function split(rallies, t, {id = null} = {}) {
  const i = id ? rallies.findIndex(r => r.id === id) : rallyAt(rallies, t);
  if (i < 0) return {rallies, error: 'An dieser Stelle ist kein Ballwechsel zum Teilen.'};
  const r = rallies[i];
  if (t - r.start < MIN_LEN || r.end - t < MIN_LEN) return {rallies, error: 'Zu nah am Rand zum Teilen (beide Teile brauchen mindestens 0,5 s).'};
  const a = {...r, end: r2(t), edited: true}, b = {...r, id: newId(), start: r2(t), edited: true};
  delete b.confidence;
  const out = [...rallies];
  out.splice(i, 1, a, b);
  return {rallies: out, ids: [a.id, b.id]};
}

/** Merge rallies into one covering all of them. Confirmed if any part was confirmed. */
export function merge(rallies, ids) {
  const parts = rallies.filter(r => ids.includes(r.id));
  if (parts.length < 2) return {rallies, error: 'Zum Zusammenfügen mindestens zwei Ballwechsel wählen.'};
  const first = parts.reduce((a, b) => (b.start < a.start ? b : a));
  const status = parts.some(r => r.status === 'accepted') ? 'accepted' : parts.every(r => r.status === 'rejected') ? 'rejected' : 'accepted';
  const m = {...first, start: Math.min(...parts.map(r => r.start)), end: Math.max(...parts.map(r => r.end)), status, edited: true};
  if (parts.some(r => r.star)) m.star = true; else delete m.star;
  delete m.confidence;
  // anything lying in between is swallowed as well
  const out = rallies.filter(r => !ids.includes(r.id) && !(r.start >= m.start && r.end <= m.end));
  return {rallies: sorted([...out, m]), id: m.id};
}

/** The rally right after the given one (for "mit nächstem zusammenfügen"). */
export function nextOf(rallies, id) {
  const i = rallies.findIndex(r => r.id === id);
  return i >= 0 ? rallies[i + 1] || null : null;
}

/** Highlight (★) on or off. All selected ones get the same value: on unless all of them already have it. */
export function toggleStar(rallies, ids) {
  const picked = rallies.filter(r => ids.includes(r.id));
  const on = !picked.every(r => r.star);
  return rallies.map(r => {
    if (!ids.includes(r.id)) return r;
    const n = {...r};
    if (on) n.star = true; else delete n.star;
    return n;
  });
}

/** Your own decision: it also clears the "taken over as sure" mark. */
export function setStatus(rallies, ids, status) {
  return rallies.map(r => {
    if (!ids.includes(r.id)) return r;
    const n = {...r, status};
    delete n.auto;
    return n;
  });
}

// ---- how sure the detection is about a proposal (margin = curve inside minus threshold, see detect.SURE_MARGIN) ----
export const MID_MARGIN = 0.14; // measured: about 4 of 5 proposals from here on were right

/** 'sure' | 'mid' | 'low' for proposals of the detection; null for your own rallies. */
export function certainty(r, sureMargin) {
  if (r.source !== 'model' || r.margin == null) return null;
  return r.margin >= sureMargin ? 'sure' : r.margin >= MID_MARGIN ? 'mid' : 'low';
}

/** Open proposals the detection is sure about. */
export function sureOnes(rallies, sureMargin) {
  return rallies.filter(r => r.status === 'pending' && certainty(r, sureMargin) === 'sure');
}

/** Take over proposals as Ballwechsel without looking at them; marked as "auto" (shown lighter). */
export function acceptAuto(rallies, ids) {
  return rallies.map(r => ids.includes(r.id) ? {...r, status: 'accepted', auto: true} : r);
}

/** New proposals of the detection from time `after` on: your decisions and everything before stay as they are;
 *  open proposals after it are replaced; new ones must not overlap what stays. */
export function mergeProposals(rallies, proposals, after = 0) {
  const kept = rallies.filter(r => r.status !== 'pending' || r.start < after);
  const fresh = proposals.filter(p => p.start >= after && !kept.some(k => p.start < k.end && k.start < p.end))
    .map(p => ({...p, id: newId(), status: 'pending'}));
  return sorted([...kept, ...fresh]);
}

/** Stretches of the video that are neither a rally (of any status) nor cut: where a missed rally can hide. */
export function gaps(rallies, cuts, duration, minLen = 2) {
  const taken = [...rallies, ...cuts].map(x => [x.start, x.end]).sort((a, b) => a[0] - b[0]);
  const out = [];
  let t = 0;
  for (const [a, b] of taken) {
    if (a - t >= minLen) out.push({start: t, end: a});
    t = Math.max(t, b);
  }
  if (duration - t >= minLen) out.push({start: t, end: duration});
  return out;
}

export function remove(rallies, ids) {
  return rallies.filter(r => !ids.includes(r.id));
}

/** Add a cut range; overlapping cuts merge, untouched proposals completely inside it are dropped. */
export function addCut(rallies, cuts, a, b, duration = Infinity) {
  let [s, e] = a <= b ? [a, b] : [b, a];
  s = r2(clamp(s, 0, duration)); e = r2(clamp(e, 0, duration));
  if (e - s < MIN_LEN) return {rallies, cuts, error: 'Der Bereich ist zu kurz.'};
  const all = [...cuts, {start: s, end: e}].sort((x, y) => x.start - y.start);
  const merged = [];
  for (const c of all) {
    const l = merged[merged.length - 1];
    if (l && c.start <= l.end) l.end = Math.max(l.end, c.end); else merged.push({...c});
  }
  const inside = r => merged.some(c => r.start >= c.start && r.end <= c.end);
  const kept = rallies.filter(r => !(r.status === 'pending' && inside(r)));
  const overlapping = kept.filter(r => merged.some(c => r.start < c.end && c.start < r.end)).length;
  return {rallies: kept, cuts: merged, removed: rallies.length - kept.length, overlapping};
}

export function removeCut(cuts, index) { return cuts.filter((_, i) => i !== index); }

export function setCutEdge(cuts, index, edge, t, duration = Infinity) {
  const c = cuts[index];
  const v = edge === 'start' ? clamp(t, 0, c.end - MIN_LEN) : clamp(t, c.start + MIN_LEN, duration);
  return addCut([], cuts.filter((_, i) => i !== index), ...(edge === 'start' ? [v, c.end] : [c.start, v]), duration).cuts;
}

/** Times where the smoothed probability crosses the threshold: good places for a rally edge to snap to. */
export function crossings(p, fps, thr) {
  const out = [];
  if (!p || !p.length) return out;
  const sm = p.map((_, i) => (p[Math.max(0, i - 1)] + p[i] + p[Math.min(p.length - 1, i + 1)]) / 3);
  for (let i = 1; i < sm.length; i++) {
    if ((sm[i - 1] > thr) !== (sm[i] > thr)) out.push(i / fps);
  }
  return out;
}

/** The candidate closest to t, if it is within tol seconds; otherwise t itself. */
export function snap(t, candidates, tol) {
  let best = t, bd = tol;
  for (const c of candidates) {
    const d = Math.abs(c - t);
    if (d <= bd) { bd = d; best = c; }
  }
  return best;
}

export function counts(rallies) {
  const c = {all: rallies.length, pending: 0, accepted: 0, rejected: 0, starred: 0};
  for (const r of rallies) { c[r.status]++; if (r.star && r.status !== 'rejected') c.starred++; }
  return c;
}

/** What the presentation mode shows: everything except rejected ones (or only highlights), cut ranges left out. */
export function playlist(rallies, cuts, onlyStars) {
  const out = [];
  for (const r of rallies) {
    if (r.status === 'rejected' || (onlyStars && !r.star)) continue;
    let parts = [[r.start, r.end]];
    for (const c of cuts || []) parts = parts.flatMap(([a, b]) => c.end <= a || c.start >= b ? [[a, b]] : [[a, c.start], [c.end, b]].filter(([x, y]) => y - x > 0));
    for (const [start, end] of parts) if (end - start >= MIN_LEN) out.push({start, end, star: !!r.star});
  }
  return out;
}

/** Move one border for the fine trim: never into a neighbour or a cut range (nothing gets merged by accident),
 *  at least MIN_LEN long. The moved Ballwechsel counts as edited and confirmed. */
export function trimEdge(rallies, cuts, id, edge, t, duration = Infinity) {
  const r = rallies.find(x => x.id === id);
  if (!r) return rallies;
  const others = [...rallies.filter(x => x.id !== id), ...(cuts || [])];
  let lo = 0, hi = duration;
  if (edge === 'start') {
    for (const x of others) if (x.end <= r.start + 0.001) lo = Math.max(lo, x.end);
    t = clamp(t, lo, r.end - MIN_LEN);
  } else {
    for (const x of others) if (x.start >= r.end - 0.001) hi = Math.min(hi, x.start);
    t = clamp(t, r.start + MIN_LEN, hi);
  }
  return rallies.map(x => {
    if (x.id !== id) return x;
    const n = {...x, [edge]: r2(t), edited: true, status: x.status === 'pending' ? 'accepted' : x.status};
    delete n.auto;
    return n;
  });
}
