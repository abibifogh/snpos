/**
 * The transfer log: every time stock was carried from one place to another.
 *
 * A transfer is saved as two movements written together, one leaving the
 * place it came from and one arriving where it went (see transferMovements in
 * locations.ts). The log reads the leaving half, which names both ends, so
 * each transfer is one row: what, how much, from where, to where, who and
 * when. Nothing is worked out that was not written down at the time.
 *
 * Pure. Imports nothing at runtime. Reading is in transfer-log-store.ts.
 */

/** A movement row, as far as the log needs one. */
export interface TransferMove {
  $id: string;
  $createdAt?: string;
  ingredient_id: string;
  type?: string;
  qty_delta: number;
  unit_cost?: number;
  location_id?: string;
  to_location_id?: string;
  created_by?: string;
  note?: string;
}

export interface TransferEntry {
  id: string;
  at: string;
  ingredientId: string;
  item: string;
  unit: string;
  qty: number;
  /** What it was worth at cost when it moved. */
  value: number;
  fromId: string;
  toId: string;
  from: string;
  to: string;
  /** Who moved it, as an id; the screen turns it into a name. */
  by?: string;
  note?: string;
}

export interface TransferNames {
  item: (id: string) => { name: string; unit: string };
  place: (id: string) => string;
}

/** One row per transfer, newest first. */
export function transferEntries(moves: TransferMove[], names: TransferNames): TransferEntry[] {
  return moves
    .filter((m) => m.type === 'transfer' && Number(m.qty_delta) < 0)
    .map((m) => {
      const qty = Math.abs(Number(m.qty_delta));
      const item = names.item(m.ingredient_id);
      return {
        id: m.$id,
        at: m.$createdAt ?? '',
        ingredientId: m.ingredient_id,
        item: item.name,
        unit: item.unit,
        qty,
        value: Math.round(qty * Number(m.unit_cost ?? 0)),
        fromId: m.location_id ?? '',
        toId: m.to_location_id ?? '',
        from: names.place(m.location_id ?? ''),
        to: names.place(m.to_location_id ?? ''),
        by: m.created_by || undefined,
        note: m.note || undefined,
      };
    })
    .sort((a, b) => b.at.localeCompare(a.at));
}

export interface TransferFilter {
  from: string; // ISO
  to: string; // ISO
  /** A place at either end, '' for anywhere. */
  place?: string;
  /** Only moves out of this place into that one. */
  fromPlace?: string;
  toPlace?: string;
  item?: string;
  by?: string;
}

export function filterTransfers(rows: TransferEntry[], f: TransferFilter): TransferEntry[] {
  return rows
    .filter((e) => e.at >= f.from && e.at <= f.to)
    .filter((e) => !f.place || e.fromId === f.place || e.toId === f.place)
    .filter((e) => !f.fromPlace || e.fromId === f.fromPlace)
    .filter((e) => !f.toPlace || e.toId === f.toPlace)
    .filter((e) => !f.item || e.ingredientId === f.item)
    .filter((e) => !f.by || e.by === f.by);
}

export interface TransferTotals {
  moves: number;
  items: number;
  value: number;
  /** Quantity per item, for "12 bottles of Club in all". */
  byItem: { item: string; unit: string; qty: number }[];
}

export function transferTotals(rows: TransferEntry[]): TransferTotals {
  const byItem = new Map<string, { item: string; unit: string; qty: number }>();
  for (const e of rows) {
    const at = byItem.get(e.ingredientId) ?? { item: e.item, unit: e.unit, qty: 0 };
    at.qty += e.qty;
    byItem.set(e.ingredientId, at);
  }
  return {
    moves: rows.length,
    items: byItem.size,
    value: rows.reduce((a, e) => a + e.value, 0),
    byItem: [...byItem.values()].sort((a, b) => b.qty - a.qty || a.item.localeCompare(b.item)),
  };
}

/** A quantity as people say it: whole numbers plain, parts to two places. */
export const moveQtyWords = (n: number): string =>
  Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');

/**
 * The rows as a spreadsheet, the way the screen shows them. Quoted, and
 * anything that would start a formula is prefixed so a name stays a name.
 */
export function transfersCsv(rows: TransferEntry[], nameOf: (id?: string) => string, decimals = 2): string {
  const cell = (v: unknown): string => {
    let s = String(v ?? '');
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const head = ['When', 'Item', 'Quantity', 'Unit', 'From', 'To', 'By', 'Value at cost', 'Note'];
  const body = rows.map((e) => [
    e.at, e.item, moveQtyWords(e.qty), e.unit, e.from, e.to, nameOf(e.by), (e.value / 10 ** decimals).toFixed(decimals), e.note ?? '',
  ]);
  return `﻿${[head, ...body].map((r) => r.map(cell).join(',')).join('\r\n')}\r\n`;
}
