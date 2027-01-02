import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  inRun, numberIn, nextInRun, formatOrderNo, prefixFor, prefixesIn, numberingChanged, restartProblem,
} from '../order-numbers.ts';

test('two sides sharing a prefix share the run', () => {
  /*
    THE BUG THIS FILE EXISTS FOR.

    The bar had no prefix of its own, so it shared the kitchen's — and counted
    only its own orders. The kitchen was at ORD0222; the bar asked for ORD0006
    on its sixth drink, which the kitchen used months ago. The database refuses
    a number twice, so the bar could not take money at all.

    The run is everything carrying the prefix, whichever side rang it up.
  */
  const kitchenAndBar = ['ORD0222', 'ORD0221', 'ORD0006', 'ORD0005'];
  assert.equal(nextInRun(kitchenAndBar, 'ORD'), 223);
});

test('a side with its own prefix keeps its own run', () => {
  // Which is the thing the original split got right, and this keeps: a shop
  // receipt and a restaurant receipt should not look alike or sort together.
  const all = ['ORD0222', 'S0004', 'S0003'];
  assert.equal(nextInRun(all, 'S'), 5);
  assert.equal(nextInRun(all, 'ORD'), 223);
});

test('an empty prefix does not swallow a prefixed run', () => {
  /*
    The case that needs care. "Starts with an empty string" is true of every
    number ever issued, so a business with no prefix would count the craft
    shop's S0004 as its own and jump to 5 — or, worse, read the letter as part
    of a number.
  */
  assert.equal(inRun('S0004', ''), false);
  assert.equal(inRun('0006', ''), true);
  assert.equal(nextInRun(['S0009', '0006'], ''), 7);
});

test('the highest wins, not the newest', () => {
  /*
    A run only ever goes up. Reading the most recently created row assumes the
    clock and the counter agree about order, and they do not: two tills ring up
    a sale in the same second, and a guest's order is settled by the server a
    moment after a later one was typed at the counter.
  */
  assert.equal(nextInRun(['ORD0007', 'ORD0100', 'ORD0009'], 'ORD'), 101);
});

test('a number the server has not settled counts towards nothing', () => {
  // A placeholder is not a number. Counting one would hand the next customer
  // an order number derived from a mark, and lose the real sequence.
  assert.equal(inRun('~abc123', 'ORD'), false);
  assert.equal(nextInRun(['~abc123'], 'ORD', 1), 1);
});

test('an empty run starts where the business said', () => {
  // A house moving over from a paper book carries on from where the book
  // stopped, rather than starting again at one beside it.
  assert.equal(nextInRun([], 'ORD', 500), 500);
  assert.equal(nextInRun([], 'ORD'), 1);
  // And never below one, whatever is in the setting.
  assert.equal(nextInRun([], 'ORD', 0), 1);
});

test('a retry steps past the number that was refused', () => {
  /*
    How the retry gets anywhere. Without this a second attempt works out the
    same number as the first and fails in exactly the same way — which is what
    turned one collision into five identical failures and an error message
    about attribute constraints.
  */
  assert.equal(nextInRun(['ORD0006'], 'ORD', 1, 0), 7);
  assert.equal(nextInRun(['ORD0006'], 'ORD', 1, 1), 8);
  assert.equal(nextInRun(['ORD0006'], 'ORD', 1, 3), 10);
});

test('a prefix with digits in it is not counted as part of the number', () => {
  // "B2-" is a legitimate prefix. Reading the 2 as part of the count would
  // put every order in the two-thousands and never repeat the same way twice.
  assert.equal(numberIn('B2-0004', 'B2-'), 4);
  assert.equal(nextInRun(['B2-0004'], 'B2-'), 5);
});

test('the printed number is padded to the house width', () => {
  assert.equal(formatOrderNo('ORD', 7, 4), 'ORD0007');
  assert.equal(formatOrderNo('', 7, 4), '0007');
  // A number wider than the padding is not truncated: an order number that
  // loses a digit is a different order.
  assert.equal(formatOrderNo('ORD', 12345, 4), 'ORD12345');
});

test('a side with no prefix of its own shares the kitchen\'s run', () => {
  /*
    Blank is a real answer. A house thinking in one sequence expects the bar's
    drinks to carry on from the kitchen's numbers — and because the counter
    follows the prefix, sharing one now means sharing the run rather than
    colliding with it.
  */
  const settings = { order_number_prefix: 'ORD' };
  assert.equal(prefixFor(settings, 'bar'), 'ORD');
  assert.equal(prefixFor(settings, 'kitchen'), 'ORD');
  assert.equal(prefixFor(settings, undefined), 'ORD');
});

test('a bar given its own prefix counts on its own', () => {
  const settings = { order_number_prefix: 'ORD', bar_order_prefix: 'BAR' };
  assert.equal(prefixFor(settings, 'bar'), 'BAR');
  assert.equal(prefixFor(settings, 'kitchen'), 'ORD');
  // And the runs cannot see each other: BAR0001 is free however far ORD has
  // counted, which is the whole point of asking for one.
  assert.equal(nextInRun(['ORD0222', 'ORD0221'], 'BAR'), 1);
});

