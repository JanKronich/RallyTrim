// View 2: check and correct the Ballwechsel of one video — player, timeline, list, actions, keyboard.
import * as ops from '../ops.js';
import {Session} from '../store.js';
import {Player} from '../player.js';
import {Timeline} from '../timeline.js';
import {MAX_UNATTENDED, Walk} from '../walk.js';
import {resetVideo} from './videoactions.js';
import {waitJob} from '../jobs.js';
import {$, api, enc, fmt, h, pref, secs, sleep, toast} from '../util.js';

const STATUS = {pending: 'offen', accepted: 'Ballwechsel', rejected: 'kein'};
// module level on purpose: the list is drawn while the view is still being set up
const DOTS = {sure: ['●', 'Die Erkennung ist sich sehr sicher'], mid: ['◐', 'Die Erkennung ist sich ziemlich sicher'], low: ['○', 'Die Erkennung ist sich unsicher – genau hinsehen']};

export async function mount(root, {key}, app) {
  const s = new Session(key);
  let dead = false, filter = 'all', tick = null, onUnload = null, onHide = null;
  const minLen = () => pref.get('min_len', 3), quickLen = () => pref.get('quick_len', 5);

  // ---- layout ----------------------------------------------------------------------------------------------
  const video = h('video', {preload: 'auto', playsinline: true});
  const modeLbl = h('span', {class: 'mode'});
  const loading = h('div', {class: 'loading'}, h('div', {style: {fontSize: '28px'}}, '⏳'), h('div', {class: 'msg'}, 'Video wird geladen …'));
  const timeLbl = h('span', {class: 'time'}, '0:00.0 / –');
  const ppBtn = h('button', {class: 'primary', title: 'Abspielen / Anhalten (Leertaste)', onclick: () => player.toggle()}, '▶');
  const loopBtn = h('button', {title: 'Den gewählten Ballwechsel immer wieder abspielen', onclick: () => { player.setLoop(!player.loop); pref.set('loop', player.loop); }}, '🔁 Wiederholen');
  const speedSeg = h('div', {class: 'seg'}, [0.5, 1, 1.5, 2].map(r => h('button', {'data-rate': r, onclick: () => { player.setRate(r); pref.set('rate', r); }}, `${String(r).replace('.', ',')}×`)));
  const undoBtn = h('button', {title: 'Rückgängig (Strg+Z)', onclick: () => undo()}, '↶');
  const redoBtn = h('button', {title: 'Wiederholen (Strg+Y)', onclick: () => redo()}, '↷');
  const cutModeBtn = h('button', {title: 'Ausschneiden-Modus: Ziehen auf der Zeitleiste markiert einen Bereich, der nirgends verwendet wird (Einspielen, Pausen)', onclick: () => setCutMode(!cutMode)}, '✂ Bereich ausschneiden');
  const detail = h('canvas'), overview = h('canvas');
  const tlHint = h('span', {}, 'Ränder ziehen = Grenze verschieben · auf freier Fläche ziehen = neuer Ballwechsel · Doppelklick = teilen · Rechtsklick = mehr');

  const title = h('div', {class: 'title'}), summary = h('div', {class: 'dim small'}), sumBar = h('div', {class: 'bar', style: {marginTop: '6px'}});
  const filters = h('div', {class: 'filters'});
  const list = h('div', {class: 'list'});
  const finishBox = h('div', {class: 'finish'});
  const sureBtn = h('button', {class: 'ok', onclick: () => acceptSure(),
    title: 'Übernimmt alle offenen Vorschläge, bei denen sich die Erkennung sehr sicher ist (gemessen: 97 von 100 davon waren richtig). Sie sind danach hellgrün markiert, bis du sie selbst bestätigst.'}, '');
  const walkBar = h('div', {class: 'walkbar', hidden: true});
  const learnInfo = h('div', {class: 'dim small', style: {marginTop: '6px'}});
  const strictIn = h('input', {type: 'range', min: -2, max: 2, step: 1, value: 0, style: {width: '84px'},
    title: 'Nach rechts (streng): kürzere, sauber getrennte Vorschläge – hilft, wenn mehrere Ballwechsel zu einem zusammengeklebt sind. Nach links (großzügig): längere, zusammenhängende Vorschläge – hilft, wenn Ballwechsel zerstückelt sind. Die Mitte ist der gemessene Standard.'});
  const LEARN_EVERY = 8; // decisions between two learning rounds
  const LEARN_LABELS = new Set(['Bestätigt', 'Verworfen', 'Durchgeschaut', 'Start verschoben', 'Ende verschoben', 'Neuer Ballwechsel',
    'Geteilt', 'Zusammengefügt', 'Ballwechsel zusammengefügt', 'Verpassten Ballwechsel angelegt', 'Gelöscht']);
  let sinceLearn = 0, learning = false;
  let walk = null;
  const minLenIn = h('input', {type: 'number', min: 0, max: 20, step: 0.5, value: minLen(), style: {width: '64px'}});
  const quickLenIn = h('input', {type: 'number', min: 1, max: 60, step: 0.5, value: quickLen(), style: {width: '64px'}});
  const endPadIn = h('input', {type: 'number', min: 0, max: 3, step: 0.5, value: 0.5, style: {width: '64px'}, title: 'So viele Sekunden laufen die Vorschläge nach dem Ende des Spiels weiter, damit nichts abgeschnitten wird'});

  root.append(h('div', {class: 'review'},
    h('div', {class: 'stage'},
      h('div', {class: 'videobox'}, video, modeLbl, loading),
      walkBar,
      h('div', {class: 'transport'},
        h('button', {title: 'Vorheriger Ballwechsel (↑)', onclick: () => go(-1)}, '⏮'),
        h('button', {title: '5 s zurück (Umschalt+←)', onclick: () => player.skip(-5)}, '−5 s'),
        h('button', {title: '1 s zurück (←)', onclick: () => player.skip(-1)}, '−1 s'),
        h('button', {title: 'Ein Bild zurück (,)', onclick: () => player.step(-1)}, '◂'),
        ppBtn,
        h('button', {title: 'Ein Bild vor (.)', onclick: () => player.step(1)}, '▸'),
        h('button', {title: '1 s vor (→)', onclick: () => player.skip(1)}, '+1 s'),
        h('button', {title: '5 s vor (Umschalt+→)', onclick: () => player.skip(5)}, '+5 s'),
        h('button', {title: 'Nächster Ballwechsel (↓)', onclick: () => go(1)}, '⏭'),
        timeLbl, speedSeg, loopBtn),
      h('div', {class: 'actionsbar'},
        h('button', {class: 'ok big', title: 'Ist ein Ballwechsel (K) – danach geht es zum nächsten offenen', onclick: () => decide('accepted')}, '✓ Ballwechsel ', h('kbd', {}, 'K')),
        h('button', {class: 'bad big', title: 'Kein Ballwechsel (X) – bleibt als verworfen stehen, die Erkennung lernt daraus', onclick: () => decide('rejected')}, '✗ Kein Ballwechsel ', h('kbd', {}, 'X')),
        h('button', {class: 'star', title: 'Highlight markieren (H): kommt in den „Best of“-Export – ein zweiter Klick nimmt es wieder weg', onclick: () => toggleStarSel()}, '★ Highlight ', h('kbd', {}, 'H')),
        h('button', {title: 'An der Abspielposition teilen (S) – oder Doppelklick in der Zeitleiste', onclick: () => splitAt(player.t)}, '✂ Teilen ', h('kbd', {}, 'S')),
        h('button', {title: 'Mit dem nächsten zusammenfügen (M), oder alle ausgewählten', onclick: () => mergeSel()}, '⊕ Zusammenfügen ', h('kbd', {}, 'M')),
        h('button', {title: 'Neuer Ballwechsel an der Abspielposition (N) – oder auf der Zeitleiste ziehen', onclick: () => quickAdd(player.t)}, '＋ Neu hier ', h('kbd', {}, 'N')),
        h('button', {title: 'Auswahl löschen (Entf) – lässt sich rückgängig machen', onclick: () => removeSel()}, '🗑'),
        h('span', {class: 'grow'}),
        h('button', {class: 'primary', title: 'Spielt die offenen Vorschläge nacheinander ab. Du greifst nur ein, wenn einer falsch ist (X); was durchläuft, gilt als richtig.', onclick: () => startWalk('rallies')}, '▶ Durchschauen'),
        h('button', {title: 'Spielt im Schnelldurchlauf alles ab, was noch kein Ballwechsel ist. Siehst du einen verpassten: N drücken.', onclick: () => startWalk('gaps')}, '🔍 Lücken'),
        undoBtn, redoBtn),
      h('div', {class: 'timeline'},
        h('div', {class: 'tl-head'}, tlHint, h('span', {class: 'grow'}),
          cutModeBtn,
          h('button', {title: 'Zeitleiste vergrößern (+)', onclick: () => tl.zoom(0.6, player.t)}, '＋'),
          h('button', {title: 'Zeitleiste verkleinern (−)', onclick: () => tl.zoom(1 / 0.6, player.t)}, '−'),
          h('button', {title: 'Ganzes Video zeigen', onclick: () => tl.setView(0, player.duration)}, 'Alles')),
        detail, overview)),
    h('aside', {class: 'side'},
      h('div', {class: 'head'}, title, summary, sumBar, filters, h('div', {style: {marginTop: '8px'}}, sureBtn), learnInfo),
      list,
      h('div', {class: 'foot'},
        finishBox,
        h('details', {},
          h('summary', {}, 'Erkennung und Einstellungen'),
          h('div', {class: 'row small'}, 'Mindestlänge', minLenIn, 's', h('span', {class: 'dim'}, '(wirkt sofort auf offene Vorschläge)')),
          h('div', {class: 'row small', style: {marginTop: '6px'}}, 'Trennschärfe', h('span', {class: 'dim'}, 'großzügig'), strictIn, h('span', {class: 'dim'}, 'streng')),
          h('div', {class: 'row small', style: {marginTop: '6px'}}, 'Nachlauf am Ende', endPadIn, 's', h('span', {class: 'dim'}, '(wirkt sofort auf offene Vorschläge)')),
          h('div', {class: 'row small', style: {marginTop: '6px'}}, 'Länge für „Neu hier“', quickLenIn, 's'),
          h('div', {class: 'row', style: {marginTop: '8px'}},
            h('button', {onclick: () => redetect('Neu erkannt.'), title: 'Vorschläge mit dem aktuellen Modell neu berechnen; deine Entscheidungen bleiben'}, '↻ Neu erkennen'),
            h('button', {onclick: () => cutTo('head'), title: 'Alles vom Anfang bis zur Abspielposition nicht verwenden'}, '✂ Anfang bis hier'),
            h('button', {class: 'bad', onclick: reread, title: 'Alles verwerfen, was für dieses Video berechnet wurde, und von Grund auf neu erkennen (deine Prüfung wird vorher gesichert)'}, '↻ Komplett neu einlesen …'),
            h('button', {onclick: () => cutTo('tail'), title: 'Alles ab der Abspielposition bis zum Ende nicht verwenden'}, '✂ Ende ab hier'))),
        h('button', {title: 'Optional: nur Anfang und Ende jedes Ballwechsels durchgehen und genau zuschneiden. Exportieren geht auch ohne.', onclick: () => app.go(`#/trim/${enc(key)}`)}, '✂ Feinschnitt (optional)'),
        h('button', {title: 'Die Ballwechsel nacheinander im Vollbild zeigen, z. B. im Training', onclick: () => app.go(`#/present/${enc(key)}`)}, '📺 Vorführen'),
        h('button', {class: 'primary', onclick: () => app.go(`#/export/${enc(key)}`)}, 'Weiter zum Export →')))));

  const player = new Player(video);
  player.setLoop(pref.get('loop', true));
  const tl = new Timeline({detail, overview, tooltip: $('#tip'), session: s, player, actions: {
    clickRally, split: (t, id) => splitAt(t, id), quickAdd, drawn, edgeMoved, menu, closeMenu: app.closeMenu,
  }});
  let cutMode = false;

  // ---- loading ----------------------------------------------------------------------------------------------
  video.src = `/video/${enc(key)}`;
  video.addEventListener('loadedmetadata', () => { tl.setDuration(video.duration); });
  video.addEventListener('click', () => player.toggle());
  player.setRate(pref.get('rate', 1));
  const vids = await api('/api/videos');
  const meta = Array.isArray(vids) ? vids.find(x => x.id === key) : null;
  if (!meta) { loading.querySelector('.msg').textContent = 'Dieses Video gibt es nicht mehr in der Liste.'; return () => cleanup(); }
  title.textContent = meta.name; title.title = meta.path;
  s.addEventListener('savestate', () => app.setSave(s.saveState, s.saveErr));
  s.addEventListener('change', e => {
    refresh();
    if (e.detail.live) return;
    player.updateClip(s.current);
    if (LEARN_LABELS.has(e.detail.label)) { sinceLearn++; maybeLearn(); }
  });
  s.addEventListener('select', () => { renderList(); tl.request(); });
  s.addEventListener('conflict', () => toast('Diese Prüfung wurde inzwischen an anderer Stelle geändert (zweiter Tab?) und neu geladen. Die letzte Änderung bitte noch einmal machen.', {kind: 'err', ms: 12000}));

  try {
    await s.load(minLen(), d => {
      loading.querySelector('.msg').textContent = d.state === 'queued'
        ? `Die Erkennung wartet${d.position ? ` (${d.position} Aufgabe(n) davor)` : ''} …`
        : `Ballwechsel werden erkannt … ${Math.round((d.progress?.frac || 0) * 100)} %\n${d.progress?.text || ''}`;
    });
  } catch (e) {
    loading.querySelector('.msg').textContent = 'Fehler: ' + e.message;
    return () => cleanup();
  }
  if (dead) return () => {};
  loading.remove();
  app.setSave('saved');
  strictIn.value = s.data.params?.strictness || 0;
  endPadIn.value = s.data.params?.end_pad ?? 0.5;
  if (s.renewed) toast(`Die Erkennung hat dazugelernt: offene Vorschläge aufgefrischt (vorher ${s.renewed.before}, jetzt ${s.renewed.after}). Deine Entscheidungen sind unverändert.`, {kind: 'ok', ms: 9000});
  const first = s.rallies.find(r => r.status === 'pending') || s.rallies[0];
  if (first) s.select(first.id);
  refresh();
  const startView = () => { if (s.current) { tl.fit(s.current); player.playClip(s.current); } else tl.setView(0, video.duration); };
  if (isFinite(video.duration)) startView(); else video.addEventListener('loadedmetadata', startView, {once: true});
  loadCurve(); loadThumbs();

  async function loadCurve() {
    const r = await api(`/api/probs/${enc(key)}`);
    if (!dead && r.ok) tl.setProbs(r);
  }
  async function loadThumbs() {
    for (let i = 0; i < 600 && !dead; i++) {
      const r = await api(`/api/thumbs/${enc(key)}`);
      if (r.state === 'ready') return tl.setThumbs(key, r);
      if (r.state === 'error') return;
      await sleep(2000);
    }
  }

  // ---- rendering ------------------------------------------------------------------------------------------
  function refresh() { renderList(); renderSummary(); tl.request(); undoBtn.disabled = !s.undoStack.length; redoBtn.disabled = !s.redoStack.length; renderFinish(); }

  function renderSummary() {
    const c = ops.counts(s.rallies);
    summary.textContent = `${c.all} Ballwechsel · ${c.accepted} bestätigt · ${c.rejected} verworfen · ${c.pending} offen`;
    sumBar.replaceChildren(h('i', {class: 'a', style: {width: `${c.all ? c.accepted / c.all * 100 : 0}%`}}), h('i', {class: 'r', style: {width: `${c.all ? c.rejected / c.all * 100 : 0}%`}}));
    filters.replaceChildren(...[['all', 'Alle', c.all], ['pending', 'Offen', c.pending], ['accepted', 'Bestätigt', c.accepted], ['rejected', 'Verworfen', c.rejected]]
      .map(([k, label, n]) => h('button', {class: filter === k ? 'on' : '', onclick: () => { filter = k; refresh(); }}, `${label} ${n}`)));
    if (c.starred || filter === 'starred') filters.append(h('button', {class: filter === 'starred' ? 'on' : '', onclick: () => { filter = 'starred'; refresh(); }}, `★ ${c.starred}`));
  }

  function dot(r) {
    if (r.auto) return h('span', {class: 'cert sure', title: 'Als sicher übernommen, von dir noch nicht angesehen'}, ' ●');
    const c = r.status === 'pending' ? ops.certainty(r, s.sureMargin) : null;
    return c ? h('span', {class: `cert ${c}`, title: DOTS[c][1]}, ' ' + DOTS[c][0]) : '';
  }

  function renderLearn() {
    const acc = ops.counts(s.rallies).accepted;
    if (!pref.get('learn_live', true)) learnInfo.textContent = '';
    else if (learning) learnInfo.textContent = '🧠 Die Erkennung lernt gerade aus deinen Entscheidungen …';
    else if (s.data?.fully_reviewed) learnInfo.textContent = '';
    else if (!s.canLearn) learnInfo.textContent = '🧠 Das Mitlernen beginnt, sobald ein eigenes Modell da ist: nach 3 fertig geprüften Videos.';
    else if (acc < 3) learnInfo.textContent = `🧠 Ab 3 bestätigten Ballwechseln lernt die Erkennung in diesem Video mit (noch ${3 - acc}). Am meisten bringt es, wenn du die ersten genau zuschneidest: Ränder ziehen, Zusammengeklebtes teilen.`;
    else learnInfo.textContent = `🧠 Lernt mit: nach ${LEARN_EVERY} Entscheidungen werden die Vorschläge weiter hinten verbessert (noch ${Math.max(0, LEARN_EVERY - sinceLearn)}).`;
  }
  async function maybeLearn() {
    renderLearn();
    if (!pref.get('learn_live', true) || !s.canLearn || learning || sinceLearn < LEARN_EVERY || s.data?.fully_reviewed) return;
    if (ops.counts(s.rallies).accepted < 3) return;
    learning = true; sinceLearn = 0; renderLearn();
    const cur = s.current;
    const after = Math.max(player.t, cur ? cur.end : 0);
    try {
      const r = await s.learn(after);
      if (r && !dead) {
        walk?.requeue();
        if (r.before !== r.after || r.learned) toast(`🧠 Die Erkennung hat aus deinen Entscheidungen gelernt: Vorschläge ab ${fmt(after)} erneuert (vorher ${r.before}, jetzt ${r.after} offen).`, {kind: 'ok', action: {label: 'Rückgängig', run: undo}});
      }
    } finally { learning = false; renderLearn(); }
  }

  function renderFinish() {
    if (!s.data) return;
    renderLearn();
    const c = ops.counts(s.rallies), sure = ops.sureOnes(s.rallies, s.sureMargin).length;
    sureBtn.textContent = sure ? `✓ Sichere übernehmen (${sure})` : '✓ Sichere übernehmen (keine)';
    sureBtn.disabled = !sure;
    sureBtn.hidden = !c.pending;
    if (s.data.fully_reviewed) finishBox.replaceChildren(h('div', {class: 'row'}, h('b', {style: {color: 'var(--ok)'}}, '✓ Video ist fertig geprüft'), h('span', {class: 'grow'}),
      h('button', {class: 'link', onclick: () => s.change('Wieder geöffnet', d => { d.fully_reviewed = false; })}, 'wieder öffnen')));
    else if (c.pending) finishBox.replaceChildren(h('div', {class: 'dim small'}, `Noch ${c.pending} offene Vorschläge. Sind alle entschieden, kannst du das Video als fertig markieren.`));
    else finishBox.replaceChildren(
      h('button', {class: 'ok big', onclick: finish}, '✓ Video fertig'),
      h('div', {class: 'dim small'}, 'Alles außerhalb deiner Ballwechsel gilt dann als Pause, daraus lernt die Erkennung. Tipp: vorher „🔍 Lücken durchsuchen“, damit nichts fehlt.'));
  }

  function renderList() {
    const sel = new Set(s.sel);
    const rows = [];
    s.rallies.forEach((r, i) => {
      if (filter === 'starred' ? !(r.star && r.status !== 'rejected') : filter !== 'all' && r.status !== filter) return;
      rows.push(h('div', {class: `item ${r.status} ${sel.has(r.id) ? 'sel' : ''}`, 'data-id': r.id,
        onclick: e => { if (e.ctrlKey || e.metaKey || e.shiftKey) s.select(r.id, {add: true}); else pick(r.id); }},
        h('span', {class: 'n'}, i + 1, dot(r)),
        h('span', {class: 't'}, r.star ? h('span', {style: {color: 'var(--warn)'}, title: 'Highlight'}, '★ ') : '', `${fmt(r.start)} – ${fmt(r.end)} `, h('span', {class: 'dim small'}, secs(r.end - r.start)), r.source === 'manual' ? h('span', {class: 'dim small', title: 'von Hand angelegt'}, ' ✎') : ''),
        h('span', {class: `badge ${r.status}`}, STATUS[r.status])));
    });
    if (!rows.length) rows.push(h('div', {class: 'dim', style: {padding: '16px'}}, s.rallies.length ? 'Nichts in diesem Filter.' : 'Keine Ballwechsel erkannt. Auf der Zeitleiste ziehen oder „＋ Neu hier“ legt einen an.'));
    if (s.cuts.length) {
      rows.push(h('div', {class: 'sect'}, 'Ausgeschnitten (wird nicht verwendet)'));
      s.cuts.forEach((c, i) => rows.push(h('div', {class: `item cut ${s.selCut === i ? 'sel' : ''}`, onclick: () => { s.selectCut(i); player.seek(c.start); tl.reveal(c.start); }},
        h('span', {class: 'n'}, '✂'), h('span', {class: 't'}, `${fmt(c.start)} – ${fmt(c.end)}`),
        h('button', {class: 'link', onclick: e => { e.stopPropagation(); s.change('Ausschnitt entfernt', d => { d.cuts = ops.removeCut(d.cuts, i); }); }}, 'entfernen'))));
    }
    list.replaceChildren(...rows);
    list.querySelector('.item.sel')?.scrollIntoView({block: 'nearest'});
  }

  tick = setInterval(() => {
    timeLbl.textContent = `${fmt(player.t)} / ${fmt(player.duration)}`;
    ppBtn.textContent = player.playing ? '⏸' : '▶';
    loopBtn.classList.toggle('on', player.loop);
    speedSeg.querySelectorAll('button').forEach(b => b.classList.toggle('on', +b.dataset.rate === video.playbackRate));
    const i = player.clip ? s.rallies.findIndex(r => Math.abs(r.start - player.clip.start) < 0.01) : -1;
    modeLbl.hidden = !!walk?.active;
    if (walk?.active && walk.mode === 'gaps' && !walk.paused) renderWalkProgress();
    modeLbl.textContent = player.clip ? `▶ Ballwechsel ${i + 1}${player.loop ? ' · Schleife' : ''}` : 'Freie Wiedergabe';
  }, 100);

  let lastPct = -1;
  function renderWalkProgress() {
    const p = Math.round(walk.progress * 100 + (walk.gap ? Math.max(0, player.t - walk.gap.start) / (walk.total || 1) * 100 : 0));
    if (p !== lastPct) { lastPct = p; const el = walkBar.querySelector('.dim'); if (el) el.textContent = `${Math.min(100, p)} % der Lücken angesehen · bei ${fmt(player.t)}`; }
  }

  // ---- actions --------------------------------------------------------------------------------------------
  function pick(id, {fit = true, play = true} = {}) {
    s.select(id);
    const r = s.current;
    if (!r) return;
    if (fit && (r.start < tl.view.t0 || r.end > tl.view.t1)) tl.fit(r);
    if (play) player.playClip(r);
  }
  function clickRally(id, add) { walk?.interrupt(); if (add) s.select(id, {add: true}); else pick(id, {fit: false}); }
  function go(d) {
    const i = s.current ? s.indexOf(s.current.id) : (d > 0 ? -1 : s.rallies.length);
    const r = s.rallies[i + d];
    if (r) pick(r.id);
  }
  const targets = () => s.sel.length ? s.sel : [s.rallies[ops.rallyAt(s.rallies, player.t)]?.id].filter(Boolean);

  function decide(status) {
    if (walk?.active && walk.mode === 'rallies') return walk.decide(status);
    const ids = targets();
    if (!ids.length) return toast('Erst einen Ballwechsel anklicken.');
    s.change(status === 'accepted' ? 'Bestätigt' : 'Verworfen', d => { d.rallies = ops.setStatus(d.rallies, ids, status); });
    // on to the next open one
    const from = s.indexOf(ids[ids.length - 1]);
    const next = s.rallies.find((r, i) => i > from && r.status === 'pending') || s.rallies.find(r => r.status === 'pending');
    if (next) pick(next.id);
    else { s.select(ids[0]); toast('Alle Vorschläge sind entschieden. Wenn du das ganze Video durchgesehen hast: „Video komplett geprüft“ anhaken.', {kind: 'ok', ms: 8000}); }
  }
  function splitAt(t, id = null) {
    walk?.interrupt();
    const cur = s.current;
    if (!id && cur && t > cur.start && t < cur.end) id = cur.id;
    const res = ops.split(s.rallies, t, {id});
    if (res.error) return toast(res.error);
    s.change('Geteilt', d => { d.rallies = res.rallies; });
    s.select(res.ids[0]);
    toast(`Geteilt bei ${fmt(t)}.`, {action: {label: 'Rückgängig', run: undo}});
  }
  function mergeSel() {
    let ids = s.sel.length >= 2 ? s.sel : null;
    if (!ids) {
      const cur = s.current || s.rallies[ops.rallyAt(s.rallies, player.t)];
      const nx = cur && ops.nextOf(s.rallies, cur.id);
      if (!nx) return toast('Ballwechsel auswählen: er wird mit dem nächsten zusammengefügt (oder mehrere mit Strg+Klick wählen).');
      ids = [cur.id, nx.id];
    }
    const res = ops.merge(s.rallies, ids);
    if (res.error) return toast(res.error);
    s.change('Zusammengefügt', d => { d.rallies = res.rallies; });
    pick(res.id, {fit: false});
  }
  function quickAdd(t) {
    const res = ops.quickAdd(s.rallies, s.cuts, t, quickLen(), player.duration || Infinity);
    if (res.error) return toast(res.error);
    s.change('Neuer Ballwechsel', d => { d.rallies = res.rallies; });
    pick(res.id, {fit: false});
  }
  function drawn(a, b, cut) {
    walk?.interrupt();
    const D = player.duration || Infinity;
    if (cut) {
      const res = ops.addCut(s.rallies, s.cuts, a, b, D);
      if (res.error) return toast(res.error);
      s.change('Ausgeschnitten', d => { d.rallies = res.rallies; d.cuts = res.cuts; });
      toast(`Bereich ausgeschnitten.${res.removed ? ` ${res.removed} offene Vorschläge darin entfernt.` : ''}${res.overlapping ? ` ${res.overlapping} Ballwechsel ragen hinein; dieser Teil wird nicht verwendet.` : ''}`,
        {action: {label: 'Rückgängig', run: undo}});
      setCutMode(false);
      return;
    }
    const res = ops.createRally(s.rallies, s.cuts, a, b, {duration: D});
    if (res.error) return toast(res.error);
    s.change('Neuer Ballwechsel', d => { d.rallies = res.rallies; });
    pick(res.id, {fit: false});
  }
  function edgeMoved(t, edge) {
    if (walk?.active) { walk.interrupt(); if (walk.mode === 'gaps') return; }
    const r = s.rallies.find(r => Math.abs((edge === 'start' ? r.start : r.end) - t) < 0.011) || s.rallies[ops.rallyAt(s.rallies, t)];
    if (!r) return;
    s.select(r.id);
    player.playClip(r, edge === 'start' ? r.start : Math.max(r.start, r.end - 3)); // show the result right away
  }
  function toggleStarSel() {
    const ids = targets();
    if (!ids.length) return toast('Erst einen Ballwechsel anklicken.');
    const on = !ids.every(id => s.rallies.find(r => r.id === id)?.star);
    s.change(on ? 'Highlight' : 'Highlight entfernt', d => { d.rallies = ops.toggleStar(d.rallies, ids); });
    toast(on ? `★ ${ids.length > 1 ? ids.length + ' Highlights' : 'Highlight'} markiert. Der Export „Nur Highlights“ nimmt sie mit.` : 'Highlight entfernt.', {ms: 2500});
  }
  async function reread() {
    await s.flushAll();
    const v = {id: key, name: meta.name, total: s.rallies.length, reviewed: s.rallies.filter(r => r.status !== 'pending').length};
    if (await resetVideo(v)) { dead = true; location.hash = '#/videos'; }
  }
  function removeSel() {
    if (s.selCut >= 0) { const i = s.selCut; s.change('Ausschnitt entfernt', d => { d.cuts = ops.removeCut(d.cuts, i); }); return; }
    const ids = s.sel;
    if (!ids.length) return toast('Erst einen Ballwechsel anklicken.');
    const idx = s.indexOf(ids[0]);
    s.change(ids.length > 1 ? `${ids.length} gelöscht` : 'Gelöscht', d => { d.rallies = ops.remove(d.rallies, ids); });
    const nx = s.rallies[Math.min(idx, s.rallies.length - 1)];
    if (nx) s.select(nx.id, {}); else s.select([]);
    player.free();
    toast(ids.length > 1 ? `${ids.length} Einträge gelöscht.` : 'Eintrag gelöscht.', {action: {label: 'Rückgängig', run: undo}});
  }
  function cutTo(which) {
    const t = player.t, D = player.duration;
    if (which === 'head') drawn(0, t, true); else drawn(t, D, true);
  }
  function setCutMode(on) {
    cutMode = on; tl.setCutMode(on);
    cutModeBtn.classList.toggle('on', on);
    tlHint.textContent = on ? 'Ausschneiden-Modus: auf der Zeitleiste den Bereich ziehen, der nicht verwendet werden soll (Esc = abbrechen)'
      : 'Ränder ziehen = Grenze verschieben · auf freier Fläche ziehen = neuer Ballwechsel · Doppelklick = teilen · Rechtsklick = mehr';
  }
  function undo() { const l = s.undo(); if (l) toast(`Rückgängig: ${l}`, {ms: 2000}); else toast('Nichts mehr rückgängig zu machen.', {ms: 2000}); }
  function redo() { const l = s.redo(); if (l) toast(`Wiederholt: ${l}`, {ms: 2000}); }
  async function redetect(done) {
    try {
      toast('Vorschläge werden neu berechnet …', {ms: 1500});
      const st = await s.redetect(minLen());
      if (st === 'running') {
        await waitJob(`detect:${key}`);
        await s.load(minLen());
      }
      const c = ops.counts(s.rallies);
      refresh();
      toast(`${done} ${c.pending} offene Vorschläge.`, {kind: 'ok', action: {label: 'Rückgängig', run: undo}});
    } catch (e) { toast(e.message, {kind: 'err'}); }
  }

  async function finish() {
    s.change('Video fertig', d => { d.fully_reviewed = true; });
    if (pref.get('learn_after_finish', true)) {
      await s.flushAll();
      await api('/api/train', {method: 'POST'});
      toast('Video ist fertig geprüft. Die Erkennung lernt jetzt im Hintergrund daraus (etwa eine Minute); andere Videos bekommen beim nächsten Öffnen aufgefrischte Vorschläge.', {kind: 'ok', ms: 10000});
    } else toast('Video ist fertig geprüft.', {kind: 'ok'});
  }

  function acceptSure() {
    const ids = ops.sureOnes(s.rallies, s.sureMargin).map(r => r.id);
    if (!ids.length) return;
    s.change(`${ids.length} sichere übernommen`, d => { d.rallies = ops.acceptAuto(d.rallies, ids); });
    toast(`${ids.length} sichere Vorschläge übernommen (hellgrün). Mit „▶ Durchschauen“ → „auch übernommene“ kannst du sie noch ansehen.`, {kind: 'ok', action: {label: 'Rückgängig', run: undo}});
  }

  function startWalk(mode) {
    walk?.stop();
    const opts = pref.get('walk', {which: 'pending', auto: true, rate: 1.5, gapRate: 3});
    walk = new Walk({session: s, player, timeline: tl, mode, which: opts.which, autoConfirm: opts.auto,
      rate: mode === 'gaps' ? opts.gapRate : opts.rate, quickLen: quickLen()});
    walk.addEventListener('change', renderWalk);
    walk.start();
    renderWalk();
  }
  function walkOpt(k, v) {
    const o = pref.get('walk', {which: 'pending', auto: true, rate: 1.5, gapRate: 3});
    o[k] = v; pref.set('walk', o);
  }
  function renderWalk() {
    if (!walk || !walk.active) {
      walkBar.hidden = true;
      if (walk?.note) toast(walk.note, {kind: 'ok'});
      if (walk) walk.note = '';
      return;
    }
    const w = walk, gaps = w.mode === 'gaps';
    const rates = gaps ? [2, 3, 4, 6] : [1, 1.5, 2];
    const btn = (label, title, fn, cls = '') => h('button', {class: cls, title, onclick: fn}, label);
    const r = w.current;
    walkBar.hidden = false;
    walkBar.replaceChildren(
      h('div', {class: 'row'},
        h('b', {}, gaps ? '🔍 Lücken durchsuchen' : '▶ Durchschauen'),
        h('span', {class: 'dim'}, gaps ? `${Math.round(w.progress * 100)} % der Lücken angesehen` : `Vorschlag ${w.position}${r ? ` · ${fmt(r.start)}` : ''}`),
        w.paused ? h('span', {class: 'chip busy'}, w.asking ? `Noch da? ${MAX_UNATTENDED} Vorschläge ohne Eingabe bestätigt – Leertaste geht weiter` : gaps && s.current ? 'Ränder anpassen, dann Leertaste' : 'angehalten') : '',
        h('span', {class: 'grow'}),
        h('div', {class: 'seg'}, rates.map(x => h('button', {class: w.rate === x ? 'on' : '', onclick: () => { w.setRate(x); walkOpt(gaps ? 'gapRate' : 'rate', x); }}, `${String(x).replace('.', ',')}×`))),
        btn('✕ Beenden', 'Beenden (Esc)', () => w.stop())),
      h('div', {class: 'row'},
        gaps ? btn('＋ Hier ist ein Ballwechsel', 'Verpassten Ballwechsel an dieser Stelle anlegen (N)', () => { const e = w.mark(); if (e) toast(e); }, 'ok') : '',
        !gaps ? btn('✓ Richtig', 'Ist ein Ballwechsel, weiter (K)', () => w.decide('accepted'), 'ok') : '',
        !gaps ? btn('✗ Falsch', 'Kein Ballwechsel, weiter (X)', () => w.decide('rejected'), 'bad') : '',
        !gaps ? btn('⏮', 'Vorheriger (←)', () => w.prev()) : '',
        btn(w.paused ? '▶ Weiter' : '⏸ Anhalten', 'Leertaste', () => w.togglePause(), 'primary'),
        btn('⏭', gaps ? 'Rest dieser Lücke überspringen (→)' : 'Nächster (→)', () => w.next()),
        h('span', {class: 'grow'}),
        !gaps ? h('label', {class: 'row small', title: 'Wenn an: ein Vorschlag, der ohne Einspruch bis zum Ende läuft, gilt als richtig'},
          h('input', {type: 'checkbox', checked: w.autoConfirm, onchange: e => { w.autoConfirm = e.target.checked; walkOpt('auto', w.autoConfirm); }}), 'Durchgelaufene bestätigen') : '',
        !gaps ? h('select', {title: 'Was durchgeschaut wird (gilt beim nächsten Start)', onchange: e => { walkOpt('which', e.target.value); toast('Gilt beim nächsten Start.'); }},
          [['pending', 'nur offene'], ['auto', 'offene + sicher übernommene'], ['all', 'alle']].map(([v, l]) => h('option', {value: v, selected: w.which === v}, l))) : ''));
  }

  function menu(x, y, hit) {
    walk?.interrupt();
    const t = hit.t, items = [];
    if (hit.kind === 'block' || hit.kind === 'edge') {
      if (!s.sel.includes(hit.id)) s.select(hit.id);
      const n = s.sel.length;
      items.push({label: n > 1 ? `✓ ${n} bestätigen` : '✓ Ist ein Ballwechsel', key: 'K', run: () => decide('accepted')},
        {label: n > 1 ? `✗ ${n} verwerfen` : '✗ Kein Ballwechsel', key: 'X', run: () => decide('rejected')},
        {label: '★ Highlight an/aus', key: 'H', run: toggleStarSel}, '-',
        {label: `✂ Hier teilen (${fmt(t)})`, key: 'S', run: () => splitAt(t, hit.id)},
        n > 1 ? {label: `⊕ ${n} zusammenfügen`, key: 'M', run: mergeSel} : {label: '⊕ Mit nächstem zusammenfügen', key: 'M', disabled: !ops.nextOf(s.rallies, hit.id), run: mergeSel},
        {label: '▶ Ab hier abspielen', run: () => player.seek(t) || video.play()},
        '-', {label: n > 1 ? `🗑 ${n} löschen` : '🗑 Löschen', key: 'Entf', run: removeSel});
    } else if (hit.kind === 'cut' || hit.kind === 'cutedge') {
      items.push({label: '✂ Ausschnitt entfernen (wieder verwenden)', run: () => s.change('Ausschnitt entfernt', d => { d.cuts = ops.removeCut(d.cuts, hit.index); })});
    } else {
      items.push({label: `＋ Neuer Ballwechsel hier (${fmt(t)})`, key: 'N', run: () => quickAdd(t)},
        {label: '▶ Ab hier abspielen', run: () => { player.seek(t); video.play(); }}, '-',
        {label: '✂ Anfang bis hier ausschneiden', run: () => drawn(0, t, true)},
        {label: '✂ Ab hier bis Ende ausschneiden', run: () => drawn(t, player.duration, true)},
        {label: '✂ Bereich ausschneiden (ziehen) …', run: () => setCutMode(true)});
    }
    app.menu(x, y, items);
  }

  // ---- inputs ---------------------------------------------------------------------------------------------
  minLenIn.addEventListener('change', () => { const v = parseFloat(minLenIn.value); if (!isNaN(v)) { pref.set('min_len', v); redetect(`Mindestlänge ${String(v).replace('.', ',')} s angewendet:`); } });
  strictIn.addEventListener('change', async () => {
    const v = parseInt(strictIn.value, 10);
    try {
      await s.redetect(null, {strictness: v});
      const c = ops.counts(s.rallies);
      toast(`Trennschärfe ${v > 0 ? '+' : ''}${v}${v === 0 ? ' (Standard)' : ''}: ${c.pending} offene Vorschläge.`, {kind: 'ok', action: {label: 'Rückgängig', run: undo}});
    } catch (e) { toast(e.message, {kind: 'err'}); }
  });
  endPadIn.addEventListener('change', async () => {
    const v = parseFloat(endPadIn.value);
    if (isNaN(v)) return;
    try {
      await s.redetect(null, {end_pad: Math.min(3, Math.max(0, v))});
      toast(`Nachlauf ${String(v).replace('.', ',')} s auf die offenen Vorschläge angewendet.`, {kind: 'ok', action: {label: 'Rückgängig', run: undo}});
    } catch (e) { toast(e.message, {kind: 'err'}); }
  });
  quickLenIn.addEventListener('change', () => { const v = parseFloat(quickLenIn.value); if (!isNaN(v) && v > 0) pref.set('quick_len', v); });

  function onKey(e) {
    if (e.target.closest?.('input, select, textarea') || !$('#help').hidden) return;
    const k = e.key, ctrl = e.ctrlKey || e.metaKey;
    if (ctrl && (k === 'z' || k === 'Z')) { e.shiftKey ? redo() : undo(); }
    else if (ctrl && (k === 'y' || k === 'Y')) redo();
    else if (ctrl || e.altKey) return;
    else if (walk?.active && ['k', 'K', 'x', 'X', ' ', 'ArrowRight', 'ArrowLeft', 'n', 'N', 'Escape'].includes(k)) {
      if (k === ' ') walk.togglePause();
      else if (k === 'Escape') walk.stop();
      else if (k === 'ArrowRight') walk.next();
      else if (k === 'ArrowLeft') walk.prev();
      else if (walk.mode === 'rallies' && (k === 'k' || k === 'K')) walk.decide('accepted');
      else if (walk.mode === 'rallies' && (k === 'x' || k === 'X')) walk.decide('rejected');
      else if (walk.mode === 'gaps' && (k === 'n' || k === 'N')) { const err = walk.mark(); if (err) toast(err); }
      else return;
    }
    else if (k === ' ') player.toggle();
    else if (k === 'ArrowLeft') player.skip(e.shiftKey ? -5 : -1);
    else if (k === 'ArrowRight') player.skip(e.shiftKey ? 5 : 1);
    else if (k === ',') player.step(-1);
    else if (k === '.') player.step(1);
    else if (k === 'ArrowUp') go(-1);
    else if (k === 'ArrowDown') go(1);
    else if (k === 'k' || k === 'K') decide('accepted');
    else if (k === 'x' || k === 'X') decide('rejected');
    else if (k === 's' || k === 'S') splitAt(player.t);
    else if (k === 'h' || k === 'H') toggleStarSel();
    else if (k === 'm' || k === 'M') mergeSel();
    else if (k === 'n' || k === 'N') quickAdd(player.t);
    else if (k === 'Delete' || k === 'Backspace') removeSel();
    else if (k === 'r' || k === 'R') { if (s.current) player.playClip(s.current); }
    else if (k === '+' || k === '=') tl.zoom(0.6, player.t);
    else if (k === '-') tl.zoom(1 / 0.6, player.t);
    else if (k === 'Escape') { if (cutMode) setCutMode(false); else return; }
    else if (k === '?') app.help();
    else return;
    e.preventDefault();
  }
  document.addEventListener('keydown', onKey);
  // nobody watching (other tab, minimised): a walk-through must not go on confirming by itself
  function onVisible() { if (document.hidden) walk?.interrupt(); }
  document.addEventListener('visibilitychange', onVisible);
  onUnload = e => { if (s.dirty || s.saving) { e.preventDefault(); e.returnValue = ''; } };
  onHide = () => s.flushOnClose();
  window.addEventListener('beforeunload', onUnload);
  window.addEventListener('pagehide', onHide);

  function cleanup() {
    dead = true; clearInterval(tick); walk?.stop();
    document.removeEventListener('keydown', onKey);
    document.removeEventListener('visibilitychange', onVisible);
    if (onUnload) window.removeEventListener('beforeunload', onUnload);
    if (onHide) window.removeEventListener('pagehide', onHide);
    s.close(); tl.destroy(); player.destroy();
  }
  return async () => { await s.flushAll(); cleanup(); };
}
