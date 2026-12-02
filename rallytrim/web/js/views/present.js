// Presentation mode: show the rallies one after another in full screen (e.g. at training), straight from the video.
import {Player} from '../player.js';
import {playlist} from '../ops.js';
import {api, enc, h, pref, toast} from '../util.js';

const RATES = [1, 0.5, 0.25];

export async function mount(root, {key}, app) {
  const rev = await api(`/api/review/${enc(key)}`);
  const back = () => app.go(`#/review/${enc(key)}`);
  if (rev.state !== 'ready') {
    root.append(h('div', {class: 'page'}, h('p', {}, 'Für dieses Video gibt es noch keine Ballwechsel.'), h('button', {class: 'primary', onclick: back}, 'Zum Prüfen')));
    return;
  }
  let onlyStars = false, list = playlist(rev.rallies, rev.cuts, false), i = 0;
  if (!list.length) {
    root.append(h('div', {class: 'page'}, h('p', {}, 'Keine Ballwechsel zum Vorführen.'), h('button', {class: 'primary', onclick: back}, 'Zum Prüfen')));
    return;
  }
  let auto = pref.get('present_auto', true), repeat = false, rate = 1;

  const video = h('video', {preload: 'auto', playsinline: true});
  const badge = h('div', {class: 'badge-n'});
  const strip = h('div', {class: 'strip'});
  const btn = (label, title, onclick, cls = '') => h('button', {title, onclick, class: cls}, label);
  const playBtn = btn('⏸', 'Abspielen / Anhalten (Leertaste)', () => toggle(), 'primary');
  const rateBtn = btn('1×', 'Zeitlupe (S)', () => slower());
  const repeatBtn = btn('🔁 Wiederholen', 'Diesen Ballwechsel in Schleife (L)', () => { repeat = !repeat; sync(); });
  const autoBtn = btn('⏭ Automatisch weiter', 'Nach jedem Ballwechsel von selbst zum nächsten (A)', () => { auto = !auto; pref.set('present_auto', auto); sync(); });
  const starBtn = btn('★ Nur Highlights', 'Nur die markierten zeigen (H)', () => highlights());
  const page = h('div', {class: 'present'},
    h('div', {class: 'screen'}, video, badge),
    h('div', {class: 'controls'},
      btn('⏮ Zurück', 'Voriger Ballwechsel (←)', () => step(-1)),
      btn('↺ Nochmal', 'Diesen Ballwechsel von vorn (R)', () => show(i)),
      playBtn,
      btn('Weiter ⏭', 'Nächster Ballwechsel (→)', () => step(1)),
      rateBtn, repeatBtn, autoBtn, starBtn,
      btn('⛶ Vollbild', 'Vollbild (F)', () => fullscreen()),
      btn('✕ Beenden', 'Beenden (Esc)', back)),
    strip);
  root.append(page);

  const player = new Player(video);
  player.setLoop(false);
  video.src = `/video/${enc(key)}`;
  video.addEventListener('click', () => toggle());

  function sync() {
    badge.textContent = `${i + 1} / ${list.length}${list[i].star ? '  ★' : ''}${rate < 1 ? `  · ${String(rate).replace('.', ',')}×` : ''}`;
    rateBtn.textContent = `${String(rate).replace('.', ',')}×`;
    repeatBtn.classList.toggle('on', repeat);
    autoBtn.classList.toggle('on', auto && !repeat);
    starBtn.classList.toggle('on', onlyStars);
    if (strip.children.length !== list.length) strip.replaceChildren(...list.map((r, k) => h('i', {class: r.star ? 'star' : '', title: `Ballwechsel ${k + 1}`, onclick: () => show(k)})));
    [...strip.children].forEach((el, k) => el.classList.toggle('cur', k === i));
  }
  function show(k) {
    i = Math.max(0, Math.min(list.length - 1, k));
    const r = list[i];
    player.setRate(rate);
    player.playRange(r.start, r.end, ended);
    sync();
  }
  function ended() {
    if (repeat) return show(i);
    if (auto && i < list.length - 1) return show(i + 1);
    if (auto) toast('Das war der letzte Ballwechsel.', {ms: 2500});
  }
  function step(d) { show(i + d); }
  function toggle() {
    if (!video.paused) video.pause();
    else if (video.currentTime >= list[i].end - 0.1) show(i);
    else player.playRange(video.currentTime, list[i].end, ended);
  }
  function slower() { rate = RATES[(RATES.indexOf(rate) + 1) % RATES.length]; player.setRate(rate); sync(); }
  function highlights() {
    const next = playlist(rev.rallies, rev.cuts, !onlyStars);
    if (!next.length) return toast('Noch keine Highlights markiert (beim Prüfen mit H).');
    onlyStars = !onlyStars; list = next; strip.replaceChildren(); show(0);
  }
  function fullscreen() {
    if (document.fullscreenElement) document.exitFullscreen();
    else page.requestFullscreen?.().catch(() => toast('Vollbild geht hier nicht.'));
  }
  function onKey(e) {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    if (k === ' ') toggle();
    else if (k === 'ArrowRight' || k === 'PageDown') step(1);       // PageDown/PageUp: presentation remotes
    else if (k === 'ArrowLeft' || k === 'PageUp') step(video.currentTime - list[i].start > 1.5 ? 0 : -1);
    else if (k === 'r') show(i);
    else if (k === 's') slower();
    else if (k === 'l') { repeat = !repeat; sync(); }
    else if (k === 'a') { auto = !auto; pref.set('present_auto', auto); sync(); }
    else if (k === 'h') highlights();
    else if (k === 'f') fullscreen();
    else if (k === ',') { video.pause(); player.skip(-1 / 30); }
    else if (k === '.') { video.pause(); player.skip(1 / 30); }
    else if (k === 'Escape') { if (!document.fullscreenElement) back(); }
    else return;
    e.preventDefault();
    e.stopPropagation();
  }
  document.addEventListener('keydown', onKey);
  const tick = setInterval(() => { playBtn.textContent = video.paused ? '▶' : '⏸'; }, 150);
  const start = () => show(0);
  if (video.readyState >= 1) start(); else video.addEventListener('loadedmetadata', start, {once: true});

  return () => {
    clearInterval(tick);
    document.removeEventListener('keydown', onKey);
    if (document.fullscreenElement) document.exitFullscreen();
    player.destroy();
  };
}