test('the craft shop keeps its default, the bar does not get one', () => {
  /*
    A shop receipt and a restaurant receipt wearing the same number is the
    confusion the split was for, so the shop defaults to S. A bar sharing the
    kitchen's numbering is ordinary, so an upgrade must not renumber it.
  */
  assert.equal(prefixFor({ order_number_prefix: 'ORD' }, 'craft'), 'S');
  assert.equal(prefixFor({ order_number_prefix: 'ORD' }, 'bar'), 'ORD');
});

test('a prefix cleared back to blank falls to the house one', () => {
  // Emptying the box is how somebody puts a side back onto the shared run,
  // and reading "" as a prefix of its own would leave it counting alone under
  // no letters at all.
  assert.equal(prefixFor({ order_number_prefix: 'ORD', bar_order_prefix: '' }, 'bar'), 'ORD');
  assert.equal(prefixFor({ order_number_prefix: 'ORD', craft_order_prefix: '' }, 'craft'), 'ORD');
});

/* ------------------------------------------------ restarting the numbering */

// Whenever this runs: the year that has just ended, and the morning after it.
const lastYear = new Date().getFullYear() - 1;
const newYear = `${lastYear + 1}-01-01T06:00:00.000Z`;
const lastYearsOrders = [
  { order_no: 'ORD0449', $createdAt: `${lastYear}-12-31T21:00:00.000Z` },
  { order_no: 'ORD0450', $createdAt: `${lastYear}-12-31T23:40:00.000Z` },
  { order_no: 'S0012', $createdAt: `${lastYear}-12-30T12:00:00.000Z` },
];

test('a restart that would hand out last year\'s numbers is refused, in words', () => {
  /*
    THE NEW YEAR CASE. "Restart from here" at 1 on the first morning, under
    the same prefix: the next order asks for ORD0001, which is on an order
    from last January. The database refuses a number twice, the till tries
    the next few, and then cannot take money.
  */
  const said = restartProblem({ prefix: 'ORD', startAt: 1, resetOn: newYear, used: lastYearsOrders });
  assert.match(said ?? '', /Restarting from ORD0001 would use order numbers again/);
  assert.match(said ?? '', /numbers up to ORD0450 are already on orders/);
  assert.match(said ?? '', /Start from 451 or higher, or change the prefix\./);
  // Anywhere at or below the highest used is the same mistake.
  assert.ok(restartProblem({ prefix: 'ORD', startAt: 450, resetOn: newYear, used: lastYearsOrders }));
});

test('a restart above the highest number used, or under a new prefix, is allowed', () => {
  assert.equal(restartProblem({ prefix: 'ORD', startAt: 451, resetOn: newYear, used: lastYearsOrders }), null);
  assert.equal(restartProblem({ prefix: 'ORD', startAt: 1000, resetOn: newYear, used: lastYearsOrders }), null);
  // A prefix nothing has been sold under starts wherever it likes.
  assert.equal(restartProblem({ prefix: 'B', startAt: 1, resetOn: newYear, used: lastYearsOrders }), null);
  // And the shop's run is judged on the shop's numbers, not the kitchen's.
  assert.equal(restartProblem({ prefix: 'S', startAt: 13, resetOn: newYear, used: lastYearsOrders }), null);
  assert.ok(restartProblem({ prefix: 'S', startAt: 12, resetOn: newYear, used: lastYearsOrders }));
  // Never restarted: the count only goes up, so there is nothing to refuse.
  assert.equal(restartProblem({ prefix: 'ORD', startAt: 1, used: lastYearsOrders }), null);
});

test('a restart already under way is judged by where it has got to', () => {
  // Restarted above the old numbers and sold since: fine, whatever the box says now.
  const since = [...lastYearsOrders, { order_no: 'ORD0501', $createdAt: `${lastYear + 1}-01-01T09:00:00.000Z` }];
  assert.equal(restartProblem({ prefix: 'ORD', startAt: 1, resetOn: newYear, used: since }), null);
  // Restarted below them and sold since: the next number is still one of last year's.
  const low = [...lastYearsOrders, { order_no: 'ORD0003', $createdAt: `${lastYear + 1}-01-01T09:00:00.000Z` }];
  assert.match(restartProblem({ prefix: 'ORD', startAt: 1, resetOn: newYear, used: low }) ?? '', /Restarting from ORD0004/);
});

test('starting again each morning is refused: tomorrow repeats today', () => {
  const said = restartProblem({ mode: 'daily', prefix: 'ORD', used: [] });
  assert.match(said ?? '', /Starting again each morning cannot be used/);
  assert.match(said ?? '', /change the prefix/);
});

test('only a change to the numbering is checked, and every run is', () => {
  const was = { order_number_prefix: 'ORD', order_number_mode: 'continuous', order_number_next: 1 };
  assert.equal(numberingChanged(was, { ...was }), false);
  assert.equal(numberingChanged(null, {}), false);
  assert.equal(numberingChanged(was, { ...was, order_number_reset_on: newYear }), true);
  assert.equal(numberingChanged(was, { ...was, order_number_mode: 'daily' }), true);
  assert.equal(numberingChanged(was, { ...was, bar_order_prefix: 'B' }), true);
  assert.equal(numberingChanged(was, { ...was, order_number_next: 500 }), true);
  // The bar shares the house run until it has a prefix of its own; the shop has S.
  assert.deepEqual(prefixesIn(was), ['ORD', 'S']);
  assert.deepEqual(prefixesIn({ ...was, bar_order_prefix: 'B', craft_order_prefix: '' }), ['ORD', 'B']);
});

