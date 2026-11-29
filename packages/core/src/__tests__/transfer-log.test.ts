/** The transfer log: every move between places, read from what was written. Made-up names. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { transferEntries, filterTransfers, transferTotals, transfersCsv, moveQtyWords } from '../transfer-log.ts';
import { transferMovements } from '../locations.ts';
import type { TransferMove } from '../transfer-log.ts';

const names = {
  item: (id: string) => ({ club: { name: 'Club Beer 330ml', unit: 'bottle' }, gin: { name: 'Gin 75cl', unit: 'bottle' } } as Record<string, { name: string; unit: string }>)[id] ?? { name: '?', unit: '' },
  place: (id: string) => ({ store: 'Store room', bar: 'Bar' } as Record<string, string>)[id] ?? '?',
};

/** A transfer written the way transferStock writes it: both halves. */
const moved = (id: string, at: string, ingredient: string, qty: number, by: string, from = 'store', to = 'bar', cost = 800): TransferMove[] =>
  transferMovements({ fromId: from, toId: to, ingredientId: ingredient, qty, unitCost: cost }).map((m, i) => ({
    $id: `${id}-${i}`, $createdAt: at, ingredient_id: ingredient, unit_cost: cost, created_by: by, note: i === 0 ? 'Friday restock' : '', ...m,
  }));

test('each transfer is one row, from where to where, by whom and when', () => {
  const rows = transferEntries([
    ...moved('t1', '2026-11-27T17:00:00Z', 'club', 24, 'u-kojo'),
    ...moved('t2', '2026-11-28T09:00:00Z', 'gin', 2, 'u-abena', 'bar', 'store', 9_000),
    { $id: 's', $createdAt: '2026-11-28T10:00:00Z', ingredient_id: 'club', type: 'sale_depletion', qty_delta: -1, location_id: 'bar' },
  ], names);
  assert.equal(rows.length, 2, 'one row per transfer, and sales are not transfers');
  assert.deepEqual(rows.map((r) => [r.item, r.qty, r.from, r.to, r.by]), [
    ['Gin 75cl', 2, 'Bar', 'Store room', 'u-abena'],
    ['Club Beer 330ml', 24, 'Store room', 'Bar', 'u-kojo'],
  ]);
  assert.equal(rows[1].value, 19_200);
  assert.equal(rows[1].note, 'Friday restock');
});

test('the log filters by days, either end, item and person, and totals what is shown', () => {
  const rows = transferEntries([
    ...moved('t1', '2026-11-27T17:00:00Z', 'club', 24, 'u-kojo'),
    ...moved('t2', '2026-11-28T09:00:00Z', 'club', 12, 'u-abena'),
    ...moved('t3', '2026-11-28T11:00:00Z', 'gin', 1.5, 'u-abena', 'store', 'bar', 9_000),
    ...moved('t4', '2026-11-10T11:00:00Z', 'gin', 3, 'u-abena'),
  ], names);
  const week = { from: '2026-11-23T00:00:00Z', to: '2026-11-29T23:59:59Z' };
  assert.equal(filterTransfers(rows, week).length, 3);
  assert.equal(filterTransfers(rows, { ...week, fromPlace: 'store', toPlace: 'bar' }).length, 3);
  assert.equal(filterTransfers(rows, { ...week, toPlace: 'store' }).length, 0);
  assert.equal(filterTransfers(rows, { ...week, item: 'gin' }).length, 1);
  assert.equal(filterTransfers(rows, { ...week, by: 'u-abena' }).length, 2);
  const t = transferTotals(filterTransfers(rows, week));
  assert.deepEqual([t.moves, t.items, t.value], [3, 2, 24 * 800 + 12 * 800 + 13_500]);
  assert.deepEqual(t.byItem.map((b) => [b.item, b.qty]), [['Club Beer 330ml', 36], ['Gin 75cl', 1.5]]);
  assert.equal(moveQtyWords(1.5), '1.5');
  assert.equal(moveQtyWords(24), '24');
  const csv = transfersCsv(filterTransfers(rows, week), (id) => (id === 'u-kojo' ? '=Kojo' : 'Abena'));
  assert.ok(csv.startsWith('﻿When,Item,Quantity'));
  assert.match(csv, /Club Beer 330ml,24,bottle,Store room,Bar,'=Kojo,192\.00,Friday restock/);
});
