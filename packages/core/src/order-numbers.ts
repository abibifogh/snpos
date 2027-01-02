/**
 * Which orders share a run of numbers, and what the next one is.
 *
 * THE COUNTER BELONGS TO THE PREFIX, NOT TO THE SIDE OF THE BUSINESS.
 *
 * That sentence is the whole of this file, and getting it wrong stopped a bar
 * taking money. Order numbers are unique per venue — the database enforces it —
 * so the run of numbers is scoped exactly as far as the prefix is, and nothing
 * else may narrow it.
 *
 * What it was: the craft shop got a prefix of its own, and the next number was
 * worked out from THIS SIDE's last order. Two sides with different prefixes
 * counting separately is correct. The bar was added later and given no prefix
 * of its own, so it shared the kitchen's — while still counting only its own
 * orders. The kitchen reached ORD0222; the bar, on its sixth drink, asked for
 * ORD0006, which the kitchen had used months earlier. The database refused it,
 * the till retried five times, worked out the same number five times, and told
 * a bartender with a customer waiting that the document violated a unique
 * attribute constraint.
 *
 * Pure. Imports nothing, so the rule that decides whether a sale can be rung
 * up at all can be checked without a database.
 */

/** A number the server has not settled yet. See PROVISIONAL_MARK in orders. */
const PROVISIONAL = '~';

/**
 * Does this order number belong to the run this prefix names?
 *
 * The prefix is stripped and what is left has to be nothing but digits. That
 * is what separates ORD0222 from S0004 when the prefix is "ORD", and — the
 * case that needs care — what separates a plain 0006 from S0004 when the
 * prefix is empty, where "starts with the prefix" would be true of everything.
 */
export function inRun(orderNo: string | undefined, prefix: string): boolean {
  if (!orderNo || orderNo.startsWith(PROVISIONAL)) return false;
  if (prefix && !orderNo.startsWith(prefix)) return false;
  const rest = prefix ? orderNo.slice(prefix.length) : orderNo;
  return rest.length > 0 && /^\d+$/.test(rest);
}

/** The number part of an order number, or nought when there is not one. */
export function numberIn(orderNo: string | undefined, prefix: string): number {
  if (!inRun(orderNo, prefix)) return 0;
  const rest = prefix ? (orderNo as string).slice(prefix.length) : (orderNo as string);
  return Number(rest) || 0;
}

/**
 * The next number for a run, given the orders already in it.
 *
 * The HIGHEST rather than the newest. A run only ever goes up, and reading the
 * most recently created row assumes the clock and the counter agree about
 * order — which they do not when two tills ring up a sale in the same second,
 * or when a guest's order is settled by the server a moment after a later one
 * was typed at the counter.
 *
 * `startAt` is where an empty run begins, so a business moving over from a
 * paper book can carry on from where the book left off.
 *
 * `skip` steps past numbers a collision has already proved are taken. It is
 * how the retry gets anywhere: without it a second attempt works out the same
 * number as the first and fails in exactly the same way.
 */
export function nextInRun(
  orderNos: (string | undefined)[],
  prefix: string,
  startAt = 1,
  skip = 0,
): number {
  let highest = 0;
  for (const no of orderNos) {
    const n = numberIn(no, prefix);
    if (n > highest) highest = n;
  }
  const next = highest === 0 ? Math.max(1, startAt) : highest + 1;
  return next + Math.max(0, skip);
}

/** The whole thing, padded, as it is printed and read out. */
export const formatOrderNo = (prefix: string, n: number, padding: number): string =>
  `${prefix}${String(n).padStart(Math.max(1, padding), '0')}`;


/**
 * Which run of numbers a side belongs to.
 *
 * The one decision behind the whole file: two sides answering with the same
 * prefix share a sequence, and two answering differently keep their own. It is
 * not a preference — order numbers are unique per venue, so sharing a prefix
 * and not sharing the counter is the collision that stopped a bar taking
 * money.
 *
 * Blank is a real answer and not a missing one. A bar with no prefix of its
 * own deliberately shares the kitchen's, which is what a house thinking in one
 * sequence expects; the craft shop defaults to "S" because a shop receipt and
 * a restaurant receipt turning up with the same number is exactly the
 * confusion the split was for.
 */
