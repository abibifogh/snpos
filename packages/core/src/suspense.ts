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

/**
 * The sides whose counts park their surplus: every side kept by place. The
 * shop is not one: its products belong to their makers and are counted
 * against what each maker delivered. See consignment.ts.
 */
export const PARKS_SURPLUS = new Set(['bar', 'kitchen']);

export const parksSurplus = (side?: string | null): boolean => PARKS_SURPLUS.has(side ?? 'bar');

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
 * Whether this line's surplus belongs in Suspense: any count on a side kept
 * by place, a shift's or a store room's, that found more than expected and
 * moved the shelf.
 */
export function parkable(c: SurplusCheck): boolean {
  if (!parksSurplus(c.module)) return false;
  if (!c.shift_id) return false;
  if (!(Number(c.variance_qty ?? 0) > 0)) return false;
  if (c.applied === false || c.rejected_at || c.undone_at) return false;
  return true;
}

/**
 * Whether an earlier line can be parked after the fact: the bar's shift
 * counts only, as the pass was asked for. A past store-room count's surplus
 * has been corrected by everything since, and parking it now would be a guess.
 */
export const parkableLater = (c: SurplusCheck): boolean =>
  parkable(c) && (c.module ?? 'bar') === 'bar' && !(c.shift_id ?? '').startsWith('store:');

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
 * The month before this one, as YYYY-MM: where parking after the fact opens.
 * The month somebody is tidying up is nearly always the one just ended, and
 * January's is December of the year before.
 */
export function lastMonthKey(now: Date = new Date()): string {
  const d = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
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
    .filter((c) => parkableLater(c) && !parked.has(c.$id))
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

/**
 * How a trace is recorded.
 *
 *   store    it came from another place, the store room most often: moved
 *            from there into Suspense, the total unchanged
 *   found    it is genuinely found stock: kept, with a reason
 *   counted  a later count of the place it came from already took it off
 *            that place's figure: kept, so it is not taken off twice
 *   back     more was traced than was found: moved back
 */
export type TraceHow = 'store' | 'found' | 'counted' | 'back';

/** Why a trace cannot be recorded, or null. */
export function traceProblem(opts: { qty: number; waiting: number; how: TraceHow; note?: string; storeId?: string }): string | null {
  if (!Number.isFinite(opts.qty) || !(opts.qty > 0)) return 'Say how much.';
  const room = Math.abs(opts.waiting);
  if (opts.qty > room + 1e-9) return `Only ${Number(room.toFixed(4))} ${opts.how === 'back' ? 'can go back' : 'is waiting to be traced'}.`;
  if (opts.how !== 'found' && !opts.storeId) return 'Choose where it came from.';
  if (opts.how === 'found' && (opts.note ?? '').trim().length < 3) return 'Say why it is kept as found stock.';
  return null;
}

/** A movement in or out of Suspense, as far as the waiting list needs one. */
export interface SuspenseMoveLite {
  $createdAt: string;
  ingredient_id: string;
  qty_delta: number;
  type?: string;
  ref_type?: string | null;
  shift_id?: string | null;
  created_by?: string | null;
  /** On a park: the place whose count found it. On a transfer: the other place. */
  to_location_id?: string | null;
}

export interface SuspenseWait {
  ingredientId: string;
  /** Where it stands now: below nothing is waiting to be traced. */
  level: number;
  /** When what is waiting now started waiting. */
  since: string;
  /** Surpluses parked since then. */
  parks: number;
  /** The latest of them: who counted, on which shift, at which place. */
  lastBy?: string;
  lastShift?: string;
  lastPlace?: string;
}

/**
 * For every item not at nothing, since when it has been waiting and the
 * counts that put it there. Read from the movements alone, so it agrees with
 * the History table: a running balance per item, and the moment it last
 * left nothing.
 */
export function suspenseWaits(moves: SuspenseMoveLite[]): SuspenseWait[] {
  const by = new Map<string, SuspenseMoveLite[]>();
  for (const m of moves) by.set(m.ingredient_id, [...(by.get(m.ingredient_id) ?? []), m]);
  const out: SuspenseWait[] = [];
  for (const [ingredientId, list] of by) {
    let level = 0;
    let wait: SuspenseWait | null = null;
    for (const m of [...list].sort((a, b) => a.$createdAt.localeCompare(b.$createdAt))) {
      const was = level;
      level = Number((level + Number(m.qty_delta || 0)).toFixed(4));
      if (Math.abs(level) < 1e-9) { wait = null; continue; }
      if (!wait || Math.sign(was) !== Math.sign(level)) {
        wait = { ingredientId, level, since: m.$createdAt, parks: 0 };
      }
      wait.level = level;
      if (m.ref_type === 'count_surplus') {
        wait.parks += 1;
        wait.lastBy = m.created_by || undefined;
        wait.lastShift = m.shift_id || undefined;
        wait.lastPlace = m.to_location_id || undefined;
      }
    }
    if (wait) out.push(wait);
  }
  return out.sort((a, b) => a.since.localeCompare(b.since));
}

/** A Suspense item on To do, in words. */
export function suspenseTodoWords(opts: {
  name: string; unit: string; level: number; side: string; parks: number; place?: string; shiftCode?: string;
}): { title: string; detail: string } {
  const side = opts.side === 'kitchen' ? 'kitchen' : 'bar';
  if (opts.level > 0) {
    return {
      title: `${opts.name}: ${suspenseWords(opts.level, opts.unit)}`,
      detail: `More was traced than the ${side}'s Suspense held. Send the difference back to where it came from.`,
    };
  }
  const where = opts.place ? `the ${opts.place} count` : `a ${side} count`;
  const when = opts.shiftCode ? ` on ${opts.shiftCode}` : '';
  const more = opts.parks > 1 ? ` (and ${opts.parks - 1} earlier count${opts.parks > 2 ? 's' : ''})` : '';
  return {
    title: `${opts.name}: ${suspenseWords(opts.level, opts.unit)}`,
    detail: `Over on ${where}${when}${more}, and left out of what the business owns until traced. `
      + 'Say where it came from, or keep it as found stock.',
  };
}
