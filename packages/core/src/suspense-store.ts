import { db, DB_ID, ID, Query, listAll } from './client';
import { adjustLevel, transferStock } from './stock';
import { suspenseId, SUSPENSE_NAME, PARKS_SURPLUS, parkCandidates, traceProblem, suspenseWaits } from './suspense';
import type { SurplusCheck, ParkCandidate, TraceHow, SuspenseWait } from './suspense';
import type { LocationStock } from './locations';

/**
 * Parking a bar count's surplus in Suspense, tracing it out again, and
 * parking a past month's after the fact. The rules are in suspense.ts.
 */

const PARKED = 'count_surplus';
const UNPARKED = 'count_surplus_undo';

interface SuspenseMove {
  $id: string;
  $createdAt: string;
  ingredient_id: string;
  type: string;
  qty_delta: number;
  unit_cost?: number;
  location_id?: string;
  to_location_id?: string;
  ref_type?: string;
  ref_id?: string;
  shift_id?: string;
  created_by?: string;
  note?: string;
}

/**
 * The Suspense place's own row, so it has a name on every screen. Made by
 * whoever can set up places (an admin or a manager) the first time they open
 * Suspense. A till can park before it exists: the level is kept against the
 * fixed id either way.
 */
export async function ensureSuspense(venueId: string, module: string): Promise<void> {
  const id = suspenseId(module);
  const there = await db.getDocument(DB_ID, 'stock_locations', id).catch(() => null);
  if (there) return;
  await db.createDocument(DB_ID, 'stock_locations', id, {
    venue_id: venueId, name: SUSPENSE_NAME, kind: 'suspense', module, active: true, sort: 999,
  }).catch(() => undefined);
}

/** Every movement in or out of Suspense. */
const suspenseMoves = (module: string): Promise<SuspenseMove[]> =>
  listAll<SuspenseMove>('stock_movements', [Query.equal('location_id', suspenseId(module))]).catch(() => []);

/** The count lines already parked, and not put back since. */
function stillParked(moves: SuspenseMove[]): Map<string, SuspenseMove> {
  const out = new Map<string, SuspenseMove>();
  for (const m of moves.filter((x) => x.ref_type === PARKED && x.ref_id)) out.set(m.ref_id as string, m);
  for (const m of moves.filter((x) => x.ref_type === UNPARKED && x.ref_id)) out.delete(m.ref_id as string);
  return out;
}

export interface ParkLine {
  checkId: string;
  ingredientId: string;
  qty: number;
  shiftId?: string;
  unitCost?: number;
  /** The place whose count found it, kept on the movement so a trace knows where to look. */
  placeId?: string;
  placeName?: string;
}

/**
 * Park these surpluses: Suspense goes down by each, so the business total
 * stays where it was before the count. Once per count line, however often
 * it is asked: `fresh` skips the check for lines written a moment ago.
 */
export async function parkSurplus(opts: {
  venueId: string;
  module: string;
  lines: ParkLine[];
  userId: string;
  note?: string;
  fresh?: boolean;
}): Promise<{ parked: number; failed: number }> {
  const sid = suspenseId(opts.module);
  const done = opts.fresh ? new Map<string, SuspenseMove>() : stillParked(await suspenseMoves(opts.module));
  let parked = 0;
  let failed = 0;
  for (const l of opts.lines) {
    if (!(l.qty > 0) || done.has(l.checkId)) continue;
    try {
      let cost = l.unitCost;
      if (cost === undefined) {
        const ing = await db.getDocument(DB_ID, 'ingredients', l.ingredientId).catch(() => null) as { base_unit_cost?: number } | null;
        cost = ing?.base_unit_cost ?? 0;
      }
      await db.createDocument(DB_ID, 'stock_movements', ID.unique(), {
        venue_id: opts.venueId,
        ingredient_id: l.ingredientId,
        type: 'suspense',
        qty_delta: -l.qty,
        unit_cost: cost,
        location_id: sid,
        to_location_id: l.placeId ?? '',
        ref_type: PARKED,
        ref_id: l.checkId,
        shift_id: l.shiftId ?? '',
        created_by: opts.userId,
        note: opts.note ?? `Surplus on the ${l.placeName ?? (opts.module === 'kitchen' ? 'kitchen' : 'bar')} count, to trace`,
      });
      await adjustLevel({ ingredientId: l.ingredientId, locationId: sid, delta: -l.qty });
      parked += 1;
    } catch {
      failed += 1;
    }
  }
  return { parked, failed };
}

