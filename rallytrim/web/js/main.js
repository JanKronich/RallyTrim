// App shell: navigation between the views, header (jobs, save state, version), menu, help.
import {$, api, h, pref, toast} from './util.js';
import {showIntro} from './views/intro.js';
import {setupDrop} from './drop.js';
import {activeJobs, onJobs, pct, startJobFeed} from './jobs.js';
import * as library from './views/library.js';
import * as review from './views/review.js';
import * as exporter from './views/export.js';
import * as settings from './views/settings.js';
import * as present from './views/present.js';
import * as trim from './views/trim.js';

const views = {videos: library, review, export: exporter, settings, present, trim};
let current = null; // {name, key, unmount}

export const app = {
  get lastKey() { return pref.get('last_video', null); },
  set lastKey(k) { pref.set('last_video', k); updateNav(); },
  go(hash) { if (location.hash === hash) route(); else location.hash = hash; },
  setSave(state, text) {
    const c = $('#savechip');
    c.hidden = !state;
    if (!state) return;
    c.className = 'chip ' + ({saved: 'ok', saving: 'busy', error: 'err'}[state] || '');
    c.textContent = {saved: 'Gespeichert ✓', saving: 'Speichern …', error: '⚠ Nicht gespeichert – ' + (text || '')}[state];
    c.title = state === 'error' ? 'Die App versucht es weiter. Nichts geht verloren, solange die Seite offen bleibt.' : 'Deine Prüfung wird automatisch gespeichert.';
  },
  menu: showMenu, closeMenu, help: showHelp, intro: showIntro,
};

// ---- routing: #/videos, #/review/<key>, #/export/<key>, #/settings ----
async function route() {
  const [, name = 'videos', key = null] = location.hash.split('/');
  const view = views[name] ? name : 'videos';
  const k = view === 'review' || view === 'export' || view === 'present' || view === 'trim' ? (key ? decodeURIComponent(key) : app.lastKey) : null;
  if (view !== 'videos' && view !== 'settings' && !k) { location.hash = '#/videos'; return; }
  if ((view === 'review' || view === 'export') && !key) { location.replace(`#/${view}/${encodeURIComponent(k)}`); return; }
  if (current && current.name === view && current.key === k) return;
  if (current?.unmount) await current.unmount();
  closeMenu(); $('#tip').hidden = true; app.setSave(null);
  const root = $('#view');
  root.replaceChildren();
  if (k) app.lastKey = k;
  current = {name: view, key: k};
  current.unmount = await views[view].mount(root, {key: k}, app);
  updateNav();
}

function updateNav() {
  const name = current?.name, k = app.lastKey;
  document.querySelectorAll('[data-nav]').forEach(a => {
    const n = a.dataset.nav;
    a.classList.toggle('active', n === name);
    if (n === 'review' || n === 'export') {
      a.href = k ? `#/${n}/${encodeURIComponent(k)}` : '#/videos';
      a.classList.toggle('disabled', !k);
      a.title = k ? '' : 'Zuerst ein Video wählen';
    }
  });
}

// ---- context menu ----
function showMenu(x, y, items) {
  const m = $('#menu');
  m.replaceChildren(...items.map(it => it === '-' ? h('hr') :
    h('button', {disabled: it.disabled, onclick: () => { closeMenu(); it.run(); }}, h('span', {}, it.label), it.key ? h('kbd', {}, it.key) : '')));
  m.hidden = false;
  const r = m.getBoundingClientRect();
  m.style.left = Math.min(x, innerWidth - r.width - 6) + 'px';
  m.style.top = Math.min(y, innerHeight - r.height - 6) + 'px';
}
function closeMenu() { $('#menu').hidden = true; }
document.addEventListener('pointerdown', e => { if (!e.target.closest('#menu')) closeMenu(); });
document.addEventListener('keydown', e => { if (e.key === 'Escape') { closeMenu(); $('#help').hidden = true; } }, true);

