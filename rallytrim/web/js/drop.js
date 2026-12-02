// Drag & drop of videos and folders onto the window. A browser does not reveal where a dropped file lives, so the
// video is copied into the program's Videos/ folder - unless the app already knows a video with that name and size.
import {api, enc, h, JSONPOST, pref, toast} from './util.js';

const VIDEO = /\.(mp4|mov|mkv|m4v)$/i;
const hasFiles = e => [...(e.dataTransfer?.types || [])].includes('Files');

/** All video files of a dropped item list: [{file, folder}] - folders are searched through. */
async function collect(dt) {
  const entries = [...dt.items].map(i => i.webkitGetAsEntry?.()).filter(Boolean);
  if (!entries.length) return [...dt.files].filter(f => VIDEO.test(f.name)).map(file => ({file, folder: ''}));
  const out = [];
  async function walk(entry, folder) {
    if (entry.isFile) {
      if (VIDEO.test(entry.name)) out.push({file: await new Promise((ok, fail) => entry.file(ok, fail)), folder});
      return;
    }
    const reader = entry.createReader();
    for (;;) { // a directory is delivered in batches
      const batch = await new Promise((ok, fail) => reader.readEntries(ok, fail));
      if (!batch.length) return;
      for (const e of batch) if (e.name !== 'output') await walk(e, folder || entry.name);
    }
  }
  const files = [];
  for (const e of entries) {
    // files that were dropped as files keep working even if the entry API cannot read them
    try { await walk(e, ''); } catch (err) { files.push(e.name); }
  }
  if (files.length) toast(`Nicht lesbar: ${files.join(', ')}`, {kind: 'err'});
  if (!out.length) return [...dt.files].filter(f => VIDEO.test(f.name)).map(file => ({file, folder: ''}));
  return out;
}

function send(file, folder, onProgress, signal) {
  return new Promise(resolve => {
    const x = new XMLHttpRequest();
    x.open('PUT', `/api/upload?name=${enc(file.name)}&folder=${enc(folder)}&min_len=${enc(pref.get('min_len', 3))}`);
    x.upload.onprogress = e => e.lengthComputable && onProgress(e.loaded / e.total);
    x.onload = () => { try { resolve(JSON.parse(x.responseText)); } catch (e) { resolve({ok: false, msg: `Fehler ${x.status}`}); } };
    x.onerror = () => resolve({ok: false, msg: 'Keine Verbindung zum Programm.'});
    x.onabort = () => resolve({ok: false, aborted: true});
    signal.addEventListener('abort', () => x.abort());
    x.send(file);
  });
}

export function setupDrop(app) {
  let depth = 0, zone = null, busy = false;
  const showZone = () => {
    if (zone) return;
    zone = h('div', {class: 'dropzone'}, h('div', {style: {fontSize: '44px'}}, '⬇'), h('b', {}, 'Videos oder Ordner hier ablegen'),
      h('div', {class: 'dim small'}, 'Sie werden in den Ordner „Videos“ des Programms kopiert. Ohne Kopie: „＋ Video öffnen“.'));
    document.body.append(zone);
  };
  const hideZone = () => { depth = 0; zone?.remove(); zone = null; };

  window.addEventListener('dragenter', e => { if (!hasFiles(e)) return; e.preventDefault(); depth++; showZone(); });
  window.addEventListener('dragover', e => { if (!hasFiles(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; });
  window.addEventListener('dragleave', e => { if (hasFiles(e) && --depth <= 0) hideZone(); });
  window.addEventListener('drop', async e => {
    if (!hasFiles(e)) return;
    e.preventDefault(); // otherwise the browser would open the video instead
    hideZone();
    const found = await collect(e.dataTransfer);
    if (!found.length) return toast('Darin ist kein Video (mp4, mov, mkv, m4v).', {kind: 'err'});
    if (busy) return toast('Es wird schon kopiert – bitte kurz warten.');
    await add(found);
  });

  async function add(found) {
    busy = true;
    const abort = new AbortController();
    const label = h('div', {class: 'small'}), bar = h('i', {class: 'p', style: {width: '0%'}});
    const box = h('div', {class: 'uploadbox'}, label, h('div', {class: 'bar'}, bar),
      h('button', {class: 'link', onclick: () => abort.abort()}, 'Abbrechen'));
    const warn = ev => { ev.preventDefault(); ev.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    document.body.append(box);
    const ids = [];
    let copied = 0, known = 0;
    try {
      for (const [i, {file, folder}] of found.entries()) {
        if (abort.signal.aborted) break;
        label.textContent = `${found.length > 1 ? `${i + 1}/${found.length} · ` : ''}${file.name}`;
        bar.style.width = '0%';
        let r = await api('/api/upload/check', JSONPOST({name: file.name, size: file.size}));
        if (r.ok && r.id) known++;
        else if (r.ok) {
          r = await send(file, folder, f => { bar.style.width = `${f * 100}%`; }, abort.signal);
          if (r.ok) copied++;
        }
        if (r.ok) ids.push(r.id);
        else if (!r.aborted) toast(`${file.name}: ${r.msg || 'ging nicht'}`, {kind: 'err', ms: 10000});
      }
    } finally {
      busy = false; box.remove(); window.removeEventListener('beforeunload', warn);
    }
    if (!ids.length) return;
    window.dispatchEvent(new Event('videos-added'));
    const parts = [copied ? `${copied} kopiert` : '', known ? `${known} schon vorhanden (nicht erneut kopiert)` : ''].filter(Boolean);
    toast(`${ids.length === 1 ? 'Video' : `${ids.length} Videos`} hinzugefügt: ${parts.join(', ')}.`,
      {kind: 'ok', ms: 8000, action: ids.length === 1 ? {label: 'Prüfen', run: () => app.go(`#/review/${enc(ids[0])}`)} : null});
  }
}
