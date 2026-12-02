// Tests for the editing operations of the timeline. Run: node --test tests/js
import test from 'node:test';
import assert from 'node:assert/strict';
import * as ops from '../../rallytrim/web/js/ops.js';

const R = (id, start, end, status = 'pending') => ({id, start, end, status});
const base = () => [R('a', 10, 20), R('b', 30, 40, 'accepted'), R('c', 50, 55, 'rejected')];

test('create by dragging stops at the neighbours', () => {
  const {rallies, id} = ops.createRally(base(), [], 22, 35, {id: 'n'});
  assert.equal(id, 'n');
  const n = ops.byId(rallies, 'n');
  assert.deepEqual([n.start, n.end, n.status, n.source], [22, 30, 'accepted', 'manual']);
  assert.deepEqual(rallies.map(r => r.id), ['a', 'n', 'b', 'c']);
});

test('create backwards and inside a rally', () => {
  const back = ops.createRally(base(), [], 28, 24, {id: 'n'});
  assert.deepEqual([ops.byId(back.rallies, 'n').start, ops.byId(back.rallies, 'n').end], [24, 28]);
  assert.ok(ops.createRally(base(), [], 12, 25).error);
  assert.ok(ops.createRally(base(), [], 21, 21.2).error);
});

test('create respects cut ranges and the video end', () => {
  const cuts = [{start: 60, end: 70}];
  const {rallies} = ops.createRally(base(), cuts, 56, 65, {id: 'n'});
  assert.equal(ops.byId(rallies, 'n').end, 60);
  const end = ops.createRally(base(), [], 75, 90, {id: 'e', duration: 80});
  assert.equal(ops.byId(end.rallies, 'e').end, 80);
});

test('quick add uses the default length but stops at the next rally', () => {
  const {rallies, id} = ops.quickAdd(base(), [], 27, 5);
  assert.deepEqual([ops.byId(rallies, id).start, ops.byId(rallies, id).end], [27, 30]);
  assert.ok(ops.quickAdd(base(), [], 15, 5).error);
});

test('edge drag keeps a minimum length and reports a merge', () => {
  const rs = base();
  assert.deepEqual(ops.dragEdge(rs, 'a', 'end', 9), {t: 10.5, mergeId: null});
  assert.deepEqual(ops.dragEdge(rs, 'a', 'end', 31), {t: 31, mergeId: 'b'});
  assert.deepEqual(ops.dragEdge(rs, 'b', 'start', -5), {t: 0, mergeId: 'a'});
  assert.deepEqual(ops.dragEdge(rs, 'c', 'end', 999, 60), {t: 60, mergeId: null});
});

test('setEdge confirms an edited proposal and merges into a neighbour', () => {
  const moved = ops.setEdge(base(), 'a', 'start', 8);
  assert.deepEqual(moved[0], {id: 'a', start: 8, end: 20, status: 'accepted', edited: true});
  const merged = ops.setEdge(base(), 'a', 'end', 32);
  assert.equal(merged.length, 2);
  assert.deepEqual([merged[0].start, merged[0].end, merged[0].status], [10, 40, 'accepted']);
});

test('split and merge are inverse', () => {
  const s = ops.split(base(), 15);
  assert.deepEqual(s.rallies.slice(0, 2).map(r => [r.start, r.end, r.status]), [[10, 15, 'pending'], [15, 20, 'pending']]);
  assert.notEqual(s.ids[0], s.ids[1]);
  const m = ops.merge(s.rallies, s.ids);
  assert.deepEqual(m.rallies.map(r => [r.start, r.end]), [[10, 20], [30, 40], [50, 55]]);
  assert.ok(ops.split(base(), 10.2).error);
  assert.ok(ops.split(base(), 25).error);
});

test('merge swallows what lies between and keeps a confirmation', () => {
  const m = ops.merge(base(), ['a', 'c']);
  assert.deepEqual(m.rallies.map(r => [r.start, r.end, r.status]), [[10, 55, 'accepted']]);
  assert.ok(ops.merge(base(), ['a']).error);
  assert.equal(ops.nextOf(base(), 'a').id, 'b');
  assert.equal(ops.nextOf(base(), 'c'), null);
});

test('status, remove, counts', () => {
  const s = ops.setStatus(base(), ['a', 'c'], 'accepted');
  assert.deepEqual(ops.counts(s), {all: 3, pending: 0, accepted: 3, rejected: 0, starred: 0});
  assert.deepEqual(ops.remove(base(), ['b']).map(r => r.id), ['a', 'c']);
});

test('cuts merge and drop untouched proposals inside them', () => {
  const r = ops.addCut(base(), [{start: 0, end: 5}], 4, 25);
  assert.deepEqual(r.cuts, [{start: 0, end: 25}]);
  assert.deepEqual(r.rallies.map(x => x.id), ['b', 'c']);
  assert.equal(r.removed, 1);
  const keepDecided = ops.addCut(base(), [], 28, 45);
  assert.equal(keepDecided.rallies.length, 3); // b is confirmed: it stays, it only overlaps
  assert.equal(keepDecided.overlapping, 1);
  assert.deepEqual(ops.setCutEdge([{start: 0, end: 10}, {start: 20, end: 30}], 0, 'end', 25), [{start: 0, end: 30}]);
});

