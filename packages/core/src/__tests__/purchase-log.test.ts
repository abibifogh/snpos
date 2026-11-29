/** The purchases log: every delivery, with its supplier and who took it in. Made-up names. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { purchaseEntries, filterPurchases, purchaseTotals, purchasesCsv, supplierFromNote, NO_SUPPLIER } from '../purchase-log.ts';
import type { PurchaseMove } from '../purchase-log.ts';

const names = {
  item: (id: string) => ({ club: { name: 'Club Beer 330ml', unit: 'bottle' }, gin: { name: 'Gin 75cl', unit: 'bottle' } } as Record<string, { name: string; unit: string }>)[id] ?? { name: '?', unit: '' },
  place: (id: string) => ({ store: 'Bar store room', bar: 'Bar' } as Record<string, string>)[id] ?? 'Nowhere recorded',
  supplier: (id: string) => ({ acc: 'Accra Brewery' } as Record<string, string>)[id],
};
const buy = (id: string, at: string, ing: string, qty: number, cost: number, by: string, spend = '', note = ''): PurchaseMove => ({
  $id: id, $createdAt: at, ingredient_id: ing, type: 'purchase', qty_delta: qty, unit_cost: cost,
  location_id: 'store', ref_type: spend ? 'expense' : 'opening', ref_id: spend, created_by: by, note,
});

const moves = [
  buy('p1', '2026-11-02T10:00:00Z', 'club', 48, 750, 'u-kojo', 'e1', 'Bought from Accra Brewery'),
  buy('p2', '2026-11-20T10:00:00Z', 'club', 24, 800, 'u-abena', 'e2', 'Bought from Makola'),
  buy('p3', '2026-11-20T10:00:00Z', 'gin', 6, 9_000, 'u-abena', 'e2', 'Bought from Makola'),
  buy('p4', '2026-11-25T10:00:00Z', 'gin', 2, 9_500, 'u-ama', '', 'Opening balance'),
  { $id: 's1', $createdAt: '2026-11-21T10:00:00Z', ingredient_id: 'club', type: 'sale_depletion', qty_delta: -1, location_id: 'bar' },
];
const spends = [
  { $id: 'e1', supplier_id: 'acc', payee: 'ACCRA BREW' },
  { $id: 'e2', payee: 'Makola Wholesale' },
];

test('each delivery line is a row, with the supplier from the spend, then its payee, then the note', () => {
  const rows = purchaseEntries(moves, spends, names);
  assert.equal(rows.length, 4, 'sales are not purchases');
  const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
  assert.equal(byId.p1.supplier, 'Accra Brewery', 'the supplier on the spend wins');
  assert.equal(byId.p2.supplier, 'Makola Wholesale', 'then what was typed as the payee');
  assert.equal(byId.p4.supplier, NO_SUPPLIER);
  assert.equal(byId.p4.note, 'Opening balance');
  assert.equal(byId.p1.note, undefined, '"Bought from" is the supplier, not a note');
  assert.equal(byId.p1.total, 36_000);
  assert.equal(byId.p1.place, 'Bar store room');
  assert.equal(byId.p1.by, 'u-kojo');
  assert.equal(supplierFromNote('Bought from  Kaneshie Market '), 'Kaneshie Market');
});

test('filters, per-product and per-supplier totals, and the spreadsheet', () => {
  const rows = purchaseEntries(moves, spends, names);
  const nov = { from: '2026-11-01T00:00:00Z', to: '2026-11-30T23:59:59Z' };
  assert.equal(filterPurchases(rows, { ...nov, item: 'club' }).length, 2);
  assert.equal(filterPurchases(rows, { ...nov, supplier: 'Makola Wholesale' }).length, 2);
  assert.equal(filterPurchases(rows, { ...nov, by: 'u-abena' }).length, 2);
  assert.equal(filterPurchases(rows, { from: '2026-11-15T00:00:00Z', to: '2026-11-22T00:00:00Z' }).length, 2);
  const t = purchaseTotals(filterPurchases(rows, nov));
  assert.equal(t.value, 36_000 + 19_200 + 54_000 + 19_000);
  const club = t.byItem.find((b) => b.ingredientId === 'club')!;
  assert.deepEqual([club.qty, club.value, club.average, club.last], [72, 55_200, 767, 800]);
  const gin = t.byItem.find((b) => b.ingredientId === 'gin')!;
  assert.equal(gin.last, 9_500, 'the latest price paid');
  assert.deepEqual(t.bySupplier.map((s) => [s.supplier, s.lines]), [['Makola Wholesale', 2], ['Accra Brewery', 1], [NO_SUPPLIER, 1]]);
  const csv = purchasesCsv(rows, (id) => (id === 'u-kojo' ? 'Kojo' : '=x'));
  assert.ok(csv.startsWith('﻿When,Item,Quantity'));
  assert.match(csv, /Club Beer 330ml,48,bottle,7\.50,360\.00,Accra Brewery,Bar store room,Kojo,/);
  assert.match(csv, /'=x/);
});
