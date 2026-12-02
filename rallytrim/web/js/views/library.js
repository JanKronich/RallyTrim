// View 1: the video library — every video as a card with picture, status and the next step.
import {api, enc, fmtLong, h, JSONPOST, pref, toast} from '../util.js';
import {onJobs, pct} from '../jobs.js';
import {removeVideo, resetVideo} from './videoactions.js';

export async function mount(root, params, app) {
  let videos = [], filter = pref.get('lib_filter', 'all'), dead = false;
  const grid = h('div', {class: 'grid'});
  const counts = h('span', {class: 'dim small'});
  const filterBtns = {};
  const seg = h('div', {class: 'seg'}, [['all', 'Alle'], ['open', 'Noch zu prüfen'], ['done', 'Fertig']].map(([k, label]) =>
    filterBtns[k] = h('button', {onclick: () => { filter = k; pref.set('lib_filter', k); render(); }}, label)));

  root.append(h('div', {class: 'page'},
    h('h2', {}, 'Videos'),
    h('div', {class: 'dim'}, 'Wähle ein Video zum Prüfen. Videos oder Ordner kannst du auch ins Fenster ziehen. Neue Videos werden im Hintergrund erkannt.'),
    h('div', {class: 'toolbar'},
      h('button', {class: 'primary big', onclick: addVideo}, '＋ Video öffnen'),
      h('button', {class: 'big', onclick: addFolder, title: 'Alle Videos eines Ordners hinzufügen und im Hintergrund erkennen'}, '📁 Ordner hinzufügen'),
      h('span', {class: 'grow'}), counts, seg),
    grid));

  async function load() {
    videos = await api('/api/videos');
    if (dead) return;
    render();
    for (const v of videos) if (!v.thumbs) api(`/api/thumbs/${enc(v.id)}`); // pictures are made in the background
  }

  function status(v, job) {
    if (job && (job.state === 'running' || job.state === 'queued')) return {text: `Wird erkannt … ${pct(job)}`, cls: 'busy'};
    if (v.total == null) return {text: 'Noch nicht erkannt – öffnen startet die Erkennung', cls: ''};
    if (v.fully) return {text: `Fertig geprüft · ${v.accepted} Ballwechsel` + (v.exported ? ' · exportiert' : ''), cls: 'done'};
    if (v.pending === 0 && v.total) return {text: `Alle ${v.total} entschieden · ${v.accepted} Ballwechsel`, cls: 'done'};
    return {text: `${v.reviewed} von ${v.total} geprüft · ${v.pending} offen`, cls: ''};
  }

  function posterStyle(v) {
    const m = v.thumbs, p = v.poster;
    if (!m || !p) return {};
    // the card picture is one tile of a thumbnail sheet, scaled to the card width
    return {
      backgroundImage: `url(/thumbs/${enc(v.id)}/sheet_${String(p.sheet).padStart(3, '0')}.jpg)`,
      backgroundSize: `${m.cols * 100}% ${m.rows * 100}%`,
      backgroundPosition: `${m.cols > 1 ? p.col / (m.cols - 1) * 100 : 0}% ${m.rows > 1 ? p.row / (m.rows - 1) * 100 : 0}%`,
    };
  }

  let jobsNow = new Map();
  function render() {
    const shown = videos.filter(v => filter === 'all' || (filter === 'done' ? (v.fully || (v.total && !v.pending)) : !(v.fully || (v.total && !v.pending))));
    Object.entries(filterBtns).forEach(([k, b]) => b.classList.toggle('on', k === filter));
    counts.textContent = `${videos.length} Videos`;
    if (!videos.length) {
      grid.replaceChildren(h('div', {class: 'empty', style: {gridColumn: '1 / -1'}},
        h('div', {style: {fontSize: '40px'}}, '🎬'), h('p', {}, 'Noch keine Videos. Öffne ein Video oder einen ganzen Ordner.'),
        h('button', {class: 'primary big', onclick: addVideo}, '＋ Video öffnen')));
      return;
    }
    grid.replaceChildren(...shown.map(v => {
      const job = jobsNow.get(`detect:${v.id}`), st = status(v, job);
      const decided = v.total ? v.reviewed / v.total : 0, open = () => app.go(`#/review/${enc(v.id)}`);
      const rejected = v.reviewed - v.accepted;
      return h('div', {class: 'card'},
        h('div', {class: 'poster', style: posterStyle(v), onclick: open, title: 'Prüfen'},
          v.thumbs ? '' : h('div', {class: 'ph'}, '🎾'),
          v.duration ? h('span', {class: 'dur'}, fmtLong(v.duration)) : ''),
        h('div', {class: 'body'},
          h('div', {class: 'name', title: v.path}, v.name),
          h('div', {class: 'dim small'}, v.folder),
          v.total ? h('div', {class: 'bar', title: `${v.accepted} bestätigt · ${rejected} verworfen · ${v.pending} offen`},
            h('i', {class: 'a', style: {width: `${v.accepted / v.total * 100}%`}}), h('i', {class: 'r', style: {width: `${rejected / v.total * 100}%`}})) : '',
          job && job.state === 'running' ? h('div', {class: 'bar'}, h('i', {class: 'p', style: {width: `${(job.progress?.frac || 0) * 100}%`}})) : '',
          h('div', {class: `status ${st.cls}`}, st.text),
          h('div', {class: 'actions'},
            h('button', {class: decided < 1 && !v.fully ? 'primary' : '', onclick: open}, decided < 1 && !v.fully ? 'Prüfen' : 'Ansehen'),
            h('button', {onclick: () => app.go(`#/export/${enc(v.id)}`), disabled: !v.total}, 'Exportieren'),
            h('span', {class: 'grow'}),
            h('button', {class: 'icon', title: 'Mehr: neu einlesen, aus der Liste entfernen', onclick: e => moreMenu(e, v)}, '⋯'))));
    }));
  }

  async function addVideo() {
    const t = toast('Dateiauswahl ist geöffnet (evtl. hinter dem Browser) …', {ms: 0});
    const r = await api('/api/add-video', {method: 'POST'});
    t.remove();
    if (r.ok) app.go(`#/review/${enc(r.id)}`);
  }
  async function addFolder() {
    const t = toast('Ordnerauswahl ist geöffnet (evtl. hinter dem Browser) …', {ms: 0});
    const r = await api('/api/batch', JSONPOST({min_len: pref.get('min_len', 3)}));
    t.remove();
    if (!r.ok) return toast(r.msg || 'Abgebrochen.');
    toast(`${r.total} Videos gefunden, ${r.todo} werden im Hintergrund erkannt.`, {kind: 'ok'});
    load();
  }
  function moreMenu(e, v) {
    const r = e.currentTarget.getBoundingClientRect();
    app.menu(r.left, r.bottom + 4, [
      {label: '📺 Vorführen', disabled: !v.total, run: () => app.go(`#/present/${enc(v.id)}`)},
      '-',
      {label: '↻ Komplett neu einlesen …', run: async () => { if (await resetVideo(v)) load(); }},
      '-',
      {label: '✕ Aus der Liste entfernen …', run: async () => { if (await removeVideo(v)) load(); }},
    ]);
  }

  let reloadT = null;
  const off = onJobs((job, all) => {
    jobsNow = all;
    if (job && (job.name.startsWith('detect:') || job.name.startsWith('thumbs:')) && (job.state === 'done' || job.state === 'error')) {
      clearTimeout(reloadT); reloadT = setTimeout(load, 500);
    } else if (job && job.name.startsWith('detect:')) render();
  });
  window.addEventListener('videos-added', load);
  await load();
  return () => { window.removeEventListener('videos-added', load); dead = true; off(); clearTimeout(reloadT); };
}