// ---- help ----
const KEYS = [
  ['Mit der Maus (Zeitleiste)', ''],
  ['Rand eines Blocks ziehen', 'Start/Ende verschieben – das Video zeigt dabei das Bild an dieser Stelle. Rastet an der Kurve ein (Alt = frei).'],
  ['Rand auf den Nachbarn ziehen', 'beide Ballwechsel zusammenfügen'],
  ['Auf freier Fläche ziehen', 'neuer Ballwechsel (mit Umschalt oder im Modus „Ausschneiden“: Bereich ausschneiden)'],
  ['Doppelklick in einen Block', 'an dieser Stelle teilen'],
  ['Doppelklick auf freie Fläche', 'neuer Ballwechsel mit Standardlänge'],
  ['Block anklicken / Strg+Klick', 'auswählen und abspielen / zur Auswahl hinzufügen'],
  ['Rechtsklick', 'alle Befehle für diese Stelle'],
  ['Mausrad / Strg+Mausrad', 'Zeitleiste verschieben / zoomen'],
  ['Übersicht (schmale Leiste)', 'Klick springt hin, blauen Rahmen ziehen verschiebt, Bereich ziehen zoomt hinein'],
  ['Tastatur', ''],
  ['H', 'Highlight (★) an/aus – für den „Best of“-Export'],
  ['K / X', 'Ballwechsel bestätigen / kein Ballwechsel (springt zum nächsten offenen)'],
  ['S / M', 'an der Abspielposition teilen / mit dem nächsten zusammenfügen'],
  ['N', 'neuer Ballwechsel an der Abspielposition'],
  ['Entf', 'Auswahl löschen'],
  ['Strg+Z / Strg+Y', 'rückgängig / wiederholen'],
  ['Leertaste', 'abspielen / anhalten'],
  ['← / →  (Umschalt: 5 s)', '1 s zurück / vor'],
  [', / .', 'ein Bild zurück / vor'],
  ['↑ / ↓', 'vorheriger / nächster Ballwechsel'],
  ['R', 'Ballwechsel nochmal abspielen'],
  ['+ / −', 'Zeitleiste zoomen'],
];
function showHelp() {
  const o = $('#help');
  o.replaceChildren(h('div', {class: 'card'},
    h('div', {class: 'row'}, h('h3', {style: {margin: 0}}, 'Bedienung'), h('span', {class: 'grow'}), h('button', {onclick: () => { o.hidden = true; }}, 'Schließen')),
    h('table', {}, KEYS.map(([k, v]) => v ? h('tr', {}, h('td', {}, h('b', {}, k)), h('td', {}, v)) : h('tr', {}, h('td', {colspan: 2, class: 'sect'}, k))))));
  o.hidden = false;
  o.onclick = e => { if (e.target === o) o.hidden = true; };
}
$('#helpbtn').onclick = showHelp;

// ---- background jobs chip ----
onJobs(() => {
  const act = activeJobs(), c = $('#jobchip');
  c.hidden = !act.length;
  if (!act.length) return;
  const run = act.find(j => j.state === 'running') || act[0];
  c.textContent = `⏳ ${run.label}: ${pct(run)}` + (act.length > 1 ? ` (+${act.length - 1})` : '');
  c.title = 'Läuft im Hintergrund:\n' + act.map(j => `• ${j.label}: ${pct(j)}${j.progress?.text ? ' – ' + j.progress.text : ''}`).join('\n');
});

// ---- version check: warns when this page or the running program is older than the code on disk ----
async function checkVersion() {
  const b = $('#banner'), P = window.PAGE;
  try {
    const v = await api('/api/version');
    if (!v.running) throw new Error('old');
    if (v.running !== P.build) { b.textContent = `Das Programm wurde aktualisiert (Version ${v.version}). Bitte die Seite neu laden (F5).`; b.hidden = false; }
    else if (v.outdated) { b.textContent = `Der Programmcode hat sich geändert (Build ${v.disk}), das Programm läuft noch mit Build ${v.running}. Schließe das Fenster von Start.bat und starte es neu.`; b.hidden = false; }
    else b.hidden = true;
  } catch (e) {
    b.textContent = P.build.startsWith('__')
      ? 'Achtung: Diese Seite ist neu, aber das Programm dahinter ist veraltet. Schließe ALLE Start.bat-Fenster und starte Start.bat neu.'
      : 'Keine Verbindung zum Programm. Läuft das Fenster von Start.bat noch?';
    b.hidden = false;
  }
}
if (window.PAGE.build.startsWith('__')) $('#ver').textContent = 'Version unbekannt';
checkVersion(); setInterval(checkVersion, 15000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) checkVersion(); });

window.addEventListener('hashchange', route);
window.addEventListener('unhandledrejection', e => toast('Fehler: ' + (e.reason?.message || e.reason), {kind: 'err', ms: 8000}));
startJobFeed();
setupDrop(app);
route();
if (!pref.get('intro_seen', false)) showIntro(app);
