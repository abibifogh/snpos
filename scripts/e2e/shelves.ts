/**
 * End to end, against the real code, with an in-memory database.
 *
 * Seeds the bar as it actually is, reads the count sheet, presses the repair,
 * presses the catch-up, and reads the sheet again. Nothing is stubbed except
 * Appwrite itself.
 */
import { __seed, __reset, __all, __missingColumns, __unreachable, setReadOnly } from './core/client.ts';
import { postOpeningBalances, closeYear } from './core/books-year-store.ts';
import { addSupplier } from './core/purchase-orders-store.ts';
import { movedThisShift, saveServerDraft, loadServerDraft, clearServerDraft } from './core/shop-count-store.ts';
import { shelfLines } from './core/consignment.ts';
import { receivePieces } from './core/shop-purchase.ts';
import { loadRoutine, saveRoutine, fileClean, filedToday, pendingCleanLogs, markCleanSeen, cleanLogsSince } from './core/cleaning-store.ts';
import { listFor } from './core/cleaning.ts';
import { loadAskList, fileStockRequest, pendingStockRequests, orderFromRequest, declineStockRequest, recentRequests, loadStockRequest } from './core/stock-requests-store.ts';
import { requestStage } from './core/stock-requests.ts';
import { loadWaiting } from './core/waiting-facts.ts';
import { ownedChoices } from './core/intake-restock.ts';
import {
  barCountSheet, relinkShelves, pourMissedSales, unpouredForShift, saveBarCount, hasOpeningCount, approveBarCount,
} from './core/stock.ts';
import { traceSuspense } from './core/suspense-store.ts';
import { markBoxReportRecorded, refuseBoxReport, makeBoxLink, boxTokenHash, applyBoxEdit, refuseBoxEdit } from './core/box-links-store.ts';
import { applyQuantityCorrection, createOrder, loadOpenOrders, orderItemsFor, orderNumberProblem } from './core/orders.ts';
import { unheldWords, storeCountId } from './core/bar-count.ts';
import {
  postShift, postSettlement, postTipsPaid, postTaxRemitted, hanging, lockPeriod,
} from './core/ledger.ts';
import { makersShareOf } from './core/consignment-math.ts';
import { decideSpend } from './core/spend-decide.ts';
import { db, DB_ID, Query } from './core/client.ts';
// The server's side of the books: the same code the notify function runs,
// against the same in-memory database. See functions/notify/src/books-post.js.
import { postShiftClose, postSpend, unpostSpend, postPayoutRow, postWasteRow, sweepBooks, postRecurring } from './notify/books-post.js';
import { healthFacts, healthFindings, healthSummary } from './notify/health.js';
import { raiseCountCharge } from './notify/count-charges.js';
import { expectedTakings } from './core/shifts.ts';

/** What the notify function hands its books code: the database and a log. */
const server = { db, DB_ID, Query, log: () => undefined };
const linesOf = (entryId: string | undefined) => (__all('journal_lines') as any[]).filter((l) => l.entry_id === entryId);
const byAccount = (lines: any[]) => Object.fromEntries(lines.map((l) => [l.account_code, l.debit - l.credit]));
import { receiveStock } from './core/stock.ts';
import { computeTotals } from './core/pricing.ts';
import { GHANA_LEVIES, splitTax, serialiseLevies } from './core/pricing.ts';

