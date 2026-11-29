// Settings: defaults for the detection, learning, help, version.
import {api, h, pref, toast} from '../util.js';
import {waitJob} from '../jobs.js';

export async function mount(root, params, app) {
  let dead = false;
  const num = (k, d, attrs) => h('input', {type: 'number', value: pref.get(k, d), style: {width: '80px'}, ...attrs,
    onchange: e => { const v = parseFloat(e.target.value); if (!isNaN(v)) { pref.set(k, v); toast('Gespeichert.', {ms: 1500}); } }});
  const trainBtn = h('button', {onclick: train}, 'Jetzt neu lernen');
  const toggle = (k, label, hint) => h('label', {class: 'row', style: {alignItems: 'flex-start', marginBottom: '8px'}},
    h('input', {type: 'checkbox', checked: pref.get(k, true), onchange: e => { pref.set(k, e.target.checked); toast('Gespeichert.', {ms: 1500}); }}),
    h('span', {}, h('b', {}, label), h('br'), h('span', {class: 'dim small'}, hint)));
  const trainMsg = h('div', {class: 'dim small'});
  const v = await api('/api/version');
  const checks = h('div', {}, h('span', {class: 'dim'}, 'Wird geprüft …'));
  root.append(h('div', {class: 'page', style: {maxWidth: '820px'}},
    h('h2', {}, 'Einstellungen'),
    h('div', {class: 'panel'}, h('h3', {}, 'Erkennung'),
      h('div', {class: 'row'}, 'Mindestlänge eines Ballwechsels', num('min_len', 3, {min: 0, max: 20, step: 0.5}), 's',
        h('span', {class: 'dim small'}, 'Kürzere Vorschläge werden weggelassen. Gilt für neue Erkennungen; beim Prüfen auch sofort für das offene Video.')),
      h('div', {class: 'row', style: {marginTop: '8px'}}, 'Länge für „＋ Neu hier“', num('quick_len', 5, {min: 1, max: 60, step: 0.5}), 's')),
    h('div', {class: 'panel'}, h('h3', {}, 'Dazulernen'),
      toggle('learn_live', 'Beim Prüfen mitlernen', 'Nach jeweils 8 Entscheidungen lernt die Erkennung aus diesem Video und verbessert die Vorschläge weiter hinten. Gemessen: deutlich mehr gefundene Ballwechsel in Hallen, die sie noch nicht kennt.'),
      toggle('learn_after_finish', 'Nach „Video fertig“ neu lernen', 'Die Erkennung lernt im Hintergrund aus dem fertigen Video; offene Vorschläge anderer Videos werden beim Öffnen aufgefrischt.'),
      h('div', {class: 'row', style: {marginTop: '10px'}}, trainBtn, trainMsg)),
    h('div', {class: 'panel'}, h('h3', {}, 'Systemprüfung'),
      checks, h('div', {style: {marginTop: '8px'}}, h('button', {onclick: runChecks}, '↻ Erneut prüfen'))),
    h('div', {class: 'panel'}, h('h3', {}, 'Hilfe'),
      h('div', {class: 'row'}, h('button', {onclick: () => app.intro(app)}, 'Kurze Einführung'), h('button', {onclick: () => app.help()}, 'Bedienung und Tastenkürzel'))),
    h('div', {class: 'panel'}, h('h3', {}, 'Version'),
      h('div', {}, `RallyTrim ${v.version || '?'} · Build ${v.running || '?'}`),
      h('div', {class: 'dim small'}, 'Prüfungen: labels/manual · Exporte: Exporte/<Videoname> · Vorschaubilder und Analysen: output/'))));

  async function runChecks() {
    const r = await api('/api/health');
    if (dead || !r.items) return;
    const mark = {ok: '✓', warn: '!', error: '✗'};
    checks.replaceChildren(...r.items.map(i => h('div', {class: `hcheck ${i.level}`}, h('span', {class: 'mark'}, mark[i.level]),
      h('div', {}, h('div', {}, i.title), i.detail ? h('div', {class: 'dim small'}, i.detail) : ''))));
  }
  runChecks();

  async function train() {
    trainBtn.disabled = true; trainMsg.textContent = 'Lernt … (kann beim ersten Mal einige Minuten dauern)';
    await api('/api/train', {method: 'POST'});
    const j = await waitJob('train', null, 2000);
    if (dead) return;
    trainBtn.disabled = false;
    trainMsg.textContent = j.state === 'done' ? 'Fertig: ' + j.msg : 'Fehler: ' + j.msg;
    toast(j.state === 'done' ? 'Neu gelernt. Offene Vorschläge werden beim Öffnen eines Videos aufgefrischt.' : 'Lernen fehlgeschlagen: ' + j.msg, {kind: j.state === 'done' ? 'ok' : 'err', ms: 8000});
  }
  return () => { dead = true; };
}
