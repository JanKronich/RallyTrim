// Actions on a whole video, shared by the library and the review view: read in anew, take off the list.
import {api, enc, h, JSONPOST, dialog, pref, toast} from '../util.js';

const p = text => h('p', {style: {margin: '0 0 8px'}}, text);

/** Read the video in completely anew. Returns true if it was started. */
export async function resetVideo(v) {
  const hasReview = v.total != null;
  const ok = await dialog({
    title: `„${v.name}“ komplett neu einlesen?`,
    body: [
      p('Die Bilder des Videos werden neu analysiert und die Ballwechsel von Grund auf neu erkannt. Das dauert wie beim ersten Mal.'),
      hasReview ? p(`Deine bisherige Prüfung (${v.total} Ballwechsel, davon ${v.reviewed} entschieden) wird dabei nicht mehr verwendet. Zur Sicherheit wird sie vorher kopiert nach labels/manual/_ersetzt – von dort lässt sie sich zurückholen.`) : '',
      p('Das Video selbst und schon exportierte Dateien bleiben unverändert.'),
    ],
    buttons: [{label: 'Abbrechen', value: false}, {label: 'Neu einlesen', value: true, kind: 'danger'}],
  });
  if (!ok) return false;
  const r = await api(`/api/library/reset/${enc(v.id)}`, JSONPOST({min_len: pref.get('min_len', 3)}));
  if (!r.ok) { toast(r.msg || 'Das ging nicht.', {kind: 'err'}); return false; }
  toast('Das Video wird neu eingelesen. Fortschritt steht oben rechts.', {kind: 'ok'});
  return true;
}

/** Take the video off the list. Returns 'hide' | 'purge' | null. */
export async function removeVideo(v) {
  const mode = await dialog({
    title: `„${v.name}“ aus der Liste entfernen`,
    body: [
      p('Die Videodatei und schon exportierte Dateien werden nie gelöscht.'),
      h('div', {style: {marginBottom: '8px'}}, h('b', {}, 'Nur ausblenden'), h('br'),
        h('span', {class: 'dim'}, 'Prüfung und Analyse bleiben erhalten. Wenn du das Video später wieder öffnest, ist alles wie vorher.')),
      h('div', {}, h('b', {}, 'Ausblenden und alles zurücksetzen'), h('br'),
        h('span', {class: 'dim'}, 'Die Prüfung wird gesichert (labels/manual/_ersetzt) und nicht mehr zum Lernen benutzt; Analyse und Vorschaubilder werden gelöscht. Wenn du das Video wieder hinzufügst, beginnt es ganz von vorn.')),
    ],
    buttons: [{label: 'Abbrechen', value: null}, {label: 'Nur ausblenden', value: 'hide', kind: 'primary'}, {label: 'Alles zurücksetzen', value: 'purge', kind: 'danger'}],
  });
  if (!mode) return null;
  const r = await api(`/api/library/remove/${enc(v.id)}`, JSONPOST({mode}));
  if (!r.ok) { toast(r.msg || 'Das ging nicht.', {kind: 'err'}); return null; }
  toast(mode === 'purge'
    ? `„${v.name}“ wurde zurückgesetzt und ausgeblendet. Über „Video öffnen“ lässt es sich ganz neu hinzufügen.`
    : `„${v.name}“ ausgeblendet. Über „Video öffnen“ kommt es mit Prüfung zurück.`, {kind: 'ok', ms: 8000});
  return mode;
}
