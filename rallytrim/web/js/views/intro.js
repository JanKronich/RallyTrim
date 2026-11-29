// A short introduction, shown once on the first start (and again via "Kurze Einführung" in the settings).
import {$, api, h, pref} from '../util.js';

export async function showIntro(app) {
  const o = $('#help');
  const close = () => { o.hidden = true; pref.set('intro_seen', true); };
  const health = h('div', {class: 'small', style: {marginTop: '8px'}});
  o.replaceChildren(h('div', {class: 'card intro'},
    h('h3', {style: {marginTop: 0}}, '🎾 Willkommen beim RallyTrim'),
    h('div', {class: 'dim'}, 'So geht es in drei Schritten:'),
    h('ol', {},
      h('li', {}, h('b', {}, 'Video öffnen. '), 'Unter „Videos“ ein Video oder einen ganzen Ordner wählen. Die Ballwechsel werden im Hintergrund erkannt.'),
      h('li', {}, h('b', {}, 'Prüfen und korrigieren – mit der Maus auf der Zeitleiste. '),
        'Rand eines Blocks ziehen = Start/Ende ändern · auf freier Fläche ziehen = neuer Ballwechsel · Doppelklick = teilen · Rechtsklick = alle Befehle. ',
        'Mit ✓ / ✗ (Tasten K / X) entscheidest du, „Durchschauen“ spielt alle Vorschläge ab. Alles lässt sich mit Strg+Z zurücknehmen. ',
        'Mit ★ (H) markierst du Highlights.'),
      h('li', {}, h('b', {}, 'Exportieren. '), 'Einzelne Clips und/oder ein Zusammenschnitt – wahlweise nur die Highlights („Best of“).')),
    h('div', {class: 'dim small'}, 'Je genauer du die ersten Ballwechsel eines Videos zuschneidest, desto besser werden die Vorschläge für den Rest: Die Erkennung lernt dabei mit. ',
      'Die Taste ? zeigt jederzeit alle Mausaktionen und Kürzel.'),
    health,
    h('div', {class: 'row', style: {marginTop: '16px', justifyContent: 'flex-end'}},
      h('button', {onclick: () => { close(); app.help(); }}, 'Alle Kürzel ansehen'),
      h('button', {class: 'primary', onclick: close}, 'Los geht’s'))));
  o.hidden = false;
  o.onclick = e => { if (e.target === o) close(); };
  // a problem with the setup is better told right away than found out later
  const r = await api('/api/health');
  const bad = (r.items || []).filter(i => i.level !== 'ok' && i.id !== 'model');
  if (bad.length) health.replaceChildren(h('b', {style: {color: 'var(--warn)'}}, 'Hinweis zur Einrichtung:'),
    ...bad.map(i => h('div', {}, `${i.level === 'error' ? '✗' : '!'} ${i.title}${i.detail ? ' – ' + i.detail : ''}`)));
}
