/**
 * The purchases log: every delivery put into stock, from what was written as
 * it arrived.
 *
 * A delivery is a `purchase` movement, written by Receive stock against the
 * spend that paid for it (ref_type 'expense'). The movement knows the item,
 * the quantity, the price per unit, the place it was put down in and who
 * received it; the spend knows the supplier. Both are read, nothing is
 * worked out that was not written down at the time.
 *
 * Pure. Imports nothing at runtime. Reading is in purchase-log-store.ts.
 */

/** A movement row, as far as the log needs one. */
export interface PurchaseMove {
  $id: string;
  $createdAt?: string;
  ingredient_id: string;
  type?: string;
  qty_delta: number;
  unit_cost?: number;
  location_id?: string;
  ref_type?: string;
  ref_id?: string;
  created_by?: string;
  note?: string;
}

/** The spend behind a delivery, as far as the log needs one. */
export interface PurchaseSpend {
  $id: string;
  payee?: string | null;
  supplier_id?: string | null;
  purchase_order_id?: string | null;
}

export interface PurchaseEntry {
  id: string;
  at: string;
  ingredientId: string;
  item: string;
  unit: string;
  qty: number;
  unitCost: number;
  total: number;
  placeId: string;
  place: string;
  /** Who it was bought from: the supplier on the spend, its payee, or the note. */
  supplier: string;
  supplierId?: string;
  /** Who received it, as an id. The screen turns it into a name. */
  by?: string;
  note?: string;
  spendId?: string;
}

export interface PurchaseNames {
  item: (id: string) => { name: string; unit: string };
  place: (id: string) => string;
  supplier: (id: string) => string | undefined;
}

/** "Bought from Makola Wholesale" → "Makola Wholesale", the way Receive stock notes it. */
export function supplierFromNote(note?: string | null): string | undefined {
  const m = /^Bought from (.+)$/.exec((note ?? '').trim());
  return m ? m[1].trim() : undefined;
}

export const NO_SUPPLIER = 'Not recorded';

/** One row per delivery line, newest first. */
export function purchaseEntries(moves: PurchaseMove[], spends: PurchaseSpend[], names: PurchaseNames): PurchaseEntry[] {
  const spendOf = new Map(spends.map((s) => [s.$id, s]));
  return moves
    .filter((m) => m.type === 'purchase' && Number(m.qty_delta) > 0)
    .map((m) => {
      const qty = Number(m.qty_delta);
      const unitCost = Math.round(Number(m.unit_cost ?? 0));
      const item = names.item(m.ingredient_id);
      const spend = m.ref_type === 'expense' && m.ref_id ? spendOf.get(m.ref_id) : undefined;
      const named = spend?.supplier_id ? names.supplier(spend.supplier_id) : undefined;
      return {
        id: m.$id,
        at: m.$createdAt ?? '',
        ingredientId: m.ingredient_id,
        item: item.name,
        unit: item.unit,
        qty,
        unitCost,
        total: Math.round(qty * unitCost),
        placeId: m.location_id ?? '',
        place: names.place(m.location_id ?? ''),
        supplier: named || spend?.payee?.trim() || supplierFromNote(m.note) || NO_SUPPLIER,
        supplierId: spend?.supplier_id || undefined,
        by: m.created_by || undefined,
        note: m.note && !supplierFromNote(m.note) ? m.note : undefined,
        spendId: spend?.$id,
      };
    })
    .sort((a, b) => b.at.localeCompare(a.at));
}

export interface PurchaseFilter {
  from: string; // ISO
  to: string; // ISO
  item?: string;
  /** A supplier's name, as the rows show it. */
  supplier?: string;
  place?: string;
  by?: string;
}

export function filterPurchases(rows: PurchaseEntry[], f: PurchaseFilter): PurchaseEntry[] {
  return rows
    .filter((e) => e.at >= f.from && e.at <= f.to)
    .filter((e) => !f.item || e.ingredientId === f.item)
    .filter((e) => !f.supplier || e.supplier === f.supplier)
    .filter((e) => !f.place || e.placeId === f.place)
    .filter((e) => !f.by || e.by === f.by);
}

export interface PurchaseTotals {
  lines: number;
  value: number;
  /** Per product: how much came in, what it cost, and the average paid per unit. */
  byItem: { ingredientId: string; item: string; unit: string; qty: number; value: number; average: number; last: number }[];
  /** Per supplier: what was spent with them and on how many deliveries. */
  bySupplier: { supplier: string; value: number; lines: number }[];
}

export function purchaseTotals(rows: PurchaseEntry[]): PurchaseTotals {
  const items = new Map<string, PurchaseTotals['byItem'][number] & { lastAt: string }>();
  const suppliers = new Map<string, PurchaseTotals['bySupplier'][number]>();
  for (const e of rows) {
    const it = items.get(e.ingredientId) ?? { ingredientId: e.ingredientId, item: e.item, unit: e.unit, qty: 0, value: 0, average: 0, last: 0, lastAt: '' };
    it.qty += e.qty;
    it.value += e.total;
    if (e.at >= it.lastAt) { it.lastAt = e.at; it.last = e.unitCost; }
    items.set(e.ingredientId, it);
    const s = suppliers.get(e.supplier) ?? { supplier: e.supplier, value: 0, lines: 0 };
    s.value += e.total;
    s.lines += 1;
    suppliers.set(e.supplier, s);
  }
  return {
    lines: rows.length,
    value: rows.reduce((a, e) => a + e.total, 0),
    byItem: [...items.values()]
      .map(({ lastAt: _lastAt, ...i }) => ({ ...i, average: i.qty > 0 ? Math.round(i.value / i.qty) : 0 }))
      .sort((a, b) => b.value - a.value || a.item.localeCompare(b.item)),
    bySupplier: [...suppliers.values()].sort((a, b) => b.value - a.value || a.supplier.localeCompare(b.supplier)),
  };
}

const plainQty = (n: number): string =>
  Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');

/**
 * The rows as a spreadsheet, the way the screen shows them. Quoted, and
 * anything that would start a formula is prefixed so a name stays a name.
 */
export function purchasesCsv(rows: PurchaseEntry[], nameOf: (id?: string) => string, decimals = 2): string {
  const cell = (v: unknown): string => {
    let s = String(v ?? '');
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const amt = (n: number) => (n / 10 ** decimals).toFixed(decimals);
  const head = ['When', 'Item', 'Quantity', 'Unit', 'Per unit', 'Total', 'Supplier', 'Put in', 'Received by', 'Note'];
  const body = rows.map((e) => [
    e.at, e.item, plainQty(e.qty), e.unit, amt(e.unitCost), amt(e.total), e.supplier, e.place, nameOf(e.by), e.note ?? '',
  ]);
  return `﻿${[head, ...body].map((r) => r.map(cell).join(',')).join('\r\n')}\r\n`;
}
