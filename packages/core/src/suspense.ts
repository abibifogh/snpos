/**
 * Suspense: where a bar count's surplus waits until somebody traces it.
 *
 * A bar that counts more than the system expects almost always has stock
 * that came out of the store room without the move being recorded. Taking
 * the count at its word would leave the bar right and the business wrong:
 * the bottles would exist twice, once on the bar and once still on the
 * store room's figure.
 *
 * So the bar's own figure is set to what was counted, as always, and the
 * surplus is parked in Suspense as stock "to trace": a negative level that
 * keeps the business total where it was. Tracing it clears it:
 *
 *   - It came from the store room: a transfer from the store room into
 *     Suspense. The store room comes down, Suspense comes back to nothing,
 *     and the total never moved, because nothing was bought or lost.
 *   - It is genuinely found stock (a delivery nobody booked in): kept, with
 *     a reason. Suspense comes back to nothing and the total goes up.
 *
 * A surplus no longer reduces what the bartender is charged for a shortage
 * on the same count. See nettedCount in count-charges.ts.
 *
 * Pure. Imports nothing at runtime. Reading and writing are in
 * suspense-store.ts.
 */

export const SUSPENSE_NAME = 'Suspense';

/** One Suspense place per side, with a fixed id, so a till can park before anybody has opened it. */
export const suspenseId = (module: string): string => `suspense_${module}`;

export const isSuspenseId = (id?: string | null): boolean => !!id && id.startsWith('suspense_');

/** The side whose counts park their surplus. The bar's, as asked. */
export const PARKS_SURPLUS = new Set(['bar']);

/** A counted line, as far as parking needs one. */
export interface SurplusCheck {
  $id: string;
  $createdAt?: string;
  shift_id?: string | null;
  phase?: 'open' | 'close' | null;
  module?: string | null;
  ingredient_id: string;
  variance_qty?: number | null;
  applied?: boolean | null;
  rejected_at?: string | null;
  undone_at?: string | null;
  checked_by?: string | null;
}

/**
 * Whether this line's surplus belongs in Suspense: a bar shift count (not a
 * store-room stocktake) that found more than expected and moved the shelf.
 */
export function parkable(c: SurplusCheck): boolean {
  const side = c.module ?? 'bar';
  if (!PARKS_SURPLUS.has(side)) return false;
  if (!c.shift_id || c.shift_id.startsWith('store:')) return false;
  if (!(Number(c.variance_qty ?? 0) > 0)) return false;
  if (c.applied === false || c.rejected_at || c.undone_at) return false;
  return true;
}

/** A Suspense level in words: what it is waiting for. */
export function suspenseWords(level: number, unit = ''): string {
  const n = Math.abs(Number(level.toFixed(4)));
  const u = unit ? ` ${unit}` : '';
  if (level < 0) return `${n}${u} to trace`;
  if (level > 0) return `${n}${u} traced more than was found`;
  return 'Nothing waiting';
}

export interface ParkCandidate {
  checkId: string;
  ingredientId: string;
  qty: number;
  at: string;
  shiftId: string;
  phase: 'open' | 'close';
  by?: string;
  /**
   * The store room was counted for this item after the surplus, so its
   * figure is already right: parking now would take the same bottles off
   * twice. Left out unless somebody chooses it.
   */
  storeCountedAt?: string;
  include: boolean;
}

/**
 * A window's surpluses that have not been parked yet, for parking after the
 * fact. Oldest first.
 */
export function parkCandidates(
  checks: SurplusCheck[],
  parked: Set<string>,
  storeChecks: Pick<SurplusCheck, 'ingredient_id' | '$createdAt' | 'shift_id' | 'variance_qty' | 'applied' | 'rejected_at' | 'undone_at'>[],
  window: { from: string; to: string },
): ParkCandidate[] {
  return checks
    .filter((c) => (c.$createdAt ?? '') >= window.from && (c.$createdAt ?? '') <= window.to)
    .filter((c) => parkable(c) && !parked.has(c.$id))
    .map((c) => {
      const at = c.$createdAt ?? '';
      const later = storeChecks
        .filter((s) => s.ingredient_id === c.ingredient_id && (s.shift_id ?? '').startsWith('store:')
          && (s.$createdAt ?? '') > at && s.applied !== false && !s.rejected_at && !s.undone_at)
        .map((s) => s.$createdAt ?? '')
        .sort()[0];
      return {
        checkId: c.$id,
        ingredientId: c.ingredient_id,
        qty: Number(Number(c.variance_qty ?? 0).toFixed(4)),
        at,
        shiftId: c.shift_id ?? '',
        phase: c.phase === 'open' ? 'open' as const : 'close' as const,
        by: c.checked_by ?? undefined,
        storeCountedAt: later,
        include: !later,
      };
    })
    .sort((a, b) => a.at.localeCompare(b.at));
}

/** Why a trace cannot be recorded, or null. */
export function traceProblem(opts: { qty: number; waiting: number; how: 'store' | 'found' | 'back'; note?: string; storeId?: string }): string | null {
  if (!Number.isFinite(opts.qty) || !(opts.qty > 0)) return 'Say how much.';
  const room = Math.abs(opts.waiting);
  if (opts.qty > room + 1e-9) return `Only ${Number(room.toFixed(4))} ${opts.how === 'back' ? 'can go back' : 'is waiting to be traced'}.`;
  if ((opts.how === 'store' || opts.how === 'back') && !opts.storeId) return 'Choose the store room.';
  if (opts.how === 'found' && (opts.note ?? '').trim().length < 3) return 'Say why it is kept as found stock.';
  return null;
}