/** A count taken back takes its parked surplus back with it. */
export async function unparkSurplus(opts: {
  venueId: string; module: string; checkIds: string[]; userId: string;
}): Promise<number> {
  const parked = stillParked(await suspenseMoves(opts.module));
  let undone = 0;
  for (const id of opts.checkIds) {
    const m = parked.get(id);
    if (!m) continue;
    const qty = Math.abs(Number(m.qty_delta));
    try {
      await db.createDocument(DB_ID, 'stock_movements', ID.unique(), {
        venue_id: opts.venueId,
        ingredient_id: m.ingredient_id,
        type: 'suspense',
        qty_delta: qty,
        unit_cost: m.unit_cost ?? 0,
        location_id: suspenseId(opts.module),
        to_location_id: m.to_location_id ?? '',
        ref_type: UNPARKED,
        ref_id: id,
        shift_id: m.shift_id ?? '',
        created_by: opts.userId,
        note: 'The count was taken back',
      });
      await adjustLevel({ ingredientId: m.ingredient_id, locationId: suspenseId(opts.module), delta: qty });
      undone += 1;
    } catch {
      /* the next undo or a manager's trace settles it */
    }
  }
  return undone;
}

export interface SuspenseItem {
  ingredientId: string;
  name: string;
  unit: string;
  level: number;
  unitCost: number;
}

/** What is in Suspense now, and everything that went in or out of it. */
export async function loadSuspense(module: string): Promise<{
  items: SuspenseItem[];
  moves: SuspenseMove[];
  names: Record<string, { name: string; unit: string }>;
  /** Since when each item has been waiting, and the counts that put it there. */
  waits: SuspenseWait[];
}> {
  const sid = suspenseId(module);
  const [levels, moves] = await Promise.all([
    listAll<LocationStock>('stock_levels', [Query.equal('location_id', sid)]).catch(() => [] as LocationStock[]),
    suspenseMoves(module),
  ]);
  type Ing = { $id: string; name?: string; unit?: string; base_unit_cost?: number };
  const ids = [...new Set([...levels.map((l) => l.ingredient_id), ...moves.map((m) => m.ingredient_id)])];
  const ings = ids.length
    ? await listAll<Ing>('ingredients', [Query.equal('$id', ids.slice(0, 100))]).catch(() => [] as Ing[])
    : [];
  const names = Object.fromEntries(ings.map((i) => [i.$id, { name: i.name || 'An item', unit: i.unit || '' }]));
  return {
    items: levels
      .filter((l) => Math.abs(l.qty) > 1e-9)
      .map((l) => {
        const i = ings.find((x) => x.$id === l.ingredient_id);
        return { ingredientId: l.ingredient_id, name: i?.name || 'An item no longer on the list', unit: i?.unit || '', level: l.qty, unitCost: i?.base_unit_cost ?? 0 };
      })
      .sort((a, b) => a.level - b.level || a.name.localeCompare(b.name)),
    waits: suspenseWaits(moves),
    moves: moves.sort((a, b) => b.$createdAt.localeCompare(a.$createdAt)),
    names,
  };
}

/** Every side's Suspense, for To do. A side that cannot be read shows nothing rather than failing the list. */
export async function loadAllSuspense(): Promise<{ module: string; data: Awaited<ReturnType<typeof loadSuspense>> }[]> {
  return Promise.all([...PARKS_SURPLUS].map(async (module) => ({
    module,
    data: await loadSuspense(module).catch(() => ({ items: [], moves: [], names: {}, waits: [] })),
  })));
}