export function prefixFor(
  settings: {
    order_number_prefix?: string;
    craft_order_prefix?: string;
    bar_order_prefix?: string;
  },
  module?: string,
): string {
  const house = settings.order_number_prefix ?? '';
  if (module === 'craft') return (settings.craft_order_prefix ?? 'S') || house;
  if (module === 'bar') return (settings.bar_order_prefix ?? '') || house;
  return house;
}

/* ------------------------------------------- restarting, and what it can break */

/** The settings that decide what the next order is called. */
export interface NumberingSettings {
  order_number_prefix?: string;
  craft_order_prefix?: string;
  bar_order_prefix?: string;
  order_number_mode?: string;
  order_number_next?: number;
  order_number_reset_on?: string | null;
}

/** Every distinct run these settings count in: the house's, the bar's, the shop's. */
export const prefixesIn = (settings: NumberingSettings): string[] =>
  [...new Set([prefixFor(settings), prefixFor(settings, 'bar'), prefixFor(settings, 'craft')])];

/** Has anything that decides the next number been changed? */
export function numberingChanged(was: NumberingSettings | null | undefined, now: NumberingSettings): boolean {
  const key = (s: NumberingSettings | null | undefined) => JSON.stringify([
    prefixesIn(s ?? {}), s?.order_number_mode ?? 'continuous', Number(s?.order_number_next ?? 1),
    s?.order_number_reset_on ? Date.parse(s.order_number_reset_on) : 0,
  ]);
  return key(was) !== key(now);
}

/**
 * Why these numbering settings cannot be saved, or nothing.
 *
 * AN ORDER NUMBER CAN BE USED ONCE. The database enforces it per venue, and
 * a till that asks for a number already on an order is refused, tries the
 * next few, and then cannot ring up a sale at all. Two settings ask for
 * exactly that:
 *
 *   Start again each morning.  Tomorrow's first order asks for the number
 *   today's first order has. It works for one day.
 *
 *   Restart from here.  Numbering then counts only the orders placed since,
 *   so it begins at "start counting again from", whatever is already on the
 *   orders before it. Restarting at 1 for a new year, under the same
 *   prefix, asks for ORD0001 again.
 *
 * So both are refused where they would reuse a number, and the refusal says
 * the two ways out: a prefix of its own, or a start above the highest used.
 *
 * `used` is the order numbers already carrying this prefix, with when each
 * was placed. The highest is what matters, not every one: a run with a gap
 * in it is refused as well, because a till that meets the far side of the
 * gap months later stops just the same.
 */
export function restartProblem(opts: {
  mode?: string;
  prefix: string;
  startAt?: number;
  padding?: number;
  resetOn?: string | null;
  used: { order_no?: string; $createdAt?: string }[];
}): string | null {
  if (opts.mode === 'daily') {
    return 'Starting again each morning cannot be used. Tomorrow\'s first order would be given a number that '
      + 'today\'s already has, and an order number can only be used once, so the tills would stop. '
      + 'Choose "Keep counting". For lower numbers, change the prefix and restart from 1.';
  }
  const reset = opts.resetOn ? Date.parse(opts.resetOn) : NaN;
  if (!Number.isFinite(reset)) return null;

  let before = 0;
  let since = 0;
  for (const o of opts.used) {
    const n = numberIn(o.order_no, opts.prefix);
    const at = Date.parse(o.$createdAt ?? '');
    if (Number.isFinite(at) && at >= reset) since = Math.max(since, n);
    else before = Math.max(before, n);
  }
  // What the next order in this run will be called. See nextInRun.
  const next = since > 0 ? since + 1 : Math.max(1, Math.round(opts.startAt ?? 1));
  if (before < next) return null;

  const show = (n: number) => formatOrderNo(opts.prefix, n, opts.padding ?? 4);
  return `Restarting from ${show(next)} would use order numbers again: numbers up to ${show(before)} are already on orders. `
    + 'An order number can only be used once, so the tills would stop. '
    + `Start from ${before + 1} or higher, or change the prefix.`;
}

