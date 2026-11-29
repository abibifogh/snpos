/** Suspense: a bar count's surplus parked until it is traced. Made-up names. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { parkable, parkCandidates, suspenseWords, traceProblem, suspenseId, isSuspenseId } from '../suspense.ts';
import { openIn, saleLocation, purchaseLocation } from '../locations.ts';
import type { SurplusCheck } from '../suspense.ts';

const check = (over: Partial<SurplusCheck> = {}): SurplusCheck => ({
  $id: 'k1', $createdAt: '2026-11-10T23:00:00Z', shift_id: 's1', phase: 'close', module: 'bar',
  ingredient_id: 'club', variance_qty: 6, applied: true, checked_by: 'u-kojo', ...over,
});

test('only a bar shift count that found more, and moved the shelf, parks a surplus', () => {
  assert.ok(parkable(check()));
  assert.ok(parkable(check({ module: null })), "rows from before sides were recorded are the bar's");
  assert.ok(!parkable(check({ variance_qty: -2 })), 'a shortage is charged, not parked');
  assert.ok(!parkable(check({ variance_qty: 0 })));
  assert.ok(!parkable(check({ module: 'kitchen' })));
  assert.ok(!parkable(check({ shift_id: 'store:back' })), "a store-room stocktake is not the bar's count");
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
  assert.match(traceProblem({ qty: 2, waiting: -6, how: 'store' }) ?? '', /store room/);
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