/** Trace some of what is waiting. The four ways are in suspense.ts, at TraceHow. */
export async function traceSuspense(opts: {
  venueId: string;
  module: string;
  ingredientId: string;
  name: string;
  unit: string;
  qty: number;
  waiting: number;
  how: TraceHow;
  storeId?: string;
  /** The place's name, for the record of a 'counted' trace. */
  storeName?: string;
  note?: string;
  userId: string;
}): Promise<void> {
  const problem = traceProblem(opts);
  if (problem) throw new Error(problem);
  const sid = suspenseId(opts.module);
  if (opts.how === 'found' || opts.how === 'counted') {
    const ing = await db.getDocument(DB_ID, 'ingredients', opts.ingredientId).catch(() => null) as { base_unit_cost?: number } | null;
    const note = (opts.note ?? '').trim();
    await db.createDocument(DB_ID, 'stock_movements', ID.unique(), {
      venue_id: opts.venueId,
      ingredient_id: opts.ingredientId,
      type: 'adjustment',
      qty_delta: opts.qty,
      unit_cost: ing?.base_unit_cost ?? 0,
      location_id: sid,
      to_location_id: opts.how === 'counted' ? (opts.storeId ?? '') : '',
      ref_type: opts.how === 'counted' ? 'suspense_counted' : 'suspense_found',
      ref_id: opts.how === 'counted' && opts.storeId ? opts.storeId : sid,
      created_by: opts.userId,
      note: (opts.how === 'counted'
        ? `Already taken off by a count of ${opts.storeName ?? 'the place it came from'}${note ? `: ${note}` : ''}`
        : `Kept as found stock: ${note}`).slice(0, 300),
    });
    await adjustLevel({ ingredientId: opts.ingredientId, locationId: sid, delta: opts.qty });
    return;
  }
  const line = { ingredientId: opts.ingredientId, name: opts.name, unit: opts.unit, available: opts.qty, qtyText: String(opts.qty) };
  const { failed } = await transferStock({
    venueId: opts.venueId,
    fromId: opts.how === 'store' ? (opts.storeId as string) : sid,
    toId: opts.how === 'store' ? sid : (opts.storeId as string),
    lines: [line],
    userId: opts.userId,
    note: opts.note?.trim() || (opts.how === 'store' ? 'Traced: came from the store room' : 'Traced more than was found, sent back'),
  });
  if (failed) throw new Error('That did not go through. Try again.');
}

/** A past window's surpluses not parked yet, ready to choose from. */
export async function loadParkCandidates(venueId: string, window: { from: string; to: string }): Promise<{
  candidates: ParkCandidate[];
  names: Record<string, { name: string; unit: string }>;
  shiftCodes: Record<string, string>;
}> {
  const [checks, later, moves] = await Promise.all([
    listAll<SurplusCheck>('shift_stock_checks', [
      Query.greaterThanEqual('$createdAt', window.from), Query.lessThanEqual('$createdAt', window.to),
    ]),
    listAll<SurplusCheck>('shift_stock_checks', [Query.greaterThanEqual('$createdAt', window.from)]).catch(() => [] as SurplusCheck[]),
    suspenseMoves('bar'),
  ]);
  void venueId;
  const parked = new Set(stillParked(moves).keys());
  const candidates = parkCandidates(checks, parked, later, window);
  type Named = { $id: string; name?: string; unit?: string; code?: string };
  const ingIds = [...new Set(candidates.map((c) => c.ingredientId))];
  const shiftIds = [...new Set(candidates.map((c) => c.shiftId))];
  const [ings, shifts] = await Promise.all([
    ingIds.length ? listAll<Named>('ingredients', [Query.equal('$id', ingIds.slice(0, 100))]).catch(() => [] as Named[]) : Promise.resolve([] as Named[]),
    shiftIds.length ? listAll<Named>('shifts', [Query.equal('$id', shiftIds.slice(0, 100))]).catch(() => [] as Named[]) : Promise.resolve([] as Named[]),
  ]);
  return {
    candidates,
    names: Object.fromEntries(ings.map((i) => [i.$id, { name: i.name || 'An item', unit: i.unit || '' }])),
    shiftCodes: Object.fromEntries(shifts.map((s) => [s.$id, s.code || 'A shift'])),
  };
}

/** Park the chosen candidates. Safe to run twice: a line already parked is skipped. */
export async function parkChosen(venueId: string, chosen: ParkCandidate[], userId: string): Promise<{ parked: number; failed: number }> {
  await ensureSuspense(venueId, 'bar');
  return parkSurplus({
    venueId,
    module: 'bar',
    userId,
    note: 'Surplus on an earlier bar count, parked after the fact',
    lines: chosen.map((c) => ({ checkId: c.checkId, ingredientId: c.ingredientId, qty: c.qty, shiftId: c.shiftId })),
  });
}
