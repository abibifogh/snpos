/** Suspense: every count's surplus parked until it is traced. Made-up names. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { parkable, parkableLater, parkCandidates, suspenseWords, traceProblem, suspenseId, isSuspenseId, suspenseWaits, suspenseTodoWords, lastMonthKey } from '../suspense.ts';
import { suspenseSince } from '../../../../functions/notify/src/follow-ups.js';
import { openIn, saleLocation, purchaseLocation } from '../locations.ts';
import type { SurplusCheck } from '../suspense.ts';

const check = (over: Partial<SurplusCheck> = {}): SurplusCheck => ({
  $id: 'k1', $createdAt: '2026-11-10T23:00:00Z', shift_id: 's1', phase: 'close', module: 'bar',
  ingredient_id: 'club', variance_qty: 6, applied: true, checked_by: 'u-kojo', ...over,
});

test('every count that found more, and moved the shelf, parks a surplus', () => {
  assert.ok(parkable(check()));
  assert.ok(parkable(check({ module: null })), "rows from before sides were recorded are the bar's");
  assert.ok(!parkable(check({ variance_qty: -2 })), 'a shortage is charged, not parked');
  assert.ok(!parkable(check({ variance_qty: 0 })));
  assert.ok(parkable(check({ module: 'kitchen' })), "the kitchen's count too");
  assert.ok(parkable(check({ shift_id: 'store:back' })), "and a store room's");
  assert.ok(!parkable(check({ module: 'craft' })), "the shop's goods are the makers', counted against their deliveries");
  assert.ok(!parkableLater(check({ shift_id: 'store:back' })), 'after the fact, only the bar shift counts, as that pass was asked');
  assert.ok(!parkableLater(check({ module: 'kitchen' })));
  assert.ok(!parkable(check({ applied: false })), 'held for approval: parked when it is agreed');
  assert.ok(!parkable(check({ undone_at: '2026-11-11' })));
  assert.equal(suspenseId('bar'), 'suspense_bar');
  assert.ok(isSuspenseId('suspense_bar') && !isSuspenseId('bar'));
});

test('a month after the fact: what is not parked yet, leaving out what the store room has counted since', () => {
  const checks = [
    check({ $id: 'a', ingredient_id: 'club', variance_qty: 6, $createdAt: '2026-11-10T23:00:00Z' }),
    check({ $id: 'b', ingredient_id: 'gin', variance_qty: 1, $createdAt: '2026-11-12T23:00:00Z' }),
    check({ $id: 'c', ingredient_id: 'tonic', variance_qty: 4, $createdAt: '2026-11-20T23:00:00Z' }),
    check({ $id: 'd', ingredient_id: 'club', variance_qty: 2, $createdAt: '2026-12-01T23:00:00Z' }),
    check({ $id: 'e', ingredient_id: 'malt', variance_qty: -3, $createdAt: '2026-11-21T23:00:00Z' }),
  ];
  const store = [
    { ingredient_id: 'gin', shift_id: 'store:back', $createdAt: '2026-11-15T10:00:00Z', variance_qty: -1, applied: true },
    { ingredient_id: 'club', shift_id: 'store:back', $createdAt: '2026-11-05T10:00:00Z', variance_qty: -2, applied: true },
  ];
  const nov = { from: '2026-11-01T00:00:00Z', to: '2026-11-30T23:59:59Z' };
  const got = parkCandidates(checks, new Set(['c']), store, nov);
  assert.deepEqual(got.map((c) => [c.checkId, c.qty, c.include]), [['a', 6, true], ['b', 1, false]]);
  assert.equal(got[1].storeCountedAt, '2026-11-15T10:00:00Z', 'the store room was counted after: its figure is right already');
  assert.equal(got[0].storeCountedAt, undefined, 'a store count BEFORE the surplus does not cover it');
});

test('tracing is checked, and Suspense reads in words', () => {
  assert.match(traceProblem({ qty: 0, waiting: -6, how: 'store', storeId: 'back' }) ?? '', /how much/);
  assert.match(traceProblem({ qty: 7, waiting: -6, how: 'store', storeId: 'back' }) ?? '', /Only 6/);
  assert.match(traceProblem({ qty: 2, waiting: -6, how: 'store' }) ?? '', /where it came from/);
  assert.match(traceProblem({ qty: 2, waiting: -6, how: 'counted' }) ?? '', /where it came from/);
  assert.equal(traceProblem({ qty: 2, waiting: -6, how: 'counted', storeId: 'back' }), null, 'no reason needed: the count is the reason');
  assert.match(traceProblem({ qty: 2, waiting: -6, how: 'found', note: '' }) ?? '', /why/);
  assert.equal(traceProblem({ qty: 6, waiting: -6, how: 'store', storeId: 'back' }), null);
  assert.equal(suspenseWords(-6, 'bottle'), '6 bottle to trace');
  assert.equal(suspenseWords(2), '2 traced more than was found');
});

test('Suspense is never sold from, delivered into, or offered as a place', () => {
  const places = [
    { $id: 'suspense_bar', name: 'Suspense', kind: 'suspense' as const, module: 'bar', sort: -1 },
    { $id: 'back', name: 'Store room', kind: 'store' as const, module: 'bar' },
    { $id: 'bar', name: 'Bar', kind: 'counter' as const, module: 'bar' },
  ];
  assert.deepEqual(openIn(places, 'bar').map((p) => p.$id), ['bar', 'back']);
  assert.equal(saleLocation(places, 'bar')?.$id, 'bar');
  assert.equal(purchaseLocation(places, 'bar')?.$id, 'back');
  assert.equal(saleLocation([places[0]], 'bar'), null, 'with only Suspense, there is nowhere to sell from');
});

const mv = (at: string, ingredient_id: string, qty_delta: number, over: Record<string, string> = {}) => ({
  $createdAt: at, ingredient_id, qty_delta, ...over,
});

test('since when each item has waited, from the movements alone', () => {
  const moves = [
    mv('2026-11-01T22:00:00Z', 'club', -6, { ref_type: 'count_surplus', created_by: 'u-kojo', shift_id: 's1', to_location_id: 'bar' }),
    mv('2026-11-02T10:00:00Z', 'club', 6, { type: 'transfer', to_location_id: 'back' }),
    mv('2026-11-05T22:00:00Z', 'club', -2, { ref_type: 'count_surplus', created_by: 'u-ama', shift_id: 's2', to_location_id: 'bar' }),
    mv('2026-11-06T22:00:00Z', 'club', -1, { ref_type: 'count_surplus', created_by: 'u-esi', shift_id: '', to_location_id: 'back' }),
    mv('2026-11-03T22:00:00Z', 'gin', -1, { ref_type: 'count_surplus' }),
    mv('2026-11-04T10:00:00Z', 'gin', 3, { type: 'transfer' }),
  ];
  const got = suspenseWaits(moves);
  const club = got.find((w) => w.ingredientId === 'club');
  assert.deepEqual(
    { level: club?.level, since: club?.since, parks: club?.parks, by: club?.lastBy, place: club?.lastPlace },
    { level: -3, since: '2026-11-05T22:00:00Z', parks: 2, by: 'u-esi', place: 'back' },
    'traced back to nothing on the 2nd, so it has waited since the 5th, not the 1st',
  );
  const gin = got.find((w) => w.ingredientId === 'gin');
  assert.deepEqual([gin?.level, gin?.since], [2, '2026-11-04T10:00:00Z'], 'over-traced: waiting since it crossed nothing');
  // The server raises the follow-ups from the same arithmetic.
  assert.deepEqual(
    suspenseSince(moves).map((w: { ingredient_id: string; level: number; since: string }) => [w.ingredient_id, w.level, w.since]),
    got.map((w) => [w.ingredientId, w.level, w.since]),
  );
});

test('a Suspense item on To do says where it was found and what to do', () => {
  const w = suspenseTodoWords({ name: 'Club soda', unit: 'bottle', level: -3, side: 'bar', parks: 2, place: 'Store room', shiftCode: undefined });
  assert.equal(w.title, 'Club soda: 3 bottle to trace');
  assert.match(w.detail, /Over on the Store room count \(and 1 earlier count\)/);
  assert.match(w.detail, /where it came from, or keep it as found stock/);
  assert.match(suspenseTodoWords({ name: 'Gin', unit: '', level: 2, side: 'kitchen', parks: 0 }).detail, /kitchen's Suspense/);
});

test('parking after the fact opens on last month, whatever the year', () => {
  assert.equal(lastMonthKey(new Date(2027, 0, 1, 9, 0)), '2026-12', 'January looks back into the year before');
  assert.equal(lastMonthKey(new Date(2027, 2, 31, 9, 0)), '2027-02', 'the 31st does not skip a short month');
  assert.equal(lastMonthKey(new Date(2026, 11, 15, 9, 0)), '2026-11');
  // And from the real clock: always the month before today's.
  const now = new Date();
  const back = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  assert.equal(lastMonthKey(), `${back.getFullYear()}-${String(back.getMonth() + 1).padStart(2, '0')}`);
});