const ok = (label: string, got: unknown, want: unknown) => {
  const pass = JSON.stringify(got) === JSON.stringify(want);
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${label}  got=${JSON.stringify(got)} want=${JSON.stringify(want)}`);
  return pass;
};

interface Seed {
  variants: Record<string, unknown>[];
  recipes: Record<string, unknown>[];
  ingredients: Record<string, unknown>[];
  soldVariant?: string;
  locations?: Record<string, unknown>[];
}

async function scenario(name: string, s: Seed) {
  console.log(`\n=== ${name} ===`);
  __reset();

  __seed('stock_locations', s.locations ?? [
    { $id: 'counter', venue_id: 'main', name: 'Bar counter', kind: 'counter', module: 'bar', active: true },
  ]);
  __seed('ingredients', s.ingredients);
  __seed('stock_levels', s.ingredients.map((i: any, n) => ({
    $id: `lvl${n}`, ingredient_id: i.$id, location_id: 'counter', qty: i.current_qty,
  })));
  __seed('menu_items', [{ $id: 'club', venue_id: 'main', name: 'Club', module: 'bar', active: true }]);
  __seed('product_variants', s.variants);
  __seed('recipes', s.recipes);
  __seed('shifts', [{ $id: 'sh1', venue_id: 'main', module: 'bar', status: 'OPEN' }]);
  __seed('orders', [{
    $id: 'o1', venue_id: 'main', shift_id: 'sh1', module: 'bar', status: 'PAID', number: 'ORD1',
  }]);
  __seed('order_items', [{
    $id: 'li1', order_id: 'o1', menu_item_id: 'club', variant_id: s.soldVariant ?? '',
    name_snapshot: 'Club', variant_label: s.soldVariant ? 'Large' : '', qty: 8, line_total: 8000,
  }]);

  const before = await barCountSheet('main');
  const largeBefore = before.find((r) => r.ingredientId === 'club-large');
  ok('sheet before', largeBefore?.expected, 48);

  const un = await unpouredForShift('main', 'sh1', 'bar');
  console.log(`   unpoured: ${JSON.stringify(un.map((u) => [u.name, u.qty, u.reason]))}`);

  const plan = await relinkShelves('main', 'sh1');
  console.log(`   repoint=${plan.repoint.length} release=${plan.release.length} `
    + `adopt=${JSON.stringify(plan.adopt.map((a) => [a.variantId, a.ingredientId]))} `
    + `undecided=${plan.undecided.length}`);

  const run = await pourMissedSales({ venueId: 'main', shiftId: 'sh1', module: 'bar', userId: 'u1' });
  console.log(`   catch-up: ${JSON.stringify(run)}`);

  const after = await barCountSheet('main');
  const largeAfter = after.find((r) => r.ingredientId === 'club-large');
  const pass = ok('sheet after', largeAfter?.expected, 40);

  const un2 = await unpouredForShift('main', 'sh1', 'bar');
  ok('nothing left unpoured', un2.length, 0);
  return pass;
}

const shelves = [
  {
    $id: 'club-large', venue_id: 'main', name: 'Club · Large', module: 'bar', active: true,
    unit: 'bottle', base_unit_cost: 1000, current_qty: 48, count_each_shift: true,
  },
  {
    $id: 'club-small', venue_id: 'main', name: 'Club · Small', module: 'bar', active: true,
    unit: 'bottle', base_unit_cost: 800, current_qty: 12, count_each_shift: true,
  },
];

const results: [string, boolean][] = [];

results.push(['A two Larges, the linked one retired', await scenario(
  'A — two Larges: the link belongs to the retired one, the sale to the other',
  {
    variants: [
      { $id: 'small', menu_item_id: 'club', label: 'Small', active: true },
      { $id: 'largeA', menu_item_id: 'club', label: 'Large', active: false },
      { $id: 'largeB', menu_item_id: 'club', label: 'Large', active: false },
    ],
    recipes: [{
      $id: 'r1', menu_item_id: 'club', variant_id: 'largeA', addon_option_id: '',
      ingredient_id: 'club-large', qty_per_unit: 1, wastage_bp: 0,
    }],
    ingredients: shelves,
    soldVariant: 'largeB',
  },
)]);

results.push(['B no recipe rows at all', await scenario(
  'B — the size that sold has no link, and the drink has none either',
  {
    variants: [
      { $id: 'small', menu_item_id: 'club', label: 'Small', active: true },
      { $id: 'largeB', menu_item_id: 'club', label: 'Large', active: false },
    ],
    recipes: [],
    ingredients: shelves,
    soldVariant: 'largeB',
  },
)]);

results.push(['C the sold size is still live', await scenario(
  'C — the sold size is still live and simply never had a link',
  {
    variants: [
      { $id: 'small', menu_item_id: 'club', label: 'Small', active: true },
      { $id: 'largeB', menu_item_id: 'club', label: 'Large', active: true },
    ],
    recipes: [],
    ingredients: shelves,
    soldVariant: 'largeB',
  },
)]);

results.push(['D the sold size row is GONE from the database', await scenario(
  'D — the size was deleted outright, so the sale names a size that does not exist',
  {
    variants: [{ $id: 'small', menu_item_id: 'club', label: 'Small', active: true }],
    recipes: [],
    ingredients: shelves,
    soldVariant: 'largeB',
  },
)]);

results.push(['E shelf named without the separator', await scenario(
  'E — the shelf is called "Club Large", not "Club · Large"',
  {
    variants: [
      { $id: 'small', menu_item_id: 'club', label: 'Small', active: true },
      { $id: 'largeB', menu_item_id: 'club', label: 'Large', active: false },
    ],
    recipes: [],
    ingredients: [{ ...shelves[0], name: 'Club Large' }, shelves[1]],
    soldVariant: 'largeB',
  },
)]);

/* ------------------------------------------------------ pressing it twice */

console.log('\n=== F — the repair and the catch-up, pressed twice ===');
{
  __reset();
  __seed('stock_locations', [
    { $id: 'counter', venue_id: 'main', name: 'Bar counter', kind: 'counter', module: 'bar', active: true },
  ]);
  __seed('ingredients', shelves);
  __seed('stock_levels', shelves.map((i, n) => ({
    $id: `lvl${n}`, ingredient_id: i.$id, location_id: 'counter', qty: i.current_qty,
  })));
  __seed('menu_items', [{ $id: 'club', venue_id: 'main', name: 'Club', module: 'bar', active: true }]);
  __seed('product_variants', [
    { $id: 'small', menu_item_id: 'club', label: 'Small', active: true },
    { $id: 'largeB', menu_item_id: 'club', label: 'Large', active: false },
  ]);
  __seed('recipes', []);
  __seed('shifts', [{ $id: 'sh1', venue_id: 'main', module: 'bar', status: 'OPEN' }]);
  __seed('orders', [{ $id: 'o1', venue_id: 'main', shift_id: 'sh1', module: 'bar', status: 'PAID' }]);
  __seed('order_items', [{
    $id: 'li1', order_id: 'o1', menu_item_id: 'club', variant_id: 'largeB',
    name_snapshot: 'Club', variant_label: 'Large', qty: 8, line_total: 8000,
  }]);

  for (let n = 1; n <= 3; n += 1) {
    await relinkShelves('main', 'sh1');
    const run = await pourMissedSales({ venueId: 'main', shiftId: 'sh1', module: 'bar', userId: 'u1' });
    const sheet = await barCountSheet('main');
    const large = sheet.find((r) => r.ingredientId === 'club-large');
    console.log(`   press ${n}: poured=${run.poured} lines=${run.lines} sheet=${large?.expected} `
      + `recipes=${__all('recipes').length}`);
  }
  const sheet = await barCountSheet('main');
  results.push(['F pressing it three times still lands on 40', ok(
    'after three presses', sheet.find((r) => r.ingredientId === 'club-large')?.expected, 40,
  )]);
  results.push(['F no duplicate links piled up', ok('recipe rows', __all('recipes').length, 2)]);
}

/* ------------------------------------- a drink whose sizes share one bottle */

console.log('\n=== G — a gin: single and double out of the same bottle ===');
{
  __reset();
  __seed('stock_locations', [
    { $id: 'counter', venue_id: 'main', name: 'Bar counter', kind: 'counter', module: 'bar', active: true },
  ]);
  __seed('ingredients', [{
    $id: 'gin-bottle', venue_id: 'main', name: 'Gin', module: 'bar', active: true,
    unit: 'cl', base_unit_cost: 50, current_qty: 100, count_each_shift: true,
  }]);
  __seed('stock_levels', [{ $id: 'l1', ingredient_id: 'gin-bottle', location_id: 'counter', qty: 100 }]);
  __seed('menu_items', [{ $id: 'gin', venue_id: 'main', name: 'Gin', module: 'bar', active: true }]);
  __seed('product_variants', [
    { $id: 'single', menu_item_id: 'gin', label: 'Single', active: true },
    { $id: 'double', menu_item_id: 'gin', label: 'Double', active: true },
  ]);
  // The drink's own recipe, which every size falls back to. Nothing is broken.
  __seed('recipes', [{
    $id: 'r1', menu_item_id: 'gin', variant_id: '', addon_option_id: '',
    ingredient_id: 'gin-bottle', qty_per_unit: 5, wastage_bp: 0,
  }]);
  __seed('shifts', [{ $id: 'sh1', venue_id: 'main', module: 'bar', status: 'OPEN' }]);
  __seed('orders', [{ $id: 'o1', venue_id: 'main', shift_id: 'sh1', module: 'bar', status: 'PAID' }]);
  __seed('order_items', [{
    $id: 'li1', order_id: 'o1', menu_item_id: 'gin', variant_id: 'double',
    name_snapshot: 'Gin', variant_label: 'Double', qty: 2, line_total: 2000,
  }]);

  const plan = await relinkShelves('main', 'sh1');
  results.push(['G a working drink is left completely alone', ok(
    'nothing planned', [plan.repoint.length, plan.release.length, plan.adopt.length], [0, 0, 0],
  )]);
  await pourMissedSales({ venueId: 'main', shiftId: 'sh1', module: 'bar', userId: 'u1' });
  const sheet = await barCountSheet('main');
  results.push(['G it pours the gin, once, off the gin', ok(
    'gin level', sheet.find((r) => r.ingredientId === 'gin-bottle')?.expected, 90,
  )]);
}

/* --------------------------------- Sprite: a drink whose sizes are all gone */

console.log('\n=== H — Sprite: sizes gone, the link left behind, sold plain ===');
{
  __reset();
  __seed('stock_locations', [
    { $id: 'counter', venue_id: 'main', name: 'Bar counter', kind: 'counter', module: 'bar', active: true },
  ]);
  __seed('ingredients', [{
    $id: 'sprite', venue_id: 'main', name: 'Sprite', module: 'bar', active: true,
    unit: 'bottle', base_unit_cost: 500, current_qty: 30, count_each_shift: true,
  }]);
  __seed('stock_levels', [{ $id: 'l1', ingredient_id: 'sprite', location_id: 'counter', qty: 30 }]);
  __seed('menu_items', [{ $id: 'sp', venue_id: 'main', name: 'Sprite', module: 'bar', active: true }]);
  __seed('product_variants', []);
  __seed('recipes', [{
    $id: 'r1', menu_item_id: 'sp', variant_id: 'long-gone', addon_option_id: '',
    ingredient_id: 'sprite', qty_per_unit: 1, wastage_bp: 0,
  }]);
  __seed('shifts', [{ $id: 'sh1', venue_id: 'main', module: 'bar', status: 'OPEN' }]);
  __seed('orders', [{ $id: 'o1', venue_id: 'main', shift_id: 'sh1', module: 'bar', status: 'PAID' }]);
  __seed('order_items', [{
    $id: 'li1', order_id: 'o1', menu_item_id: 'sp', variant_id: '',
    name_snapshot: 'Sprite', variant_label: '', qty: 7, line_total: 7000,
  }]);

  const un = await unpouredForShift('main', 'sh1', 'bar');
  console.log(`   unpoured: ${JSON.stringify(un.map((u) => [u.name, u.qty, u.reason]))}`);
  const plan = await relinkShelves('main', 'sh1');
  console.log(`   release=${plan.release.length} adopt=${plan.adopt.length}`);
  await pourMissedSales({ venueId: 'main', shiftId: 'sh1', module: 'bar', userId: 'u1' });
  const sheet = await barCountSheet('main');
  results.push(['H Sprite comes down by seven', ok(
    'sprite level', sheet.find((r) => r.ingredientId === 'sprite')?.expected, 23,
  )]);
  results.push(['H and a plain sale now pours by itself', ok(
    'still unpoured', (await unpouredForShift('main', 'sh1', 'bar')).length, 0,
  )]);
}

/* ------------------- filing a count against a database missing a column */

console.log('\n=== I — the count itself, on a database without the approval column ===');
{
  __reset();
  /*
    Exactly what was on the screen: "23 lines did not save. Nothing else has
    been touched — try the count again." Every line of a completed count was
    refused because the approval hold needs a column an admin has to provision,
    and Appwrite refuses a whole document for one attribute it does not know.
  */
  __missingColumns('shift_stock_checks', ['applied', 'approved_by', 'approved_at']);
  __seed('stock_locations', [
    { $id: 'counter', venue_id: 'main', name: 'Bar counter', kind: 'counter', module: 'bar', active: true },
  ]);
  __seed('ingredients', shelves);
  __seed('stock_levels', shelves.map((i, n) => ({
    $id: `lvl${n}`, ingredient_id: i.$id, location_id: 'counter', qty: i.current_qty,
  })));
  __seed('shifts', [{ $id: 'sh1', venue_id: 'main', module: 'bar', status: 'OPEN' }]);

  const sheet = await barCountSheet('main');
  const out = await saveBarCount({
    venueId: 'main',
    shiftId: 'sh1',
    phase: 'open',
    userId: 'u1',
    lines: sheet.map((r) => ({
      ...r,
      // One line matches, one is three short — so both paths are exercised.
      countedText: r.ingredientId === 'club-large' ? String(r.expected - 3) : String(r.expected),
    })),
  });
  console.log(`   saved: ${JSON.stringify(out)}`);

  results.push(['I the count saves instead of being refused wholesale', ok(
    'written / failed', [out.written, out.failed], [2, 0],
  )]);
  results.push(['I the difference is applied rather than silently held', ok(
    'unheld', out.unheld, 1,
  )]);
  results.push(['I and the shelf agrees with the record', ok(
    'club level',
    (await barCountSheet('main')).find((r) => r.ingredientId === 'club-large')?.expected,
    45,
  )]);
  results.push(['I the person is told the approval step is off', ok(
    'words mention provisioning', /Provision Appwrite/.test(String(unheldWords(out.unheld))), true,
  )]);
}

console.log('\n=== J — the same count once the database has the column ===');
{
  __reset();
  __seed('stock_locations', [
    { $id: 'counter', venue_id: 'main', name: 'Bar counter', kind: 'counter', module: 'bar', active: true },
  ]);
  __seed('ingredients', shelves);
  __seed('stock_levels', shelves.map((i, n) => ({
    $id: `lvl${n}`, ingredient_id: i.$id, location_id: 'counter', qty: i.current_qty,
  })));
  __seed('shifts', [{ $id: 'sh1', venue_id: 'main', module: 'bar', status: 'OPEN' }]);

  const sheet = await barCountSheet('main');
  const out = await saveBarCount({
    venueId: 'main',
    shiftId: 'sh1',
    phase: 'open',
    userId: 'u1',
    lines: sheet.map((r) => ({
      ...r,
      countedText: r.ingredientId === 'club-large' ? String(r.expected - 3) : String(r.expected),
    })),
  });
  results.push(['J the difference waits for an admin', ok(
    'pending / unheld', [out.pending, out.unheld], [1, 0],
  )]);
  results.push(['J and the shelf has not moved yet', ok(
    'club level',
    (await barCountSheet('main')).find((r) => r.ingredientId === 'club-large')?.expected,
    48,
  )]);
}

console.log('\n=== J3 — A store-room surplus waits in Suspense too, and is on To do until traced ===');
{
  __reset();
  __seed('stock_locations', [
    { $id: 'counter', venue_id: 'main', name: 'Bar counter', kind: 'counter', module: 'bar', active: true },
    { $id: 'back', venue_id: 'main', name: 'Back store', kind: 'store', module: 'bar', active: true },
  ]);
  __seed('ingredients', shelves.map((i) => ({ ...i, current_qty: i.current_qty + 10 })));
  __seed('stock_levels', shelves.flatMap((i, n) => [
    { $id: `c${n}`, ingredient_id: i.$id, location_id: 'counter', qty: i.current_qty },
    { $id: `b${n}`, ingredient_id: i.$id, location_id: 'back', qty: 10 },
  ]));
  const sheet = await barCountSheet('main', 'back');
  // Four more Large in the back store than the books say: held for an admin, as a store count is.
  const out = await saveBarCount({
    venueId: 'main', locationId: 'back', phase: 'close', userId: 'u-esi',
    lines: sheet.map((r) => ({ ...r, countedText: r.ingredientId === 'club-large' ? String(r.expected + 4) : String(r.expected) })),
  });
  results.push(['J3 held for an admin, nothing parked yet', ok(
    'pending / suspense rows', [out.pending, (__all('stock_levels') as any[]).filter((l) => l.location_id === 'suspense_bar').length], [1, 0],
  )]);
  await approveBarCount({ venueId: 'main', shiftId: storeCountId('back'), phase: 'close', userId: 'u-admin' });
  const level = (loc: string, id = 'club-large') => (__all('stock_levels') as any[]).find((l) => l.location_id === loc && l.ingredient_id === id)?.qty;
  const total = () => (__all('ingredients') as any[]).find((i) => i.$id === 'club-large')?.current_qty;
  results.push(['J3 agreed: the store reads what was counted, Suspense holds the four, the total is unchanged', ok(
    'back / suspense / total', [level('back'), level('suspense_bar'), total()], [14, -4, 58],
  )]);
  const park = (__all('stock_movements') as any[]).find((m) => m.ref_type === 'count_surplus');
  results.push(['J3 the park remembers which place counted it', ok('to_location_id', park?.to_location_id, 'back')]);
  const todo = (await loadWaiting('main', String)).items.filter((i) => i.kind === 'suspense');
  results.push(['J3 on To do, one row', ok('rows', todo.map((i) => [i.id, i.title]), [['suspense:bar:club-large', 'Club · Large: 4 bottle to trace']])]);
  // A later count of the bar found it four short: they had come back from the bar unrecorded.
  await traceSuspense({
    venueId: 'main', module: 'bar', ingredientId: 'club-large', name: 'Club · Large', unit: 'bottle',
    qty: 4, waiting: -4, how: 'counted', storeId: 'counter', storeName: 'Bar counter', userId: 'u-admin',
  });
  results.push(['J3 traced as already counted off: Suspense clears, the total is what is there', ok(
    'suspense / total', [level('suspense_bar'), total()], [0, 62],
  )]);
  results.push(['J3 and To do is clear', ok(
    'rows', (await loadWaiting('main', String)).items.filter((i) => i.kind === 'suspense').length, 0,
  )]);
}

console.log('\n=== J4 — A spend reported from a box link waits on To do, and is recorded or refused ===');
{
  __reset();
  __seed('imprest_floats', [{ $id: 'bx', venue_id: 'main', name: 'Bar petty cash', module: 'bar', fixed_amount: 50000, active: true, sort: 0 }]);
  const code = await makeBoxLink('bx', 'u-admin', 'BarP42');
  const box = (__all('imprest_floats') as any[])[0];
  results.push(['J4 the link keeps its code, and the hash the server looks for', ok('code / hash', [code, box.link_code, box.link_hash === await boxTokenHash('barp42')], ['barp42', 'barp42', true])]);
  __seed('imprest_floats', [{ $id: 'bx2', venue_id: 'main', name: 'Kitchen petty cash', module: 'kitchen', fixed_amount: 30000, active: true, sort: 1 }]);
  let clash = '';
  await makeBoxLink('bx2', 'u-admin', 'barp42').catch((e: Error) => { clash = e.message; });
  results.push(['J4 two boxes cannot share a link', ok('refused', /Another box/.test(clash), true)]);
  __seed('box_reports', [
    { $id: 'r1', venue_id: 'main', float_id: 'bx', module: 'bar', status: 'waiting', payee: 'A Drinks Depot', supplier_id: 's1', total: 21000, reported_by: 'Esi Test', bought_on: '2026-12-01',
      lines: JSON.stringify([{ ingredient_id: 'club', name: 'Club beer', unit: 'bottle', buy_key: 'pack', qty: 2, unit_price: 9600, total: 19200 }, { ingredient_id: 'lime', name: 'Limes', unit: 'each', buy_key: 'unit', qty: 12, unit_price: 150, total: 1800 }]) },
    { $id: 'r2', venue_id: 'main', float_id: 'bx', module: 'bar', status: 'waiting', payee: 'Taxi rank', total: 3000, reported_by: 'Esi Test', lines: '[]' },
  ]);
  const rows = (await loadWaiting('main', String)).items.filter((i) => i.kind === 'box_report');
  results.push(['J4 each report is a row on To do, worth its total', ok('rows', rows.map((r) => [r.title, r.value]), [
    ['Bar petty cash: 2 items from A Drinks Depot', 21000], ['Bar petty cash: a spend from Taxi rank', 3000],
  ])]);
  await markBoxReportRecorded('r1', 'u-mgr', 'exp-9');
  await refuseBoxReport('r2', 'u-mgr', 'No receipt and nobody remembers it');
  const after = __all('box_reports') as any[];
  results.push(['J4 recorded and refused, with who and why', ok('after', after.map((r) => [r.status, r.expense_id ?? '', r.decided_note ?? '']), [
    ['recorded', 'exp-9', ''], ['refused', '', 'No receipt and nobody remembers it'],
  ])]);
  results.push(['J4 and To do is clear', ok('rows', (await loadWaiting('main', String)).items.filter((i) => i.kind === 'box_report').length, 0)]);
}

console.log('\n=== J5 — A holder changes a sent spend: nothing moves until an admin approves, then all of it is corrected ===');
{
  __reset();
  __seed('stock_locations', [
    { $id: 'counter', venue_id: 'main', name: 'Bar counter', kind: 'counter', module: 'bar', active: true },
    { $id: 'store', venue_id: 'main', name: 'Bar store', kind: 'store', module: 'bar', active: true },
  ]);
  __seed('ingredients', [
    { $id: 'tonic', venue_id: 'main', name: 'Tonic water', module: 'bar', unit: 'bottle', pack_size: 24, pack_name: 'crate', base_unit_cost: 400, current_qty: 72, active: true },
    { $id: 'lime', venue_id: 'main', name: 'Limes', module: 'bar', unit: 'each', base_unit_cost: 150, current_qty: 10, active: true },
    { $id: 'club', venue_id: 'main', name: 'Club beer', module: 'bar', unit: 'bottle', base_unit_cost: 500, current_qty: 0, active: true },
  ]);
  __seed('stock_levels', [
    { $id: 'l1', ingredient_id: 'tonic', location_id: 'store', qty: 48 }, { $id: 'l2', ingredient_id: 'tonic', location_id: 'counter', qty: 24 },
    { $id: 'l3', ingredient_id: 'lime', location_id: 'store', qty: 10 },
  ]);
  __seed('imprest_floats', [{ $id: 'bx', venue_id: 'main', name: 'Bar petty cash', module: 'bar', fixed_amount: 50000, active: true, sort: 0 }]);
  __seed('shift_expenses', [{ $id: 'e1', venue_id: 'main', shift_id: '', module: 'bar', amount: 20700, imprest_float_id: 'bx', source: 'box', approval_status: 'approved', supplier_id: 's1', paid_to_kind: 'supplier', payee: 'A Drinks Depot', note: 'Reported by Esi' }]);
  __seed('expense_items', [
    { $id: 'i1', expense_id: 'e1', ingredient_id: 'tonic', name_snapshot: 'Tonic water', qty: 48, unit_cost: 400, line_total: 19200, stocked: true },
    { $id: 'i2', expense_id: 'e1', ingredient_id: 'lime', name_snapshot: 'Limes', qty: 10, unit_cost: 150, line_total: 1500, stocked: true },
  ]);
  __seed('imprest_movements', [
    { $id: 'm0', venue_id: 'main', float_id: 'bx', amount: 50000, kind: 'top_up', created_by: 'u', occurred_at: '2026-12-01T08:00:00Z' },
    { $id: 'm1', venue_id: 'main', float_id: 'bx', amount: -20700, kind: 'spend', ref_type: 'expense', ref_id: 'e1', created_by: 'box_link', occurred_at: '2026-12-01T09:00:00Z' },
  ]);
  const was = [
    { ingredient_id: 'tonic', name: 'Tonic water', unit: 'bottle', buy_key: 'pack', qty: 2, unit_price: 9600, total: 19200 },
    { ingredient_id: 'lime', name: 'Limes', unit: 'each', buy_key: 'unit', qty: 10, unit_price: 150, total: 1500 },
  ];
  const wouldBe = [was[0], { ...was[1], qty: 8, total: 1200 }, { ingredient_id: 'club', name: 'Club beer', unit: 'bottle', buy_key: 'unit', qty: 6, unit_price: 500, total: 3000 }];
  const editJson = (over = {}) => JSON.stringify({ supplierId: 's1', payee: 'A Drinks Depot', boughtOn: '2026-12-01', note: '', reason: '8 limes, and 6 Club I forgot', lines: wouldBe, total: 23400, files: ['f1'], by: 'Esi Test', at: '2026-12-02T10:00:00Z', ...over });
  __seed('box_reports', [
    { $id: 'r1', venue_id: 'main', float_id: 'bx', module: 'bar', status: 'recorded', expense_id: 'e1', supplier_id: 's1', payee: 'A Drinks Depot', bought_on: '2026-12-01', lines: JSON.stringify(was), total: 20700, reported_by: 'Esi Test', files: '[]', edit_status: 'waiting', edit_json: editJson() },
    { $id: 'r2', venue_id: 'main', float_id: 'bx', module: 'bar', status: 'recorded', expense_id: 'e9', lines: '[]', total: 1000, edit_status: 'waiting', edit_json: editJson({ total: 1, reason: 'Make it cheaper' }) },
  ]);
  const todo = (await loadWaiting('main', (n: number) => `GH₵${(n / 100).toFixed(2)}`)).items.filter((i) => i.kind === 'box_edit');
  results.push(['J5 each change waiting is a row on To do', ok('rows', todo.map((i) => i.id).sort(), ['boxedit:r1', 'boxedit:r2'])]);

  const { moved } = await applyBoxEdit('r1', 'u-admin');
  const items = (__all('expense_items') as any[]).filter((i) => i.expense_id === 'e1').map((i) => [i.ingredient_id, i.qty, i.line_total]).sort();
  results.push(['J5 approved: the item lines are what the holder now says', ok('items', items, [['club', 6, 3000], ['lime', 8, 1200], ['tonic', 48, 19200]])]);
  const moves = (__all('stock_movements') as any[]).map((m) => [m.ingredient_id, m.qty_delta, m.location_id, m.ref_id]).sort();
  results.push(['J5 the shelf moves by the difference, in the store room', ok('moves', [moved, moves], [2, [['club', 6, 'store', 'e1'], ['lime', -2, 'store', 'e1']]])]);
  const lvl = (id: string) => (__all('stock_levels') as any[]).find((l) => l.ingredient_id === id && l.location_id === 'store')?.qty;
  const total = (id: string) => (__all('ingredients') as any[]).find((i) => i.$id === id)?.current_qty;
  results.push(['J5 and the levels and totals follow', ok('levels', [lvl('lime'), total('lime'), lvl('club'), total('club'), total('tonic')], [8, 8, 6, 6, 72])]);
  const spend = (__all('shift_expenses') as any[]).find((e) => e.$id === 'e1');
  results.push(['J5 the spend is corrected, with the reason in its note', ok('spend', [spend.amount, /changed: 8 limes, and 6 Club I forgot/.test(spend.note), spend.receipt_file_id, spend.spent_on], [23400, true, 'f1', '2026-12-01'])]);
  const box = (__all('imprest_movements') as any[]).filter((m) => m.float_id === 'bx').reduce((s, m) => s + m.amount, 0);
  results.push(['J5 the box comes down by the difference', ok('box', box, 50000 - 23400)]);
  const r1 = (__all('box_reports') as any[]).find((r) => r.$id === 'r1');
  results.push(['J5 the report now shows the change, approved', ok('report', [r1.edit_status, r1.total, JSON.parse(r1.lines).length, JSON.parse(r1.files)], ['approved', 23400, 3, ['f1']])]);
  let again = '';
  await applyBoxEdit('r1', 'u-admin').catch((e: Error) => { again = e.message; });
  results.push(['J5 a change is applied once', ok('again', /already been decided/.test(again), true)]);

  await refuseBoxEdit('r2', 'u-admin', 'Keep the receipt price');
  const r2 = (__all('box_reports') as any[]).find((r) => r.$id === 'r2');
  results.push(['J5 refused: nothing moves, and the reason is kept for the holder', ok('refused', [r2.edit_status, r2.edit_decided_note, r2.total], ['refused', 'Keep the receipt price', 1000])]);
  results.push(['J5 and To do is clear', ok('rows', (await loadWaiting('main', String)).items.filter((i) => i.kind === 'box_edit').length, 0)]);
}

console.log('\n=== J2 — Count differences on: the count takes effect, and the server charges it, not final ===');
{
  __reset();
  __seed('feature_flags', [{ $id: 'ff-cc', key: 'count_charges', enabled: true, config: '{"answer_hours":24}' }]);
  __seed('stock_locations', [
    { $id: 'counter', venue_id: 'main', name: 'Bar counter', kind: 'counter', module: 'bar', active: true },
  ]);
  __seed('ingredients', shelves);
  __seed('stock_levels', shelves.map((i, n) => ({
    $id: `lvl${n}`, ingredient_id: i.$id, location_id: 'counter', qty: i.current_qty,
  })));
  __seed('staff_profiles', [{ $id: 'p-regina', user_id: 'u1', display_name: 'Regina Test', role: 'cashier', active: true }]);
  __seed('shifts', [{ $id: 'sh1', venue_id: 'main', module: 'bar', status: 'open', opened_by: 'u1', opened_at: '2026-11-03T08:00:00.000Z' }]);
  // What the Large and the Small sell for, so the shortfall is priced as a sale.
  __seed('menu_items', [{ $id: 'm-large', price: 1500 }, { $id: 'm-small', price: 1000 }]);
  __seed('recipes', [
    { $id: 'r1', menu_item_id: 'm-large', ingredient_id: 'club-large', qty_per_unit: 1 },
    { $id: 'r2', menu_item_id: 'm-small', ingredient_id: 'club-small', qty_per_unit: 1 },
  ]);

  const sheet = await barCountSheet('main');
  const out = await saveBarCount({
    venueId: 'main',
    shiftId: 'sh1',
    phase: 'close',
    userId: 'u1',
    lines: sheet.map((r) => ({
      ...r,
      // Three Large short, one Small over.
      countedText: r.ingredientId === 'club-large' ? String(r.expected - 3) : String(r.expected + 1),
    })),
  });
  results.push(['J2 nothing waits for an admin', ok('pending / tookEffect', [out.pending, out.tookEffect], [0, true])]);
  results.push(['J2 the shelf moved on save', ok(
    'club levels',
    (await barCountSheet('main')).map((r) => [r.ingredientId, r.expected]),
    [['club-large', 45], ['club-small', 13]],
  )]);
  const notices = __all('approval_notices') as any[];
  results.push(['J2 one notice, for the server', ok('kinds', notices.map((n) => n.kind), ['count_charge'])]);
  // The Small over waits in Suspense: the bar reads 13, Suspense -1, and the business still owns 12.
  const parkedSmall = (__all('stock_levels') as any[]).find((l) => l.location_id === 'suspense_bar' && l.ingredient_id === 'club-small');
  const small = (__all('ingredients') as any[]).find((i) => i.$id === 'club-small');
  results.push(['J2 the surplus is parked in Suspense, the total unchanged', ok(
    'suspense / total', [parkedSmall?.qty, small?.current_qty], [-1, 12],
  )]);

  let made = 0;
  const raised = await raiseCountCharge({
    db, DB_ID, Query, newId: () => `cc${(made += 1)}`, readableBy: (u: string) => `read("user:${u}")`,
    money: (n: number) => String(n), log: () => undefined, error: () => undefined,
  }, notices[0], { now: '2026-11-03T22:40:00.000Z' });
  const charge = (__all('staff_charges') as any[])[0];
  results.push(['J2 charged to whoever ran the shift, at selling price, the short in full', ok(
    'charge', [raised.ok, charge?.person_id, charge?.amount, charge?.decision, charge?.answer_by],
    [true, 'p-regina', 3 * 1500, 'pending', '2026-11-04T22:40:00.000Z'],
  )]);

  // Agreed to be put back: the next drawer expects it, on its own line.
  const shift = (__all('shifts') as any[])[0];
  const methods = [{ $id: 'cash', kind: 'cash', counted_at_close: true, enabled: true, name: 'Cash', venue_id: 'main' }] as any[];
  const t = await expectedTakings({ ...shift, opening_floats: '{}' }, methods, [{ charge_id: charge.$id, amount: charge.amount, method_id: 'cash' }]);
  results.push(['J2 a put-back is expected in the drawer, and said apart', ok(
    'expected / put back', [t.byMethod.cash, t.putBackTotal], [4500, 4500],
  )]);
}

/* ---------------------------------- taking a line off a bill that has poured */

console.log('\n=== K — a drink taken off a bill puts the bottle back ===');
{
  __reset();
  __seed('stock_locations', [
    { $id: 'counter', venue_id: 'main', name: 'Bar counter', kind: 'counter', module: 'bar', active: true },
  ]);
  __seed('ingredients', shelves);
  __seed('stock_levels', shelves.map((i, n) => ({
    $id: `lvl${n}`, ingredient_id: i.$id, location_id: 'counter', qty: i.current_qty,
  })));
  __seed('menu_items', [{ $id: 'club', venue_id: 'main', name: 'Club', module: 'bar', active: true }]);
  __seed('product_variants', [{ $id: 'large', menu_item_id: 'club', label: 'Large', active: true }]);
  __seed('recipes', [{
    $id: 'r1', menu_item_id: 'club', variant_id: 'large', addon_option_id: '',
    ingredient_id: 'club-large', qty_per_unit: 1, wastage_bp: 0,
  }]);
  __seed('shifts', [{ $id: 'sh1', venue_id: 'main', module: 'bar', status: 'OPEN' }]);
  __seed('orders', [{
    $id: 'o1', venue_id: 'main', shift_id: 'sh1', module: 'bar', status: 'PAID', order_no: 'ORD0543',
    subtotal: 8000, total: 8000, discount_total: 0,
  }]);
  __seed('order_items', [{
    $id: 'li1', order_id: 'o1', venue_id: 'main', menu_item_id: 'club', variant_id: 'large',
    name_snapshot: 'Club', variant_label: 'Large', qty: 8, unit_price: 1000, line_total: 8000,
    status: 'served',
  }]);

  // The sale actually poured, which is the only case a put-back applies to.
  await pourMissedSales({ venueId: 'main', shiftId: 'sh1', module: 'bar', userId: 'u1' });
  const afterSale = await barCountSheet('main');
  results.push(['K the sale took eight bottles off', ok(
    'club level', afterSale.find((r) => r.ingredientId === 'club-large')?.expected, 40,
  )]);

  // And now an admin takes the line off the bill entirely.
  const order = (__all('orders')[0]) as any;
  const lines = __all('order_items') as any[];
  await applyQuantityCorrection({
    order,
    lines,
    quantities: { li1: 0 },
    settings: { tax_bp: 0, service_charge_bp: 0, currency_code: 'GHS', currency_decimals: 2 } as any,
    actor: { id: 'admin', role: 'admin' },
    reason: 'Rung up on the wrong table',
    taken: 0,
    module: 'bar',
  });

  const afterRemoval = await barCountSheet('main');
  results.push(['K removing the line puts all eight back', ok(
    'club level', afterRemoval.find((r) => r.ingredientId === 'club-large')?.expected, 48,
  )]);
  results.push(['K and the bill is worth nothing', ok(
    'line + order total',
    [(__all('order_items')[0] as any).line_total, (__all('orders')[0] as any).total],
    [0, 0],
  )]);
  results.push(['K the correction is on the record', ok(
    'audit action',
    (__all('audit_log')[0] as any)?.action,
    'order_quantity_corrected',
  )]);
}

console.log('\n=== L — a line that never poured is not put back twice ===');
{
  __reset();
  __seed('stock_locations', [
    { $id: 'counter', venue_id: 'main', name: 'Bar counter', kind: 'counter', module: 'bar', active: true },
  ]);
  __seed('ingredients', shelves);
  __seed('stock_levels', shelves.map((i, n) => ({
    $id: `lvl${n}`, ingredient_id: i.$id, location_id: 'counter', qty: i.current_qty,
  })));
  __seed('menu_items', [{ $id: 'club', venue_id: 'main', name: 'Club', module: 'bar', active: true }]);
  __seed('product_variants', [{ $id: 'large', menu_item_id: 'club', label: 'Large', active: true }]);
  __seed('recipes', [{
    $id: 'r1', menu_item_id: 'club', variant_id: 'large', addon_option_id: '',
    ingredient_id: 'club-large', qty_per_unit: 1, wastage_bp: 0,
  }]);
  __seed('shifts', [{ $id: 'sh1', venue_id: 'main', module: 'bar', status: 'OPEN' }]);
  __seed('orders', [{
    $id: 'o1', venue_id: 'main', shift_id: 'sh1', module: 'bar', status: 'ACCEPTED', order_no: 'ORD0544',
    subtotal: 8000, total: 8000, discount_total: 0,
  }]);
  __seed('order_items', [{
    $id: 'li1', order_id: 'o1', venue_id: 'main', menu_item_id: 'club', variant_id: 'large',
    name_snapshot: 'Club', variant_label: 'Large', qty: 8, unit_price: 1000, line_total: 8000,
    status: 'queued',
  }]);

  /*
    Nothing has come off a bill that was never paid. Putting stock back here
    would credit a shelf that never lost it — and would leave the real pour,
    when it runs, thinking it had already happened.
  */
  await applyQuantityCorrection({
    order: __all('orders')[0] as any,
    lines: __all('order_items') as any[],
    quantities: { li1: 0 },
    settings: { tax_bp: 0, service_charge_bp: 0, currency_code: 'GHS', currency_decimals: 2 } as any,
    actor: { id: 'admin', role: 'admin' },
    reason: 'Duplicate',
    taken: 0,
    module: 'bar',
  });

  const sheet = await barCountSheet('main');
  results.push(['L a shelf that never moved is not credited', ok(
    'club level', sheet.find((r) => r.ingredientId === 'club-large')?.expected, 48,
  )]);
  results.push(['L and no movement was invented', ok(
    'movements', __all('stock_movements').length, 0,
  )]);
}

console.log('\n=== K2 — filing a held count raises exactly one notice ===');
{
  __reset();
  __seed('stock_locations', [
    { $id: 'counter', venue_id: 'main', name: 'Bar counter', kind: 'counter', module: 'bar', active: true },
  ]);
  __seed('ingredients', shelves);
  __seed('stock_levels', shelves.map((i, n) => ({
    $id: `lvl${n}`, ingredient_id: i.$id, location_id: 'counter', qty: i.current_qty,
  })));
  __seed('shifts', [{ $id: 'sh1', venue_id: 'main', module: 'bar', status: 'OPEN' }]);

  const sheet = await barCountSheet('main');
  // Two shelves short, so the count is held and somebody has to be told.
  const out = await saveBarCount({
    venueId: 'main',
    shiftId: 'sh1',
    phase: 'close',
    userId: 'regina',
    lines: sheet.map((r) => ({ ...r, countedText: String(r.expected - 2) })),
  });

  const notices = __all('approval_notices') as any[];
  results.push(['K2 one notice for the whole count, not one per line', ok(
    'notices / held lines', [notices.length, out.pending], [1, 2],
  )]);
  results.push(['K2 it carries the totals the count actually found', ok(
    'kind / lines / shift',
    [notices[0]?.kind, notices[0]?.lines, notices[0]?.shift_id, notices[0]?.counted_by],
    ['bar_count', 2, 'sh1', 'regina'],
  )]);
  results.push(['K2 and it has not been marked sent by the thing that wrote it', ok(
    'sent_at', notices[0]?.sent_at ?? null, null,
  )]);
}

console.log('\n=== K3 — a count that matched tells nobody ===');
{
  __reset();
  __seed('stock_locations', [
    { $id: 'counter', venue_id: 'main', name: 'Bar counter', kind: 'counter', module: 'bar', active: true },
  ]);
  __seed('ingredients', shelves);
  __seed('stock_levels', shelves.map((i, n) => ({
    $id: `lvl${n}`, ingredient_id: i.$id, location_id: 'counter', qty: i.current_qty,
  })));
  __seed('shifts', [{ $id: 'sh1', venue_id: 'main', module: 'bar', status: 'OPEN' }]);

  const sheet = await barCountSheet('main');
  await saveBarCount({
    venueId: 'main',
    shiftId: 'sh1',
    phase: 'close',
    userId: 'regina',
    // Everything as expected. Nothing is held, so nothing needs approving.
    lines: sheet.map((r) => ({ ...r, countedText: String(r.expected) })),
  });
  results.push(['K3 a count with no difference raises nothing', ok(
    'notices', (__all('approval_notices') as any[]).length, 0,
  )]);
}

/* ------------------ a till that was switched off, and whether it was counted in */

console.log('\n=== N — a till reopened after a count in does not ask for it again ===');
{
  /*
    What the till asks the moment it boots with a shift already running. The
    bar counted in at six; the tablet was switched off at nine and on again at
    ten. The answer has to be "yes, counted" — and when the tablet cannot reach
    the server yet, which is the usual state of a tablet that has just been
    switched on, it has to be "cannot tell", never "no".
  */
  __reset();
  __seed('stock_locations', [
    { $id: 'counter', venue_id: 'main', name: 'Bar counter', kind: 'counter', module: 'bar', active: true },
  ]);
  __seed('ingredients', shelves);
  __seed('stock_levels', shelves.map((i, n) => ({
    $id: `lvl${n}`, ingredient_id: i.$id, location_id: 'counter', qty: i.current_qty,
  })));
  __seed('shifts', [{ $id: 'sh1', venue_id: 'main', module: 'bar', status: 'open' }]);

  results.push(['N before anybody counts, the shift is not counted in', ok(
    'counted in', await hasOpeningCount('sh1'), false,
  )]);

  // Counted in, and everything on the shelf was exactly as expected — the
  // commonest count there is, and one that changes no figure anywhere.
  const sheet = await barCountSheet('main');
  const filed = await saveBarCount({
    venueId: 'main', shiftId: 'sh1', phase: 'open', userId: 'regina',
    lines: sheet.map((r) => ({ ...r, countedText: String(r.expected) })),
  });
  results.push(['N a count that matched still files every line', ok('written', filed.written, sheet.length)]);
  results.push(['N reopened with the server there: counted in', ok(
    'counted in', await hasOpeningCount('sh1'), true,
  )]);

  // Switched off, switched on, no wifi yet.
  __unreachable(true);
  results.push(['N reopened with no network: "cannot tell", not "no"', ok(
    'counted in', await hasOpeningCount('sh1'), null,
  )]);
  __unreachable(false);
}

/* ------------------------------------ a market run, and where it lands */

console.log('\n=== O — a market run posts its bottles to stock and its taxi to transport ===');
{
  /*
    The double charge this closes: filed under "Supplies", a market run used
    to be charged to expenses on the day and again as cost of sales at close.
    The lines now decide. And the server does the posting, from the row the
    till saved: the same rows, the notify function's code, fake database.
  */
  __reset();
  __seed('expense_categories', [
    { $id: 'c1', key: 'supplies', name: 'Supplies', account_code: '6000' },
    { $id: 'c2', key: 'transport', name: 'Transport', account_code: '6010' },
  ]);
  __seed('shift_expenses', [{
    $id: 'e1', venue_id: 'main', shift_id: 'sh5', amount: 27_620, module: 'bar', category_key: 'supplies',
    created_by: 'regina', approval_status: 'pending',
  }]);
  __seed('expense_items', [
    { $id: 'i1', expense_id: 'e1', stocked: true, line_total: 24_000 },   // Club · Large, 24 bottles
    { $id: 'i2', expense_id: 'e1', stocked: true, line_total: 3_600 },    // Tonic
    { $id: 'i3', expense_id: 'e1', stocked: false, line_total: 20 },      // the taxi, an overhead line
  ]);
  const spend = (__all('shift_expenses') as any[])[0];

  const first = await postSpend(server, spend);
  results.push(['O the bottles are stock, the taxi is not, cash out', ok(
    'lines', byAccount(linesOf(first.entryId)), { '1210': 27_600, '6000': 20, '1000': -27_620 },
  )]);

  // The event arrives again, and the shift close runs over it: nothing doubles.
  const again = await postSpend(server, spend);
  results.push(['O delivered twice, posted once', ok('second posting', [again.skipped, __all('journal_entries').length], ['already posted', 1])]);

  // Corrected a week later: the taxi was 120, not 20. The row changes, the books follow.
  await db.updateDocument(DB_ID, 'shift_expenses', 'e1', { amount: 27_720 });
  await db.updateDocument(DB_ID, 'expense_items', 'i3', { line_total: 120 });
  const fixed = await postSpend(server, (__all('shift_expenses') as any[])[0]);
  results.push(['O a correction moves the books to the new figure, in place', ok(
    'lines after', [fixed.corrected, byAccount(linesOf(first.entryId))], ['edited', { '1210': 27_600, '6000': 120, '1000': -27_720 }],
  )]);

  // Paid from the bank instead: the credit moves off the drawer.
  await db.updateDocument(DB_ID, 'shift_expenses', 'e1', { source: 'bank' });
  await postSpend(server, (__all('shift_expenses') as any[])[0]);
  results.push(['O paid by transfer, the money leaves the bank, not the till', ok(
    'credit', byAccount(linesOf(first.entryId))['1040'], -27_720,
  )]);

  // An admin deletes it: the entry is reversed, once, and nothing is left owing.
  const gone = (__all('shift_expenses') as any[])[0];
  const out = await unpostSpend(server, gone);
  const twice = await unpostSpend(server, gone);
  const net = (__all('journal_lines') as any[]).reduce((m: Record<string, number>, l: any) => {
    m[l.account_code] = (m[l.account_code] ?? 0) + l.debit - l.credit;
    return m;
  }, {});
  results.push(['O a deleted spend comes off the books, once', ok(
    'after delete', [out.reversed, twice.skipped, net['1210'], net['6000'], net['1040']],
    [true, 'nothing on the books', 0, 0, 0],
  )]);
}

/* ------------------------------------ the makers, in the shop's own books */

console.log('\n=== P — a craft shift keeps its commission and holds the rest for the makers ===');
{
  /*
    Before this, a craft sale was credited in full to Craft shop sales, no
    cost was posted, and a payout never reached the books. The shop's profit
    stood at the whole sale and the money paid to makers was invisible.
  */
  __reset();
  const makers = [{ $id: 'ama', commission_bp: 3000 }];
  const lines = [
    { consignor_id: 'ama', line_total: 20_000, qty: 2 },   // two stoles, 30% to the shop
    { consignor_id: '', line_total: 5_000, qty: 1 },       // the shop's own tote bag
  ];
  const share = makersShareOf(lines, makers, { default_commission_bp: 3000 });
  results.push(['P the makers are owed their share of what sold', ok('share', share, 14_000)]);

  const ids = await postShift({
    venueId: 'main', shiftId: 'sh9', postedBy: 'betty', module: 'craft',
    takings: { cash: 25_000, card: 0, mobile_money: 0, other: 0 },
    tips: 0, tax: 0, discounts: 0, cogs: 0, cashVariance: 0, makersShare: share, expenses: [],
  });
  const sales = (__all('journal_lines') as any[]).filter((l) => l.entry_id === ids[0]);
  const by = Object.fromEntries(sales.map((l) => [l.account_code, l.debit - l.credit]));
  results.push(['P cash in; commission is sales; the rest is owed to makers', ok(
    'lines', by, { '1000': 25_000, '4020': -11_000, '2400': -14_000 },
  )]);

  __seed('consignor_payouts', [{
    $id: 'p1', venue_id: 'main', consignor_id: 'ama', amount: 14_000, method: 'momo', reference: 'PAY-0001',
    paid_at: new Date().toISOString(), status: 'recorded', paid_by: 'micheal',
  }]);
  const payout = (__all('consignor_payouts') as any[])[0];
  const posted = await postPayoutRow(server, payout);
  results.push(['P paying the maker clears what was owed, from the wallet', ok(
    'lines', byAccount(linesOf(posted.entryId)), { '2400': 14_000, '1020': -14_000 },
  )]);
  results.push(['P a retried payout does not pay the books down twice', ok(
    'again', (await postPayoutRow(server, payout)).skipped, 'already posted',
  )]);

  // Reversed by an admin: the books give the money back.
  await db.updateDocument(DB_ID, 'consignor_payouts', 'p1', { status: 'reversed', reversed_reason: 'wrong maker' });
  await postPayoutRow(server, (__all('consignor_payouts') as any[])[0]);
  const owed = (__all('journal_lines') as any[]).filter((l) => l.account_code === '2400').reduce((s2, l) => s2 + l.debit - l.credit, 0);
  results.push(['P a reversed payout is owed again', ok('owed to makers', owed, -14_000)]);
}

/* ---------------------------------------- one dear bottle, and the shelf */

console.log('\n=== Q — a dear delivery moves the shelf’s cost by one bottle’s worth ===');
{
  __reset();
  __seed('ingredients', [{
    $id: 'club-large', venue_id: 'main', name: 'Club · Large', module: 'bar', active: true,
    unit: 'bottle', base_unit_cost: 850, current_qty: 40, count_each_shift: true,
  }]);
  const ing = (__all('ingredients') as any[])[0];
  await receiveStock({ venueId: 'main', ingredient: ing, qty: 1, unitCost: 1200, refType: 'expense', refId: 'e9' });
  const after = (__all('ingredients') as any[])[0];
  results.push(['Q the shelf is valued at the weighted average, not the last receipt', ok(
    'cost / last / qty', [after.base_unit_cost, after.last_unit_cost, after.current_qty], [859, 1200, 41],
  )]);
}

/* ----------------------------------- what a close leaves hanging, cleared */

console.log('\n=== R — settling up clears what the shift close left hanging ===');
{
  __reset();
  await postShift({
    venueId: 'main', shiftId: 'sh10', postedBy: 'kofi', module: 'kitchen',
    takings: { cash: 10_000, card: 0, mobile_money: 12_400, other: 0 },
    tips: 1_240, tax: 3_000, discounts: 0, cogs: 0, cashVariance: 0, expenses: [],
  });
  const b = await hanging('main');
  results.push(['R after a close, MoMo, tips and tax are all waiting', ok(
    'hanging', [b.card, b.momo, b.tips, b.tax, b.taxes], [0, 12_400, 1_240, 3_000, [{ account_code: '2100', name: 'VAT', amount: 3_000 }]],
  )]);

  await postSettlement('main', { kind: 'momo', received: 12_276, fee: 124, reference: 'MTN-77', postedBy: 'micheal' });
  await postTipsPaid('main', { amount: 1_240, postedBy: 'micheal' });
  await postTaxRemitted('main', { amount: 3_000, reference: 'GRA-SEP', postedBy: 'micheal' });
  const a = await hanging('main');
  results.push(['R settled, paid and remitted, nothing is left hanging', ok(
    'hanging', [a.card, a.momo, a.tips, a.tax, a.taxes], [0, 0, 0, 0, []],
  )]);
  const lines = __all('journal_lines') as any[];
  const bank = lines.filter((l) => l.account_code === '1040').reduce((s, l) => s + l.debit - l.credit, 0);
  const fees = lines.filter((l) => l.account_code === '6070').reduce((s, l) => s + l.debit - l.credit, 0);
  results.push(['R the bank holds what arrived less the tax, and the fee is a cost', ok(
    'bank / fees', [bank, fees], [12_276 - 3_000, 124],
  )]);
}

/* ------------------------- a spend corrected after its month was closed */

console.log('\n=== S — a correction in a closed month is a reversal and a fresh entry, not an edit ===');
{
  __reset();
  __seed('expense_categories', [{ $id: 'c2', key: 'transport', name: 'Transport', account_code: '6010' }]);
  __seed('shift_expenses', [{
    $id: 'e-aug', venue_id: 'main', amount: 2_000, module: 'kitchen', category_key: 'transport',
    created_by: 'kofi', approval_status: 'pending', $createdAt: '2026-08-20T12:00:00.000Z',
  }]);
  const original = (await postSpend(server, (__all('shift_expenses') as any[])[0])).entryId;
  await lockPeriod('main', '2026-08-31', { lockedBy: 'micheal' });

  // A week into September somebody notices the taxi was 2,500.
  await db.updateDocument(DB_ID, 'shift_expenses', 'e-aug', { amount: 2_500 });
  const landed = await postSpend(server, (__all('shift_expenses') as any[])[0]);

  const entries = __all('journal_entries') as any[];
  results.push(['S the closed month keeps its figure untouched', ok(
    'august lines', linesOf(original).map((l) => [l.account_code, l.debit, l.credit]), [['6010', 2000, 0], ['1000', 0, 2000]],
  )]);
  const reversal = entries.find((e) => e.reversal_of === original);
  results.push(['S a reversal cancels it in the first open day', ok(
    'reversal', [landed.corrected, reversal?.date?.slice(0, 10), linesOf(reversal?.$id).map((l) => [l.account_code, l.debit, l.credit])],
    ['reversed', '2026-09-01', [['6010', 0, 2000], ['1000', 2000, 0]]],
  )]);
  results.push(['S and a fresh entry says it right, keyed to the same spend', ok(
    'fresh', [entries.find((e) => e.$id === landed.entryId)?.source_id, linesOf(landed.entryId).map((l) => [l.account_code, l.debit, l.credit])],
    ['expense:e-aug', [['6010', 2500, 0], ['1000', 0, 2500]]],
  )]);
  const net = (__all('journal_lines') as any[]).filter((l) => l.account_code === '6010').reduce((s2, l) => s2 + l.debit - l.credit, 0);
  results.push(['S the books net to the corrected figure', ok('transport', net, 2_500)]);
  // And a spend recorded INTO the closed month now is refused, not posted.
  __seed('shift_expenses', [{
    $id: 'e-late', venue_id: 'main', amount: 900, module: 'kitchen', category_key: 'transport',
    created_by: 'kofi', approval_status: 'pending', $createdAt: '2026-08-02T12:00:00.000Z',
  }]);
  results.push(['S a spend dated inside the closed month is held, not posted', ok(
    'late', (await postSpend(server, (__all('shift_expenses') as any[]).find((e) => e.$id === 'e-late'))).skipped, 'locked',
  )]);
}

/* ----------------------------------------- VAT and the levies beside it */

console.log('\n=== T — a bill carries each levy, and the close credits each to its own account ===');
{
  __reset();
  const settings = { tax_rate_bp: 1500, tax_inclusive: false, service_charge_bp: 0, levies: serialiseLevies([...GHANA_LEVIES]) };
  const totals = computeTotals({
    lines: [{ key: 'k', menu_item_id: 'm', name: 'Jollof', unit_price: 10_000, qty: 1, addons: [] }],
    settings,
  });
  results.push(['T a 10,000 bill carries NHIL, GETFund, tourism, then VAT on the lot', ok(
    'parts / total', [totals.tax_parts.map((p) => [p.key, p.amount]), totals.total],
    [[['nhil', 250], ['getfund', 250], ['tourism', 100], ['vat', 1590]], 12_190],
  )]);

  const parts = splitTax(totals.tax_total, { vatBp: 1500, levies: [...GHANA_LEVIES] });
  const ids = await postShift({
    venueId: 'main', shiftId: 'sh11', postedBy: 'kofi', module: 'kitchen',
    takings: { cash: 12_190, card: 0, mobile_money: 0, other: 0 },
    tips: 0, tax: totals.tax_total, taxParts: parts, discounts: 0, cogs: 0, cashVariance: 0, expenses: [],
  });
  const lines = (__all('journal_lines') as any[]).filter((l) => l.entry_id === ids[0]);
  const by = Object.fromEntries(lines.map((l) => [l.account_code, l.debit - l.credit]));
  results.push(['T each levy is owed on its own account', ok(
    'lines', by, { '1000': 12_190, '4000': -10_000, '2110': -250, '2120': -250, '2130': -100, '2100': -1_590 },
  )]);
}

/* ------------------------------------------------- waste, off the books */

console.log('\n=== U — waste is written off the shelf and onto the month ===');
{
  __reset();
  __seed('ingredients', [{ $id: 'chk', venue_id: 'main', name: 'Chicken', module: 'kitchen', unit: 'kg', base_unit_cost: 600, current_qty: 10 }]);
  __seed('waste_log', [{
    $id: 'w1', venue_id: 'main', ingredient_id: 'chk', qty: 3, unit: 'kg', reason: 'spoiled', value: 1_800, recorded_by: 'kofi',
  }]);
  const waste = (__all('waste_log') as any[])[0];
  const posted = await postWasteRow(server, waste);
  results.push(['U spoiled chicken is a cost, and the larder is lighter', ok('lines', byAccount(linesOf(posted.entryId)), { '6080': 1_800, '1200': -1_800 })]);
  results.push(['U the memo says what went', ok('memo', (__all('journal_entries') as any[])[0].memo, 'Written off: 3 kg Chicken, spoiled')]);
  results.push(['U written off once, however many times it is asked', ok(
    'again', (await postWasteRow(server, waste)).skipped, 'already posted',
  )]);
}

/* ------------------------------------------- a spend looked at, and refused */

console.log('\n=== V — refusing a spend takes it off the books; approving only stamps it ===');
{
  __reset();
  __seed('expense_categories', [{ $id: 'c3', key: 'transport', name: 'Transport', account_code: '6010' }]);
  __seed('shift_expenses', [
    { $id: 'e-ok', venue_id: 'main', amount: 1_500, category_key: 'transport', created_by: 'kofi', approval_status: 'pending' },
    { $id: 'e-no', venue_id: 'main', amount: 4_000, category_key: 'transport', created_by: 'kofi', approval_status: 'pending' },
  ]);
  for (const e of __all('shift_expenses') as any[]) await postSpend(server, e);

  // The admin presses the buttons; the rows change; the server answers each.
  await decideSpend({ expenseId: 'e-ok', decision: 'approved', by: 'micheal' });
  await decideSpend({ expenseId: 'e-no', decision: 'rejected', by: 'micheal' });
  const rows = __all('shift_expenses') as any[];
  results.push(['V both rows say who decided, and what', ok(
    'rows', rows.map((r) => [r.$id, r.approval_status, r.approved_by]),
    [['e-ok', 'approved', 'micheal'], ['e-no', 'rejected', 'micheal']],
  )]);
  const kept = await postSpend(server, rows.find((r) => r.$id === 'e-ok'));
  const refused = await postSpend(server, rows.find((r) => r.$id === 'e-no'));
  results.push(['V approving posts nothing new; refusing reverses', ok('reversed', [kept.skipped, refused.reversed], ['already posted', true])]);
  const lines = __all('journal_lines') as any[];
  const transport = lines.filter((l) => l.account_code === '6010').reduce((s2, l) => s2 + l.debit - l.credit, 0);
  const cash = lines.filter((l) => l.account_code === '1000').reduce((s2, l) => s2 + l.debit - l.credit, 0);
  results.push(['V the month carries the approved taxi and not the refused one', ok('transport / cash', [transport, cash], [1_500, -1_500])]);
  // Refusing again does not reverse the reversal.
  const again = await postSpend(server, rows.find((r) => r.$id === 'e-no'));
  results.push(['V refused twice is refused once', ok('again', again.skipped, 'refused, nothing on the books')]);

  /*
    A refusal undone.

    An admin who refuses the wrong row presses approve, and the spend has to
    reach the books again. It used to meet its own reversed entry and be left
    alone, so an approved spend cost the month nothing and nothing said so.
  */
  await decideSpend({ expenseId: 'e-no', decision: 'approved', by: 'micheal' });
  const undone = await postSpend(server, (__all('shift_expenses') as any[]).find((r) => r.$id === 'e-no'));
  const after = __all('journal_lines') as any[];
  const transportNow = after.filter((l) => l.account_code === '6010').reduce((s2, l) => s2 + l.debit - l.credit, 0);
  const cashNow = after.filter((l) => l.account_code === '1000').reduce((s2, l) => s2 + l.debit - l.credit, 0);
  results.push(['V approving after a refusal posts it again', ok(
    'posted / transport / cash', [!!undone.posted, transportNow, cashNow], [true, 5_500, -5_500],
  )]);
  // And the row settles: a second look changes nothing.
  const settled = await postSpend(server, (__all('shift_expenses') as any[]).find((r) => r.$id === 'e-no'));
  results.push(['V and then it is quiet again', ok('settled', settled.skipped, 'already posted')]);

  // Refused once more, it comes off again — the reversal and the repost are
  // not a one-off trick that only works the first time round.
  await decideSpend({ expenseId: 'e-no', decision: 'rejected', by: 'micheal' });
  await postSpend(server, (__all('shift_expenses') as any[]).find((r) => r.$id === 'e-no'));
  const last = __all('journal_lines') as any[];
  results.push(['V refused again comes off again', ok(
    'transport', last.filter((l) => l.account_code === '6010').reduce((s2, l) => s2 + l.debit - l.credit, 0), 1_500,
  )]);
}

/* ------------------------------ a shift closed at the till, booked by the server */

console.log('\n=== W — a closed shift reaches the books from its row, once, and the sweep catches a missed one ===');
{
  __reset();
  __seed('settings', [{ $id: 'main', tax_rate_bp: 1500, tax_inclusive: false, levies: serialiseLevies([...GHANA_LEVIES]) }]);
  __seed('payment_methods', [
    { $id: 'm-cash', venue_id: 'main', name: 'Cash', kind: 'cash', enabled: true },
    { $id: 'm-momo', venue_id: 'main', name: 'MoMo', kind: 'mobile_money', enabled: true },
  ]);
  __seed('payments', [
    { $id: 'pay1', shift_id: 'sh20', method_id: 'm-cash', amount: 10_000, tip: 0 },
    { $id: 'pay2', shift_id: 'sh20', method_id: 'm-momo', amount: 12_190, tip: 500 },
    { $id: 'pay3', shift_id: 'sh20', method_id: 'm-cash', amount: 3_000, tip: 0, status: 'voided' },
  ]);
  // What the till wrote at close: the drawer was 100 short.
  __seed('shifts', [{
    $id: 'sh20', venue_id: 'main', code: 'BIST-20', module: 'kitchen', status: 'closed',
    opened_at: '2026-09-08T08:00:00.000Z', closed_at: '2026-09-08T22:00:00.000Z', closed_by: 'kofi',
    expected: JSON.stringify({ 'm-cash': 10_000, 'm-momo': 12_690 }), counted: JSON.stringify({ 'm-cash': 9_900, 'm-momo': 12_690 }),
    tip_total: 500, tax_total: 2_190, discount_total: 0, cogs_total: 6_000, posted_to_ledger: false,
  }]);
  const shift = (__all('shifts') as any[])[0];

  const first = await postShiftClose(server, shift);
  const entries = __all('journal_entries') as any[];
  results.push(['W the close makes three entries and marks the shift posted', ok(
    'entries / flag', [first.posted, entries.map((e) => e.memo), (__all('shifts') as any[])[0].posted_to_ledger],
    [3, ['Shift sales', 'Cost of bistro goods sold', 'Cash short'], true],
  )]);
  const sales = byAccount(linesOf(entries[0].$id));
  results.push(['W cash and mobile money in, sales, each levy, VAT and tips owed', ok(
    'sales', sales, { '1000': 10_000, '1020': 12_190, '4000': -(22_190 - 2_190 - 500), '2110': -250, '2120': -250, '2130': -100, '2100': -1_590, '2200': -500 },
  )]);
  results.push(['W the entries are dated when the shift closed', ok('date', entries[0].date, '2026-09-08T22:00:00.000Z')]);
  results.push(['W the update that marks it posted, and every later touch, posts nothing more', ok(
    'again', [(await postShiftClose(server, (__all('shifts') as any[])[0])).skipped, __all('journal_entries').length], ['already posted', 3],
  )]);

  // A second shift closed while the function was down. The sweep finds it.
  __seed('shifts', [{
    $id: 'sh21', venue_id: 'main', code: 'BAR-21', module: 'bar', status: 'closed',
    closed_at: '2026-09-08T23:30:00.000Z', closed_by: 'ama', expected: '{}', counted: '{}',
    tip_total: 0, tax_total: 0, discount_total: 0, cogs_total: 0, posted_to_ledger: false,
  }]);
  __seed('payments', [{ $id: 'pay4', shift_id: 'sh21', method_id: 'm-cash', amount: 4_000, tip: 0 }]);
  const swept = await sweepBooks(server);
  const bar = (__all('journal_entries') as any[]).find((e) => e.source_id === 'sh21');
  results.push(['W the hourly sweep posts the shift the event missed', ok(
    'swept', [swept.shifts, byAccount(linesOf(bar?.$id))], [1, { '1000': 4_000, '4010': -4_000 }],
  )]);

  // A month closed, then a shift somehow closed inside it: held, said, never posted.
  await lockPeriod('main', '2026-09-30', { lockedBy: 'micheal' });
  __seed('shifts', [{
    $id: 'sh22', venue_id: 'main', code: 'BIST-22', status: 'closed', closed_at: '2026-09-09T22:00:00.000Z',
    expected: '{}', counted: '{}', tip_total: 0, tax_total: 0, discount_total: 0, cogs_total: 0, posted_to_ledger: false,
  }]);
  __seed('payments', [{ $id: 'pay5', shift_id: 'sh22', method_id: 'm-cash', amount: 100, tip: 0 }]);
  results.push(['W a shift inside a locked month is held, not posted', ok(
    'locked', (await postShiftClose(server, (__all('shifts') as any[]).find((x) => x.$id === 'sh22'))).skipped, 'locked',
  )]);
}

/* ------------------------------------ the nightly check, over broken rows */

console.log('\n=== X — the nightly check finds what was left half written, and the sweep fixes what it can ===');
{
  __reset();
  const now = new Date('2026-09-09T02:00:00.000Z');
  const hoursAgo = (h: number) => new Date(now.getTime() - h * 3_600_000).toISOString();
  __seed('settings', [{ $id: 'main', tax_rate_bp: 0, schema_version: 'x' }]);
  __seed('payment_methods', [{ $id: 'm-cash', venue_id: 'main', name: 'Cash', kind: 'cash', enabled: true }]);
  __seed('shifts', [
    // Closed last night; the function was down, so nothing posted.
    { $id: 'sh30', venue_id: 'main', code: 'BIST-30', status: 'closed', closed_at: hoursAgo(5), closed_by: 'kofi', expected: '{}', counted: '{}', tip_total: 0, tax_total: 0, discount_total: 0, cogs_total: 0, posted_to_ledger: false },
    // Closed a minute ago: still inside the grace, not a finding.
    { $id: 'sh31', venue_id: 'main', code: 'BIST-31', status: 'closed', closed_at: hoursAgo(0.01), expected: '{}', counted: '{}', posted_to_ledger: false },
    // Left open since Sunday.
    { $id: 'sh32', venue_id: 'main', code: 'BAR-32', status: 'open', opened_at: hoursAgo(40) },
  ]);
  __seed('payments', [{ $id: 'p30', shift_id: 'sh30', order_id: 'o-paid', method_id: 'm-cash', amount: 3_000, tip: 0 }]);
  __seed('orders', [
    { $id: 'o-paid', venue_id: 'main', order_no: 'ORD-1', status: 'CLOSED', payment_status: 'paid', total: 3_000, $createdAt: hoursAgo(6) },
    { $id: 'o-ghost', venue_id: 'main', order_no: 'ORD-2', status: 'CLOSED', payment_status: 'paid', total: 4_500, $createdAt: hoursAgo(6) },
    { $id: 'o-empty', venue_id: 'main', order_no: 'ORD-3', status: 'SERVED', payment_status: 'unpaid', total: 0, $createdAt: hoursAgo(6) },
  ]);
  __seed('order_items', [{ $id: 'li-1', order_id: 'o-paid', qty: 1, line_total: 3_000 }, { $id: 'li-2', order_id: 'o-ghost', qty: 1, line_total: 4_500 }]);
  __seed('consignor_payouts', [{ $id: 'py1', venue_id: 'main', consignor_id: 'ama', reference: 'PAY-0009', amount: 7_000, method: 'momo', paid_at: hoursAgo(30), status: 'recorded', $createdAt: hoursAgo(30) }]);
  __seed('shift_expenses', [{ $id: 'sp1', venue_id: 'main', amount: 2_500, kind: 'stock', approval_status: 'pending', created_by: 'kofi', $createdAt: hoursAgo(100) }]);

  const before = healthFindings(await healthFacts(server, 'main', now), { money: (n: number) => `GH₵${(n / 100).toFixed(2)}` });
  const by = (xs: any[]) => Object.fromEntries(xs.map((x) => [x.key, x.level]));
  const b = by(before);
  results.push(['X it names the unposted shift and leaves the one just closed alone', ok(
    'shift', [b.shifts_unposted, before.find((x: any) => x.key === 'shifts_unposted').detail.includes('BIST-30'), before.find((x: any) => x.key === 'shifts_unposted').detail.includes('BIST-31')],
    ['block', true, false],
  )]);
  results.push(['X the ghost payment, the empty order, the payout, the stock spend, the stale spend and the open shift', ok(
    'levels', [b.orders_no_payment, b.orders_no_lines, b.payouts, b.spends_no_lines, b.spends_stale, b.shifts_open, b.spends_unposted, b.job_health],
    ['block', 'warn', 'block', 'warn', 'warn', 'warn', 'block', 'warn'],
  )]);
  results.push(['X and adds it up', ok('summary', healthSummary(before).words, '4 things need fixing, and 6 things are waiting on somebody.')]);

  // The books sweep runs before the check at night. What it can fill, it fills.
  await sweepBooks(server, now.getTime());
  const after = by(healthFindings(await healthFacts(server, 'main', now), { money: (n: number) => String(n) }));
  results.push(['X once the sweep has run, the shift, the spend and the payout are on the books; the rest still waits', ok(
    'after', [after.shifts_unposted, after.spends_unposted, after.payouts, after.orders_no_payment],
    ['ok', 'ok', 'block', 'block'],
  )]);
}

/* -------------------------- a shop sale after a busy night on the other sides */

// The craft till's Take payment failed with "Document violates a unique
// attribute constraint". The shop's last number, CR0007, sat behind more than
// eighty newer bar and kitchen orders, so the till never saw it, started again
// at CR0001, and five retries could not get past the numbers already used.
{
  __reset();
  const at = (n: number) => new Date(Date.UTC(2026, 8, 20) + n * 60_000).toISOString();
  __seed('orders', [
    ...Array.from({ length: 7 }, (_, i) => ({
      $id: `cr${i + 1}`, venue_id: 'main', module: 'craft', order_no: `CR${String(i + 1).padStart(4, '0')}`,
      status: 'CLOSED', payment_status: 'paid', total: 100, $createdAt: at(i),
    })),
    ...Array.from({ length: 120 }, (_, i) => ({
      $id: `k${i}`, venue_id: 'main', module: i % 2 ? 'bar' : 'kitchen', order_no: `ORD${String(1000 + i).padStart(4, '0')}`,
      status: 'CLOSED', payment_status: 'paid', total: 100, $createdAt: at(100 + i),
    })),
  ]);
  __seed('menu_items', [{ $id: 'soap', venue_id: 'main', name: 'Moringa Soap', module: 'craft', price: 7_500, active: true }]);
  const settings = { order_number_prefix: 'ORD', craft_order_prefix: 'CR', order_number_padding: 4, currency_code: 'GHS', service_charge_bp: 0, tax_bp: 0 } as any;
  let got = '';
  try {
    const { order } = await createOrder({
      venueId: 'main', module: 'craft', settings, channel: 'counter', placedBy: 'Till',
      lines: [{ key: 'soap', menu_item_id: 'soap', name: 'Moringa Soap', unit_price: 7_500, qty: 2, addons: [] }],
    } as any);
    got = order.order_no;
  } catch (e) {
    got = e instanceof Error ? e.message : String(e);
  }
  results.push(['X a shop sale takes the next shop number, however many bar and kitchen orders came after', ok('number', got, 'CR0008')]);
}

/* ------------------------------------------------- tabs, sold when served */

console.log('\n=== Y — a tab is a sale the day it is served, and paying it clears the debt ===');
{
  __reset();
  __seed('settings', [{ $id: 'main', tax_rate_bp: 0 }]);
  __seed('payment_methods', [{ $id: 'm-cash', venue_id: 'main', name: 'Cash', kind: 'cash', enabled: true }]);
  __seed('orders', [
    // Served on a tab on Friday, 2,000 paid on the spot.
    { $id: 'o1', venue_id: 'main', shift_id: 'shA', tab_id: 't1', module: 'bar', order_no: 'BAR-0101', status: 'SERVED', payment_status: 'partial', total: 10_000 },
    // An older tab order from before this existed: no entry of its own.
    { $id: 'o2', venue_id: 'main', shift_id: 'sh0', tab_id: 't1', module: 'bar', order_no: 'BAR-0050', status: 'SERVED', payment_status: 'unpaid', total: 3_000 },
  ]);
  __seed('payments', [{ $id: 'pA', order_id: 'o1', shift_id: 'shA', method_id: 'm-cash', amount: 2_000, tip: 0, $createdAt: '2026-09-04T20:00:00.000Z' }]);
  const closed = (id: string, at: string) => ({
    $id: id, venue_id: 'main', code: id, module: 'bar', status: 'closed', closed_at: at, closed_by: 'ama',
    expected: '{}', counted: '{}', tip_total: 0, tax_total: 0, discount_total: 0, cogs_total: 0, posted_to_ledger: false,
  });
  __seed('shifts', [closed('shA', '2026-09-04T23:00:00.000Z')]);
  await postShiftClose(server, (__all('shifts') as any[])[0]);
  const accrual = (__all('journal_entries') as any[]).find((e) => e.source_id === 'tab_accrual:o1');
  results.push(['Y what is still owed on the tab is a sale on the night it was served', ok(
    'accrual', byAccount(linesOf(accrual?.$id)), { '1100': 8_000, '4010': -8_000 },
  )]);

  // Paid in full the next week, on another shift: the old tab order too.
  __seed('payments', [
    { $id: 'pB', order_id: 'o1', shift_id: 'shB', method_id: 'm-cash', amount: 8_000, tip: 0, $createdAt: '2099-01-01T10:00:00.000Z' },
    { $id: 'pC', order_id: 'o2', shift_id: 'shB', method_id: 'm-cash', amount: 3_000, tip: 0, $createdAt: '2099-01-01T10:05:00.000Z' },
  ]);
  __seed('shifts', [closed('shB', '2026-09-11T23:00:00.000Z')]);
  await postShiftClose(server, (__all('shifts') as any[]).find((x) => x.$id === 'shB'));
  await postShiftClose(server, (__all('shifts') as any[]).find((x) => x.$id === 'shB'));
  const all = __all('journal_lines') as any[];
  const net = (code: string) => all.filter((l) => l.account_code === code).reduce((n, l) => n + l.debit - l.credit, 0);
  results.push(['Y paying it clears what was owed, and the sale is counted once', ok(
    'net', { owed: net('1100'), sales: net('4010'), cash: net('1000') }, { owed: 0, sales: -13_000, cash: 13_000 },
  )]);
  results.push(['Y a tab order from before is a sale when paid, as it always was, and nothing posts twice', ok(
    'keys', (__all('journal_entries') as any[]).map((e) => e.source_id).filter((k) => k.startsWith('tab_')).sort(),
    ['tab_accrual:o1', 'tab_paid:o1:pB'],
  )]);
}

/* ------------------------------------------------ recurring entries post themselves */

console.log('\n=== Z — rent posts itself each month, catches up, and never twice ===');
{
  __reset();
  __seed('recurring_entries', [{
    $id: 'rent', venue_id: 'main', name: 'Rent', day_of_month: 31, next_on: '2026-08-31', active: true,
    lines: JSON.stringify([{ account_code: '6000', debit: 850_000, credit: 0 }, { account_code: '1040', debit: 0, credit: 850_000 }]),
  }]);
  const now = Date.parse('2026-10-17T09:00:00.000Z');
  await postRecurring(server, now);
  await postRecurring(server, now);
  const posted = (__all('journal_entries') as any[]).filter((e) => e.source_id.startsWith('recurring:rent:'));
  results.push(['Z two missed months post once each, on their own dates', ok(
    'dates', posted.map((e) => e.date.slice(0, 10)).sort(), ['2026-08-31', '2026-09-30'],
  )]);
  results.push(['Z and the next one is the end of October', ok(
    'next', (__all('recurring_entries') as any[])[0].next_on, '2026-10-31',
  )]);
}

/* ------------------------------------------ viewing as someone saves nothing */

console.log('\n=== V2 — an owner viewing as a cashier sees exactly the cashier screens and can save nothing ===');
{
  __reset();
  setReadOnly('Viewing as Ama (cashier). Nothing can be saved until you switch back.');
  let said = '';
  try {
    await postOpeningBalances('main', { date: '2026-01-01', userId: 'owner' }, [
      { account_code: '1000', debit: 500, credit: 0 }, { account_code: '3000', debit: 0, credit: 500 },
    ]);
  } catch (e) {
    said = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
  }
  results.push(['V2 a write while viewing as is refused, saying why, and nothing lands', ok(
    'refused', [said.startsWith('ReadOnlyError: Viewing as Ama'), __all('journal_entries').length, __all('journal_lines').length], [true, 0, 0],
  )]);
  setReadOnly(null);
  await postOpeningBalances('main', { date: '2026-01-01', userId: 'owner' }, [
    { account_code: '1000', debit: 500, credit: 0 }, { account_code: '3000', debit: 0, credit: 500 },
  ]);
  results.push(['V2 and switching back, the same save goes through', ok('saved', __all('journal_entries').length, 1)]);
}

/* ------------------------------------------ a supplier added from an order */

console.log('\n=== S2 — a supplier added from an order carries the venue the database requires ===');
{
  __reset();
  await addSupplier({ venueId: 'main', name: 'Accra Brewery', phone: '0550000000' });
  const row = (__all('suppliers') as any[])[0];
  results.push(['S2 the new supplier row has venue_id, name and active', ok(
    'row', [row?.venue_id, row?.name, row?.active], ['main', 'Accra Brewery', true],
  )]);
}

/* ------------------------------------------ the shop's count, kept as it is typed */

console.log('\n=== SC — the shop count knows what moved, and keeps a count in progress on the server ===');
{
  __reset();
  __seed('shifts', [{ $id: 'sh-c', venue_id: 'main', module: 'craft', status: 'OPEN', opened_at: '2026-10-29T08:00:00.000Z' }]);
  __seed('orders', [{ $id: 'oc1', venue_id: 'main', shift_id: 'sh-c', module: 'craft', status: 'PAID' }]);
  __seed('order_items', [
    { $id: 'ic1', order_id: 'oc1', menu_item_id: 'basket', variant_id: 'v-l', qty: 1, status: 'served' },
    { $id: 'ic2', order_id: 'oc1', menu_item_id: 'stole', variant_id: '', qty: 1, status: 'void' },
  ]);
  __seed('menu_items', [
    { $id: 'mug', module: 'craft', name: 'Mug', $createdAt: '2026-10-29T09:30:00.000Z' },
    { $id: 'card', module: 'craft', name: 'Card', $createdAt: '2026-01-01T09:00:00.000Z' },
  ]);
  const moved = await movedThisShift('sh-c');
  results.push(['SC sold and added since the shift opened are moved; a voided line and an old piece are not', ok(
    'moved', [moved.has('basket:v-l'), moved.has('stole:'), moved.has('mug:'), moved.has('card:')], [true, false, true, false],
  )]);

  const first = await saveServerDraft({
    venueId: 'main', shiftId: 'sh-c', phase: 'close', lines: { 'basket:v-l': { countedText: '2', note: '' } },
    done: 1, total: 3, userId: 'u-esi', userName: 'Esi',
  });
  const again = await saveServerDraft({
    venueId: 'main', shiftId: 'sh-c', phase: 'close',
    lines: { 'basket:v-l': { countedText: '2', note: '' }, 'mug:': { countedText: '0', note: 'damaged' } },
    done: 2, total: 3, userId: 'u-esi', userName: 'Esi',
  });
  const back = await loadServerDraft('sh-c', 'close');
  results.push(['SC a count in progress is created, then written over, and comes back with who and how far', ok(
    'draft', [first, again, (__all('count_drafts') as any[]).length, back?.done, back?.savedByName, back?.lines['mug:']?.note],
    [true, true, 1, 2, 'Esi', 'damaged'],
  )]);
  await clearServerDraft('sh-c', 'close');
  results.push(['SC filing the count removes the draft', ok(
    'gone', [(__all('count_drafts') as any[]).length, await loadServerDraft('sh-c', 'close')], [0, null],
  )]);
}

console.log('\n=== SV — anything filed under Services stays off the shop count ===');
{
  __reset();
  __seed('categories', [{ $id: 'svc', name: 'Services', module: 'craft' }, { $id: 'bk', name: 'Bag', module: 'craft' }]);
  __seed('menu_items', [
    { $id: 'tote', module: 'craft', name: 'Tote', price: 9000, on_hand: 4, active: true, category_id: 'bk' },
    // Not switched to Work on the product itself, but filed under Services.
    { $id: 'alter', module: 'craft', name: 'Alteration', price: 4000, on_hand: -3, active: true, category_id: 'svc' },
    { $id: 'hem', module: 'craft', name: 'Hemming', price: 2000, on_hand: 0, active: true },
  ]);
  __seed('menu_item_categories', [
    { $id: 'l1', menu_item_id: 'tote', category_id: 'bk' },
    { $id: 'l2', menu_item_id: 'hem', category_id: 'svc' },
  ]);
  const sheet = await shelfLines();
  results.push(['SV the count sheet has the tote, not the alteration or the hemming', ok(
    'sheet', sheet.map((l) => l.menuItemId), ['tote'],
  )]);
}

console.log('\n=== SP — the shop buys pieces to sell: on the shelf, and spent in the books ===');
{
  __reset();
  __seed('menu_items', [
    { $id: 'card', module: 'craft', name: 'Greeting card', price: 2000, on_hand: 0, active: true },
    { $id: 'bag', module: 'craft', name: 'Gift bag', price: 1500, on_hand: 3, active: true, consignor_id: '' },
    // A maker's piece: a purchase never restocks it.
    { $id: 'soap', module: 'craft', name: 'Moringa soap', price: 7500, on_hand: 4, active: true, consignor_id: 'abi' },
  ]);
  __seed('product_variants', [
    { $id: 'card-a5', menu_item_id: 'card', label: 'A5', price: 3000, on_hand: 2, active: true, sort: 1 },
  ]);
  __seed('expense_categories', [{ $id: 'c1', key: 'resale', name: 'Goods for resale', account_code: '5200' }]);
  __seed('shift_expenses', [{
    $id: 'e9', venue_id: 'main', shift_id: '', amount: 9_000, module: 'craft', category_key: 'resale',
    created_by: 'regina', approval_status: 'pending', source: 'bank',
  }]);
  const choices = ownedChoices(__all('menu_items') as any[], __all('product_variants') as any[]);
  results.push(['SP only the shop\'s own pieces are offered', ok(
    'choices', choices.map((c) => c.key), ['bag', 'card|card-a5'],
  )]);
  // Something sold since the form opened: the delivery adds to the shelf as it is now.
  await db.updateDocument(DB_ID, 'product_variants', 'card-a5', { on_hand: 1 });
  for (const [key, qty, total] of [['card|card-a5', 10, 6_000], ['bag', 20, 3_000]] as const) {
    const piece = choices.find((c) => c.key === key)!;
    await receivePieces({ venueId: 'main', expenseId: 'e9', piece, qty, lineTotal: total, unitCost: total / qty, userId: 'regina' });
  }
  const shelf = [
    (__all('product_variants') as any[]).find((v) => v.$id === 'card-a5').on_hand,
    (__all('menu_items') as any[]).find((m) => m.$id === 'bag').on_hand,
    (__all('menu_items') as any[]).find((m) => m.$id === 'soap').on_hand,
  ];
  results.push(['SP the shelf goes up by what came in, the maker\'s soap untouched', ok('on hand', shelf, [11, 23, 4])]);
  results.push(['SP each line says where it came from', ok(
    'moves', (__all('product_moves') as any[]).map((m) => [m.menu_item_id, m.variant_id, m.type, m.qty_delta, m.ref_type, m.consignor_id]),
    [['card', 'card-a5', 'intake', 10, 'expense', ''], ['bag', '', 'intake', 20, 'expense', '']],
  )]);
  let refused = '';
  await receivePieces({
    venueId: 'main', expenseId: 'e9', piece: choices[0], qty: 1.5, lineTotal: 100, unitCost: 67,
  }).catch((e) => { refused = e.message; });
  results.push(['SP half a piece is refused', ok('refused', refused, 'Gift bag is counted in whole pieces.')]);
  const posted = await postSpend(server, (__all('shift_expenses') as any[])[0]);
  results.push(['SP bought to sell is spent, not left on the balance sheet', ok(
    'lines', byAccount(linesOf(posted.entryId)), { '5200': 9_000, '1040': -9_000 },
  )]);
}

console.log('\n=== CL \u2014 cleaning: off until switched on, filed with who and when, missed checks on Approvals ===');
{
  __reset();
  const off = await loadRoutine('kitchen');
  results.push(['CL a routine nobody saved is the suggested one, switched off', ok('active', [off.active, off.open.length > 5], [false, true])]);
  await saveRoutine({ ...off, active: true, deepDay: 1, deepWhen: 'before' }, 'ama');
  await saveRoutine({ ...(await loadRoutine('kitchen')), hold: 'show' }, 'ama');
  const on = await loadRoutine('kitchen');
  results.push(['CL saved twice, one row, switched on', ok('row', [(__all('clean_routines') as any[]).length, on.active, on.hold], [1, true, 'show'])]);

  const monday = new Date(2026, 10, 2, 8, 40);
  const list = listFor(on, 'open', monday);
  const answers = list.map((i) => ({
    id: i.id, text: i.text, area: i.area, required: i.required, kind: i.kind,
    done: i.id !== 'k-floor', ...(i.kind === 'temp' ? { value: i.id === 'k-under' ? 7 : 3, out: i.id === 'k-under' } : {}),
  }));
  results.push(['CL not filed yet today', ok('filed', await filedToday('main', 'kitchen', 'open', monday), false)]);
  const filed = await fileClean({ venueId: 'main', side: 'kitchen', kind: 'open', answers, deep: true, byId: 'betty', byName: 'Betty Quaye', now: monday });
  results.push(['CL filed: today is done, and it goes to Approvals', ok('filed', [await filedToday('main', 'kitchen', 'open', monday), filed.review], [true, true])]);
  const clean = list.map((i) => ({ id: i.id, text: i.text, area: i.area, required: i.required, kind: i.kind, done: true, ...(i.kind === 'temp' ? { value: 3, out: false } : {}) }));
  const fine = await fileClean({ venueId: 'main', side: 'bar', kind: 'close', answers: clean, deep: false, byName: 'Kojo', now: monday });
  results.push(['CL a list with nothing missed stays off Approvals', ok('review', fine.review, false)]);

  const waiting = await loadWaiting('main', (n) => String(n));
  const row = waiting.items.find((w) => w.kind === 'clean');
  results.push(['CL Approvals names what was missed and the warm fridge', ok('row', [
    waiting.items.filter((w) => w.kind === 'clean').length, row?.title, /Floor swept and mopped|1 required check/.test(row?.detail ?? ''), /Under-counter fridge at 7/.test(row?.detail ?? ''),
  ], [1, `Kitchen opening clean and deep clean: ${list.length - 1} of ${list.length} done`, true, true])]);
  await markCleanSeen(filed.id, 'regina');
  const log = (await cleanLogsSince('main', '2026-11-01')).find((l) => l.$id === filed.id)!;
  results.push(['CL seen: off Approvals, the record unchanged', ok('seen', [(await pendingCleanLogs()).length, log.review, log.reviewed_by, log.answers.length, log.by_name], [0, 'seen', 'regina', list.length, 'Betty Quaye'])]);
}

console.log('\n=== SR \u2014 stock asked for: from the pass to draft orders, never twice ===');
{
  __reset();
  __seed('suppliers', [
    { $id: 'mak', venue_id: 'main', name: 'Makola Wholesale', email: 'orders@makola.gh', active: true },
    { $id: 'kan', venue_id: 'main', name: 'Kaneshie Market', active: true },
  ]);
  __seed('ingredients', [
    { $id: 'rice', venue_id: 'main', name: 'Jasmine rice', unit: 'kg', module: 'kitchen', current_qty: 6, par_level: 75, pack_size: 25, pack_name: 'sack', supplier_id: 'mak', base_unit_cost: 1900, last_unit_cost: 1920, critical: false, requestable: true },
    { $id: 'oil', venue_id: 'main', name: 'Vegetable oil', unit: 'L', module: 'kitchen', current_qty: 4, par_level: 50, pack_size: 25, pack_name: 'jerrycan', supplier_id: 'mak', base_unit_cost: 2880, critical: false, requestable: true },
    { $id: 'tom', venue_id: 'main', name: 'Tomatoes', unit: 'kg', module: 'kitchen', current_qty: 0, par_level: 40, pack_size: 20, pack_name: 'crate', supplier_id: 'kan', base_unit_cost: 1900, critical: false, requestable: true },
    { $id: 'gari', venue_id: 'main', name: 'Gari', unit: 'kg', module: 'kitchen', current_qty: 18, par_level: 20, base_unit_cost: 900, critical: false, requestable: true },
    { $id: 'gin', venue_id: 'main', name: 'Gin', unit: 'bottle', module: 'bar', current_qty: 1, par_level: 12, base_unit_cost: 9000, critical: false, requestable: true },
    // Low, but nobody has put it on the kitchen's list: never offered.
    { $id: 'gas', venue_id: 'main', name: 'Cooking gas', unit: 'cylinder', module: 'kitchen', current_qty: 0, par_level: 2, base_unit_cost: 25000, critical: false },
  ]);
  const list = await loadAskList('main', 'kitchen');
  results.push(['SR the pass opens on its own low items, filled in to full', ok('low', [
    list.low.map((l) => `${l.ingredient_id}:${l.qty}`).join(','), list.others.map((o) => o.ingredient_id).join(','),
  ], ['tom:2,rice:3,oil:2', 'gari'])]);

  const id = await fileStockRequest({ venueId: 'main', side: 'kitchen', lines: list.low, note: 'Pepper sauce too', byId: 'kofi', byName: 'Kofi' });
  const again = await loadAskList('main', 'kitchen');
  results.push(['SR asked for once: the second look shows it held, not offered', ok('held', [again.low.length, again.held.map((h) => h.why).join('|')], [0, 'Asked for by Kofi|Asked for by Kofi|Asked for by Kofi'])]);

  const waiting = await loadWaiting('main', (n) => String(n));
  const row = waiting.items.find((w) => w.kind === 'stock');
  results.push(['SR on Approvals, in words', ok('row', [row?.title, row?.by, /Tomatoes, 2 crates/.test(row?.detail ?? ''), /Pepper sauce too/.test(row?.detail ?? '')], ['The kitchen needs 3 items', 'kofi', true, true])]);

  const req = await loadStockRequest(id);
  const changed = req.lines.map((l) => (l.ingredient_id === 'oil' ? { ...l, qty: 1 } : l));
  const made = await orderFromRequest({ request: req, lines: changed, approveOver: 100000, isAdmin: false, by: 'ama', byName: 'Ama' });
  const orders = (__all('stock_orders') as any[]).sort((a, b) => a.po_no.localeCompare(b.po_no));
  const after = await loadStockRequest(id);
  results.push(['SR one draft per supplier, marked, with the amounts the manager left', ok('drafts', [
    made.orders, orders.map((o) => `${o.supplier_name}:${o.status}:${o.asked_by}`).join('|'),
    JSON.parse(orders.find((o) => o.supplier_id === 'mak').lines).map((l: any) => `${l.ingredient_id}:${l.qty}:${l.unit_cost}`).join(','),
    after.status, after.order_ids?.split(',').length, (await pendingStockRequests()).length,
  ], [2, 'Makola Wholesale:draft:Asked by the kitchen · Kofi|Kaneshie Market:draft:Asked by the kitchen · Kofi', 'rice:3:48000,oil:1:72000', 'ordered', 2, 0])]);
  results.push(['SR still held while the drafts are open', ok('held', (await loadAskList('main', 'kitchen')).held.map((h) => h.why).join('|'), 'Being ordered|Being ordered|Being ordered')]);

  for (const o of orders) await db.updateDocument(DB_ID, 'stock_orders', o.$id, { status: 'received' });
  const past = await recentRequests('main', 'kitchen');
  results.push(['SR the pass sees it arrive', ok('stage', requestStage(past.requests[0], past.orders), 'arrived')]);

  const id2 = await fileStockRequest({ venueId: 'main', side: 'bar', lines: (await loadAskList('main', 'bar')).low, note: '', byName: 'Kojo' });
  await declineStockRequest({ id: id2, by: 'ama', byName: 'Ama', reason: 'Market run is Thursday' });
  const bar = await recentRequests('main', 'bar');
  results.push(['SR not now: nothing ordered, the reason goes back', ok('declined', [
    requestStage(bar.requests[0], bar.orders), bar.requests[0].decided_note, (__all('stock_orders') as any[]).length, (await loadAskList('main', 'bar')).low.length,
  ], ['declined', 'Market run is Thursday', 2, 1])]);
}

/* --------------------------- the year end waits for the month's own checks */

console.log('\n=== YE — a year is not closed over a shift nobody has settled ===');
{
  __reset();
  // Last year, whenever this runs: the year somebody closes in January.
  const year = new Date().getFullYear() - 1;
  const last = `${year}-12-31`;
  __seed('settings', [{ $id: 'main', tax_rate_bp: 0 }]);
  // Opened on the last night of the year and closed after midnight. Still that year's.
  __seed('shifts', [{
    $id: 'nye', venue_id: 'main', code: 'BAR-NYE', module: 'bar', status: 'closed',
    opened_at: `${year}-12-31T19:00:00.000Z`, closed_at: `${year + 1}-01-01T02:10:00.000Z`,
  }]);
  const closing = [
    { account_code: '4010', debit: 8_000, credit: 0, memo: 'Year end' },
    { account_code: '3100', debit: 0, credit: 8_000, memo: 'Profit for the year' },
  ];
  const refused = await closeYear('main', { date: last, userId: 'owner' }, closing).then(() => '', (e: Error) => e.message);
  results.push(['YE refused, in words, and nothing written', ok('refused', [
    /cannot be closed/.test(refused), /every shift closed and settled/.test(refused),
    (__all('journal_entries') as any[]).length, (__all('accounting_locks') as any[]).length,
  ], [true, true, 0, 0])]);

  // A spend still waiting for a decision blocks as well, once the shift is settled.
  await db.updateDocument(DB_ID, 'shifts', 'nye', { locked_at: `${year + 1}-01-01T10:00:00.000Z` });
  __seed('shift_expenses', [{ $id: 'sp1', venue_id: 'main', shift_id: 'nye', amount: 4_000, approval_status: 'pending' }]);
  const waiting = await closeYear('main', { date: last, userId: 'owner' }, closing).then(() => '', (e: Error) => e.message);
  results.push(['YE a spend still waiting refuses it too', ok('spend', [/spends approved/.test(waiting), (__all('accounting_locks') as any[]).length], [true, 0])]);

  await db.updateDocument(DB_ID, 'shift_expenses', 'sp1', { approval_status: 'approved' });
  await closeYear('main', { date: last, userId: 'owner' }, closing);
  const lock = (__all('accounting_locks') as any[])[0];
  results.push(['YE settled and decided: the year closes and the books lock through its last day', ok('closed', [
    (__all('journal_entries') as any[]).map((e) => e.source_id), String(lock?.locked_through).slice(0, 10),
  ], [[`year_end:${last}`], last])]);
}

/* ------------------------------- a restart cannot hand out a number twice */

console.log('\n=== ON — restarting the order numbers for a new year ===');
{
  __reset();
  // Last year's orders, whenever this runs, and a restart on the first morning after.
  const year = new Date().getFullYear() - 1;
  const restarted = `${year + 1}-01-01T06:00:00.000Z`;
  // More than one read's worth, so the highest is not simply among the newest.
  __seed('orders', Array.from({ length: 450 }, (_, i) => ({
    $id: `old${i + 1}`, venue_id: 'main', order_no: `ORD${String(i + 1).padStart(4, '0')}`,
    $createdAt: new Date(Date.UTC(year, 0, 1, 12) + i * 3_600_000 * 19).toISOString(),
  })));
  const was = { order_number_prefix: 'ORD', order_number_mode: 'continuous', order_number_next: 1 };

  const same = await orderNumberProblem(was, { ...was, order_number_reset_on: restarted });
  results.push(['ON a restart at 1 under the same prefix is refused, naming the highest number used', ok('refused', [
    /ORD0450 are already on orders/.test(same ?? ''), /Start from 451 or higher, or change the prefix/.test(same ?? ''),
  ], [true, true])]);

  results.push(['ON above the highest used, or under a new prefix, it is allowed', ok('allowed', [
    await orderNumberProblem(was, { ...was, order_number_next: 451, order_number_reset_on: restarted }),
    await orderNumberProblem(was, { ...was, order_number_prefix: 'B', order_number_reset_on: restarted }),
  ], [null, null])]);

  const daily = await orderNumberProblem(was, { ...was, order_number_mode: 'daily' });
  results.push(['ON starting again each morning is refused', ok('daily', /each morning cannot be used/.test(daily ?? ''), true)]);

  results.push(['ON settings saved with the numbering untouched are not held up', ok('untouched', await orderNumberProblem(was, { ...was }), null)]);
}

console.log('\n=== summary ===');
for (const [name, pass] of results) console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}`);
if (results.some(([, p]) => !p)) process.exitCode = 1;
