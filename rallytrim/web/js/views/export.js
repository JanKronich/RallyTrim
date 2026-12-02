// View 3: export the Ballwechsel of one video — what, in which quality, then download.
import {api, enc, fmtLong, h, JSONPOST, pref, secs, toast} from '../util.js';
import {waitJob} from '../jobs.js';

const QUALITY = [
  ['original', 'Original', 'Beste Qualität, große Dateien'],
  ['compact', 'Kompakt', 'Gleiche Auflösung, etwa ein Drittel der Größe'],
  ['small', 'Klein (720p)', 'Reicht für Handy und Tablet'],
  ['size', 'Zum Verschicken', 'Zusammenschnitt bleibt unter einer Größe in MB'],
];

export async function mount(root, {key}, app) {
  let dead = false;
  const saved = [].concat(pref.get('exp_qualities', pref.get('exp_quality', 'original'))).filter(q => QUALITY.some(([k]) => k === q));
  const o = {include: pref.get('exp_include', 'all'), qualities: saved.length ? saved : ['original'], max_mb: pref.get('exp_maxmb', 180),
    individual: pref.get('exp_individual', true), compilation: pref.get('exp_compilation', true)};
  const [vids, rev] = await Promise.all([api('/api/videos'), api(`/api/review/${enc(key)}`)]);
  const v = Array.isArray(vids) ? vids.find(x => x.id === key) : null;
  if (!v) { root.append(h('div', {class: 'page'}, h('p', {}, 'Dieses Video gibt es nicht mehr in der Liste.'))); return; }
  const page = h('div', {class: 'page', style: {maxWidth: '980px'}});
  root.append(page);
  if (rev.state !== 'ready') {
    page.append(h('h2', {}, v.name), h('p', {class: 'dim'}, 'Für dieses Video gibt es noch keine erkannten Ballwechsel.'),
      h('button', {class: 'primary', onclick: () => app.go(`#/review/${enc(key)}`)}, 'Zum Prüfen'));
    return;
  }
  const rallies = rev.rallies || [], cuts = rev.cuts || [];
  const inCut = (a, b) => cuts.reduce((s, c) => s + Math.max(0, Math.min(b, c.end) - Math.max(a, c.start)), 0);
  const pick = () => rallies.filter(r => o.include === 'all' ? r.status !== 'rejected' : o.include === 'starred' ? (r.star && r.status !== 'rejected') : r.status === 'accepted');
  const n = st => rallies.filter(r => r.status === st).length;
  const nStar = () => rallies.filter(r => r.star && r.status !== 'rejected').length;

  const statBox = h('div', {class: 'stat'});
  const sizeBox = h('div', {class: 'dim small', style: {marginTop: '8px'}});
  let estTimer = null, estNo = 0;
  const mbText = mb => mb >= 1000 ? `${(mb / 1024).toFixed(1).replace('.', ',')} GB` : `${Math.max(1, Math.round(mb))} MB`;
  function estimate() {
    clearTimeout(estTimer);
    const no = ++estNo;
    if (!pick().length || !(o.individual || o.compilation)) { sizeBox.textContent = ''; return; }
    sizeBox.textContent = 'Dateigröße wird geschätzt …';
    estTimer = setTimeout(async () => {
      const chosen = ordered(), parts = [];
      let clips = null;
      for (const q of chosen) { // one after the other: each measurement is a few short encodes
        const r = await api(`/api/estimate/${enc(key)}`, JSONPOST({include: o.include, quality: q, max_mb: o.max_mb}));
        if (dead || no !== estNo) return;
        if (!r.ok) { sizeBox.textContent = r.msg || ''; return; }
        const name = chosen.length > 1 ? `Zusammenschnitt „${QUALITY.find(([k]) => k === q)[1]}“` : 'Zusammenschnitt';
        if (o.compilation) parts.push(r.limited ? `${name} höchstens ${mbText(o.max_mb)}` : `${name} etwa ${mbText(r.compilation_mb)}`);
        if (clips == null) clips = r.mb; // the clips are written once, in the best quality chosen
      }
      if (o.individual) parts.push(`Einzelclips zusammen etwa ${mbText(clips)}`);
      sizeBox.textContent = `Geschätzte Größe: ${parts.join(' · ')} (aus kurzen Proben; meist auf etwa 20 % genau)`;
    }, 300);
  }
  const exportBtn = h('button', {class: 'primary big', onclick: run}, '⬇ Exportieren');
  const prog = h('div', {class: 'progress', hidden: true}, h('i', {style: {width: '0%'}}));
  const progText = h('div', {class: 'dim small'});
  const result = h('div');
  const choice = (group, value, label, sub) => h('button', {class: 'choice' + (o[group] === value ? ' on' : ''), onclick: () => { o[group] = value; save(); draw(); }},
    h('b', {}, label), h('span', {class: 'dim small'}, sub));
  const ordered = () => QUALITY.map(([k]) => k).filter(k => o.qualities.includes(k));
  const qualityCard = (value, label, sub) => h('button', {class: 'choice' + (o.qualities.includes(value) ? ' on' : ''), 'aria-pressed': String(o.qualities.includes(value)), onclick: () => {
    const on = o.qualities.includes(value);
    if (on && o.qualities.length === 1) return toast('Mindestens eine Qualität muss gewählt sein.', {ms: 2000});
    o.qualities = on ? o.qualities.filter(q => q !== value) : [...o.qualities, value];
    save(); draw();
  }}, h('b', {}, `${o.qualities.includes(value) ? '☑' : '☐'} ${label}`), h('span', {class: 'dim small'}, sub));
  const maxIn = h('input', {type: 'number', min: 5, max: 5000, step: 5, value: o.max_mb, style: {width: '90px'}, onchange: () => { o.max_mb = parseFloat(maxIn.value) || 180; save(); estimate(); }});
  const box = (name, label) => h('label', {class: 'row'}, h('input', {type: 'checkbox', checked: o[name], onchange: e => { o[name] = e.target.checked; save(); draw(); }}), label);
  const save = () => { pref.set('exp_include', o.include); pref.set('exp_qualities', o.qualities); pref.set('exp_maxmb', o.max_mb); pref.set('exp_individual', o.individual); pref.set('exp_compilation', o.compilation); };
  const body = h('div');
  page.append(h('div', {class: 'row'}, h('h2', {}, 'Exportieren'), h('span', {class: 'dim'}, v.name), h('span', {class: 'grow'}),
    h('button', {title: 'Optional: Anfang und Ende jedes Ballwechsels vorher genau zuschneiden', onclick: () => app.go(`#/trim/${enc(key)}`)}, '✂ Feinschnitt (optional)'),
    h('button', {title: 'Die Ballwechsel direkt hier im Vollbild zeigen, ohne Export', onclick: () => app.go(`#/present/${enc(key)}`)}, '📺 Vorführen'),
    h('button', {onclick: () => app.go(`#/review/${enc(key)}`)}, '← Zurück zum Prüfen')), body);

  function draw() {
    const sel = pick(), total = sel.reduce((s, r) => s + (r.end - r.start) - inCut(r.start, r.end), 0);
    statBox.replaceChildren(
      h('div', {}, h('b', {}, sel.length), h('span', {class: 'dim small'}, 'Ballwechsel')),
      h('div', {}, h('b', {}, fmtLong(total) || secs(total)), h('span', {class: 'dim small'}, 'Gesamtlänge')),
      h('div', {}, h('b', {}, sel.filter(r => r.status === 'pending').length), h('span', {class: 'dim small'}, 'davon noch offen')));
    exportBtn.disabled = !sel.length || !(o.individual || o.compilation);
    body.replaceChildren(
      h('div', {class: 'panel'}, h('h3', {}, 'Was wird exportiert?'),
        h('div', {class: 'cards'},
          choice('include', 'all', 'Alle außer verworfene', `${n('accepted')} bestätigte + ${n('pending')} offene`),
          choice('include', 'accepted', 'Nur bestätigte', `${n('accepted')} Ballwechsel`),
          choice('include', 'starred', '★ Nur Highlights (Best of)', nStar() ? `${nStar()} markierte Ballwechsel` : 'Noch keine markiert – beim Prüfen mit H oder ★')),
        h('div', {style: {marginTop: '12px'}}, statBox),
        o.include === 'starred' ? h('div', {class: 'dim small', style: {marginTop: '8px'}}, 'Ein neuer Export ersetzt den vorherigen Export dieses Videos im Exportordner. Willst du beide behalten, lade den ersten vorher herunter.') : '',
        n('pending') && o.include === 'all' ? h('div', {class: 'dim small', style: {marginTop: '8px'}}, 'Noch offene Vorschläge werden mit exportiert. Was kein Ballwechsel ist, vorher beim Prüfen mit ✗ verwerfen.') : ''),
      h('div', {class: 'panel'}, h('h3', {}, 'Qualität (auch mehrere gleichzeitig)'),
        h('div', {class: 'cards'}, QUALITY.map(([k, l, sub]) => qualityCard(k, l, sub))),
        o.qualities.length > 1 ? h('div', {class: 'dim small', style: {marginTop: '8px'}}, 'Je Qualität entsteht ein eigener Zusammenschnitt. Die Einzelclips gibt es einmal, in der besten gewählten Qualität.') : '',
        o.qualities.includes('size') ? h('div', {class: 'row', style: {marginTop: '10px'}}, 'Zusammenschnitt höchstens', maxIn, 'MB',
          h('span', {class: 'dim small'}, 'Ist er schon kleiner, bleibt er in Originalqualität. Einzelclips bleiben in Originalqualität.')) : ''),
      h('div', {class: 'panel'}, h('h3', {}, 'Ausgabe'),
        h('div', {class: 'row', style: {gap: '22px'}}, box('compilation', 'Zusammenschnitt (ein Video mit allen Ballwechseln)'), box('individual', 'Einzelclips (eine Datei pro Ballwechsel)'))),
      h('div', {class: 'row'}, exportBtn, h('div', {class: 'grow'}, prog, progText)),
      sizeBox,
      result);
    estimate();
  }

  async function run() {
    const r = await api(`/api/export/${enc(key)}`, JSONPOST({include: o.include, qualities: ordered(), max_mb: o.max_mb, individual: o.individual, compilation: o.compilation}));
    if (!r.ok) return toast(r.msg || 'Export ging nicht.', {kind: 'err'});
    exportBtn.disabled = true; prog.hidden = false;
    const j = await waitJob(`export:${key}`, j => {
      prog.firstChild.style.width = `${(j.progress?.frac || 0) * 100}%`;
      progText.textContent = j.state === 'queued' ? 'Export wartet …' : (j.progress?.text || 'Export läuft …');
    });
    if (dead) return;
    exportBtn.disabled = false; prog.hidden = true; progText.textContent = '';
    if (j.state === 'done') { toast('Export fertig: ' + j.msg, {kind: 'ok', ms: 8000}); showFiles(); }
    else toast('Fehler beim Export: ' + j.msg, {kind: 'err', ms: 0});
  }

  async function showFiles() {
    const files = await api(`/api/export-files/${enc(key)}`);
    if (dead || !Array.isArray(files) || !files.length) { result.replaceChildren(); return; }
    const comps = files.filter(f => f.compilation), clips = files.filter(f => !f.compilation);
    const comp = comps.find(f => f.name.includes('_original_')) || comps[0];
    const kind = f => ({original: 'Original', kompakt: 'Kompakt', '720p': 'Klein (720p)', verschicken: 'Zum Verschicken'})[(/_(original|kompakt|720p|verschicken)_compilation\.mp4$/.exec(f.name) || [])[1]];
    result.replaceChildren(h('div', {class: 'panel'},
      h('div', {class: 'row'}, h('h3', {style: {margin: 0}}, `Fertig: ${clips.length} Einzelclips${comps.length ? ` + ${comps.length > 1 ? `${comps.length} Zusammenschnitte` : 'Zusammenschnitt'}` : ''}`), h('span', {class: 'grow'}),
        h('button', {onclick: async () => { const r = await api(`/api/open-export/${enc(key)}`, {method: 'POST'}); if (!r.ok) toast(r.msg); }}, '📂 Ordner öffnen')),
      comp ? h('video', {src: `/media/export/${enc(key)}/${enc(comp.name)}`, controls: true, preload: 'metadata', style: {width: '100%', maxHeight: '40vh', background: '#000', borderRadius: '8px', margin: '10px 0'}}) : '',
      h('div', {class: 'row', style: {marginBottom: '8px'}},
        comps.map(f => h('a', {class: 'btn primary', href: `/download/${enc(key)}/${enc(f.name)}`}, `⬇ ${kind(f) ? `Zusammenschnitt ${kind(f)}` : 'Zusammenschnitt'} (${f.mb} MB)`)),
        h('a', {class: 'btn primary', href: `/download-zip/${enc(key)}`}, `⬇ Alles als ZIP (${files.reduce((a, f) => a + f.mb, 0).toFixed(1)} MB)`)),
      comps.length ? h('div', {class: 'dim small', style: {marginBottom: '8px'}}, 'Der Zusammenschnitt hat Kapitelmarken: in VLC springst du mit „Nächstes/Vorheriges Kapitel“ von Ballwechsel zu Ballwechsel. Daneben liegt eine Zeitstempel-Liste (…_Kapitel.txt).') : '',
      clips.length ? h('div', {class: 'files'}, clips.map((f, i) => h('a', {href: `/download/${enc(key)}/${enc(f.name)}`, title: `${f.mb} MB`}, `⬇ Ballwechsel ${i + 1}`))) : ''));
  }

  draw(); showFiles();
  return () => { dead = true; clearTimeout(estTimer); };
}