test('snap to probability crossings', () => {
  const p = [0, 0, 0, 1, 1, 1, 1, 0, 0, 0];
  const c = ops.crossings(p, 2, 0.5);
  assert.deepEqual(c, [1.5, 3.5]);
  assert.equal(ops.snap(1.6, c, 0.3), 1.5);
  assert.equal(ops.snap(2.4, c, 0.3), 2.4);
});

test('certainty, sure proposals and taking them over', () => {
  const rs = [
    {id: 'a', start: 0, end: 5, status: 'pending', source: 'model', margin: 0.3},
    {id: 'b', start: 6, end: 9, status: 'pending', source: 'model', margin: 0.15},
    {id: 'c', start: 10, end: 14, status: 'pending', source: 'model', margin: 0.05},
    {id: 'd', start: 15, end: 19, status: 'accepted', source: 'manual'},
  ];
  assert.deepEqual(rs.map(r => ops.certainty(r, 0.22)), ['sure', 'mid', 'low', null]);
  assert.deepEqual(ops.sureOnes(rs, 0.22).map(r => r.id), ['a']);
  const taken = ops.acceptAuto(rs, ['a']);
  assert.deepEqual([taken[0].status, taken[0].auto], ['accepted', true]);
  const looked = ops.setStatus(taken, ['a'], 'accepted');
  assert.equal(looked[0].auto, undefined); // your own decision clears the mark
});

test('gaps are what is neither a rally nor cut', () => {
  const g = ops.gaps(base(), [{start: 0, end: 4}], 70);
  assert.deepEqual(g.map(x => [x.start, x.end]), [[4, 10], [20, 30], [40, 50], [55, 70]]);
  assert.deepEqual(ops.gaps(base(), [], 56, 2).map(x => [x.start, x.end]), [[0, 10], [20, 30], [40, 50]]);
});

test('learning merges new proposals only behind the current point', () => {
  const rs = [R('a', 10, 20, 'accepted'), R('b', 25, 30), R('c', 40, 45), R('d', 50, 55, 'rejected')];
  const fresh = [{start: 24, end: 31}, {start: 41, end: 47}, {start: 60, end: 66}, {start: 52, end: 58}];
  const out = ops.mergeProposals(rs, fresh, 35);
  assert.deepEqual(out.map(r => [r.start, r.end, r.status]), [[10, 20, 'accepted'], [25, 30, 'pending'], [41, 47, 'pending'], [50, 55, 'rejected'], [60, 66, 'pending']]);
  assert.ok(out.every(r => r.id));
});

test('highlights: toggle, merge keeps them, counts', () => {
  let rs = [R('a', 10, 20, 'accepted'), R('b', 25, 30, 'pending'), R('c', 40, 45, 'rejected')];
  rs = ops.toggleStar(rs, ['a', 'c']);
  assert.deepEqual(rs.map(r => !!r.star), [true, false, true]);
  assert.equal(ops.counts(rs).starred, 1);                  // a rejected one is not a highlight
  assert.deepEqual(ops.toggleStar(rs, ['a', 'c']).map(r => !!r.star), [false, false, false]);   // all had it: off
  assert.deepEqual(ops.toggleStar(rs, ['a', 'b']).map(r => !!r.star), [true, true, true]);      // mixed: on for all
  const m = ops.merge(rs, ['a', 'b']).rallies;
  assert.equal(m.find(r => r.start === 10).star, true);
  const s = ops.split(rs, 15).rallies;
  assert.equal(s[0].star && s[1].star, true);               // both halves of a highlight stay highlights
});

test('presentation playlist: no rejected, cut ranges left out, highlights only', () => {
  const rs = [{...R('a', 10, 20, 'accepted'), star: true}, R('b', 25, 30, 'rejected'), R('c', 40, 50)];
  const list = ops.playlist(rs, [{start: 44, end: 46}], false);
  assert.deepEqual(list.map(r => [r.start, r.end]), [[10, 20], [40, 44], [46, 50]]);
  assert.deepEqual(ops.playlist(rs, [], true).map(r => r.start), [10]);
});

test('fine trim moves a border without touching the neighbours', () => {
  const rs = base();                                   // a 10-20, b 30-40, c 50-55
  const get = (l, id) => l.find(r => r.id === id);
  assert.equal(get(ops.trimEdge(rs, [], 'a', 'end', 20.3), 'a').end, 20.3);
  assert.equal(get(ops.trimEdge(rs, [], 'a', 'end', 99), 'a').end, 30);          // stops at the next one
  assert.equal(get(ops.trimEdge(rs, [], 'b', 'start', 5), 'b').start, 20);       // stops at the previous one
  assert.equal(get(ops.trimEdge(rs, [{start: 22, end: 26}], 'b', 'start', 0), 'b').start, 26);   // and at a cut range
  assert.equal(get(ops.trimEdge(rs, [], 'a', 'start', 99), 'a').start, 19.5);    // keeps the minimum length
  const moved = get(ops.trimEdge(rs, [], 'a', 'start', 11), 'a');
  assert.deepEqual([moved.edited, moved.status], [true, 'accepted']);
  assert.equal(ops.trimEdge(rs, [], 'a', 'end', 99).length, 3);                  // never merged
});
