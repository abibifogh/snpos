import { Client, Databases, Query } from 'node-appwrite';
import { surplusPayment } from './duplicate-payment.js';
import { linePrice, linePrep, isVoid, tillSale, addonsPriced } from './reprice.js';
import { settleBill } from './settle-bill.js';
import { lineAddonIds } from './addons.js';
import {
  totalsFor, rateFor, flatFor, splitSale, queueMinutes, quotedWait,
  parseWindows, waitIncludingOpening, cookTimeOf,
} from './money.js';

/**
 * Re-prices every new order against the database.
 *
 * Customers write their own orders; they have to, since a guest who has only
 * scanned a sticker has no staff member to write it for them. That means the
 * prices arrive from a phone, and anything a phone sends can be edited by
 * whoever owns the phone.
 *
 * So the totals are recomputed here from the menu, the add-ons and the
 * settings. If they match, nothing happens. If they do not, the order is
 * corrected to the real price and the discrepancy is written to the audit log,
 * because an attempt to pay less than the menu price is worth knowing about
 * even after it has been stopped.
 *
 * Triggered on order creation, and on a discount redemption being recorded.
 */

/**
 * Put an order back to what it should cost.
 *
 * Called when a voucher is refused after the fact. Recomputed from the items
 * and whatever redemptions survived rather than by subtracting the discount
 * back off, because the service charge and the tax were worked out on the
 * discounted figure too.
 */
async function reprice({ db, DB_ID, orderId, settings }) {
  const [order, items, redemptions] = await Promise.all([
    db.getDocument(DB_ID, 'orders', orderId),
    db.listDocuments(DB_ID, 'order_items', [Query.equal('order_id', orderId), Query.limit(100)]),
    db.listDocuments(DB_ID, 'discount_redemptions', [Query.equal('order_id', orderId), Query.limit(10)]),
  ]);

  // A bill already settled is not re-priced. Changing what somebody paid after
  // they paid it is worse than the discount they should not have had.
  if (order.payment_status === 'paid') return { skipped: 'already paid' };

  const subtotal = items.documents
    .filter((i) => i.status !== 'void')
    .reduce((sum, i) => sum + (i.line_total || 0), 0);
  const discount = redemptions.documents
    .filter((r) => r.status === 'applied')
    .reduce((sum, r) => sum + r.amount, 0);

  // The fees already on the order go through untouched. See totalsFor: a
  // pack fee is a fact about this order, not something the menu can re-derive.
  const fees = (order.pack_fee || 0) + (order.delivery_fee || 0);
  const { service, tax, total } = totalsFor(subtotal, Math.min(discount, subtotal), settings, fees);
  await db.updateDocument(DB_ID, 'orders', orderId, {
    subtotal,
    discount_total: Math.min(discount, subtotal),
    service_total: service,
    tax_total: tax,
    total,
  });
  return { subtotal, total };
}

/**
 * Decide whether a voucher was actually allowed to be used, and count it.
 *
 * Runs on the redemption's own creation, which is the only moment the row is
 * guaranteed to exist. Everything about a voucher that can run out, the dates,
 * the switch, the number of uses, is decided here and nowhere else, so there
 * is exactly one place the count is kept and exactly one place it is checked.
 *
 * The customer's phone checks the same things before letting a code be typed,
 * but that is a courtesy: a client check cannot stop two people using the last
 * one at the same instant, and it cannot stop anybody who does not want to be
 * stopped.
 */
async function redeem({ db, DB_ID, doc, settings, log, error }) {
  if (doc.status !== 'applied') return { ok: true, skipped: 'not an applied redemption' };

  const voucher = await db.getDocument(DB_ID, 'discounts', doc.discount_id).catch(() => null);
  const now = new Date();
  const spent = voucher?.used_count || 0;
  const cap = voucher?.usage_limit_total;

  const refuse =
    !voucher ? 'no longer exists'
    : voucher.active === false ? 'switched off'
    : voucher.starts_at && new Date(voucher.starts_at) > now ? 'has not started'
    : voucher.ends_at && new Date(voucher.ends_at) < now ? 'expired'
    : cap && spent >= cap ? `used up (${spent} of ${cap})`
    : null;

  if (refuse) {
    await db.updateDocument(DB_ID, 'discount_redemptions', doc.$id, {
      status: 'reversed',
      reverse_reason: `Refused automatically: voucher ${refuse}`,
    }).catch(() => undefined);

    // The order was priced as though the discount applied, so put it back.
    // Re-priced from the order rather than by subtracting, because the tax and
    // service on a smaller subtotal were wrong too.
    await reprice({ db, DB_ID, orderId: doc.order_id, settings }).catch((e) =>
      error(`Could not re-price ${doc.order_id} after refusing a voucher: ${e.message}`),
    );

    await db.createDocument(DB_ID, 'audit_log', 'unique()', {
      venue_id: doc.venue_id,
      actor_id: doc.applied_by || 'guest',
      actor_role: doc.applied_by ? 'staff' : 'guest',
      action: 'voucher_refused',
      entity_type: 'discount_redemptions',
      entity_id: doc.$id,
      after: JSON.stringify({ code: doc.code_snapshot, amount: doc.amount, refuse }).slice(0, 3900),
      reason: `Voucher ${refuse}`,
    }).catch(() => undefined);

    log(`Refused ${doc.code_snapshot || doc.discount_id}: ${refuse}`);
    return { ok: true, refused: refuse };
  }

  // Counted only once it has been allowed, so a refused attempt never uses up
  // somebody else's turn.
  const used = spent + 1;
  await db.updateDocument(DB_ID, 'discounts', voucher.$id, { used_count: used });

  // A voucher that has just reached its limit is switched off, so it stops
  // being offered and stops being typed. The count already prevents it being
  // honoured; this is so the admin list shows the truth at a glance.
  if (cap && used >= cap) {
    await db.updateDocument(DB_ID, 'discounts', voucher.$id, { active: false }).catch(() => undefined);
    log(`${voucher.code || voucher.name} has reached its limit of ${cap} and is now off`);
  }

  log(`${voucher.code || voucher.name} used ${used}${cap ? ` of ${cap}` : ''}`);
  return { ok: true, used, cap: cap || null };
}

/**
 * Take what was sold off the shelf, and write down that it left.
 *
 * Always both. The movement is the record and the count is the convenience, and
 * the moment one is written without the other the shelf and the history start
 * telling different stories, which is the whole reason the movements exist.
 *
 * Idempotent by construction: the movement rows are keyed on the sale line, so
 * a payment retried on a bad connection finds them already there and takes
 * nothing off twice.
 */
async function depleteShelf({ db, DB_ID, order, lines, log }) {
  let moved = 0;

  for (const line of lines) {
    if (line.status === 'void') continue;

    const already = await db.listDocuments(DB_ID, 'product_moves', [
      Query.equal('ref_type', 'order_item'), Query.equal('ref_id', line.$id), Query.limit(1),
    ]).catch(() => ({ total: 0 }));
    if (already.total > 0) continue;

    // The variant is what sells when there is one; the product's own count only
    // means anything when there are no sizes.
    const variant = line.variant_id
      ? await db.getDocument(DB_ID, 'product_variants', line.variant_id).catch(() => null)
      : null;
    const item = await db.getDocument(DB_ID, 'menu_items', line.menu_item_id).catch(() => null);

    /*
      Only the shop's catalogue is counted this way.

      A restaurant tracks ingredients, not pieces, and its dishes have no shelf
      to come off. Neither does a bar: a drink's stock leaves through its
      recipe, in pourFromBottles below, which takes the measure out of the
      bottle it came from.

      This used to read "unless it has a variant", which was true only while
      the shop was the sole side with sizes. Now that a spirit sells as a
      single and a double, that spelling would take the double off a variant
      count AND pour it out of the bottle — the same drink leaving twice, and
      a bar short by however many doubles it sold.
    */
    if ((item?.module ?? 'kitchen') !== 'craft') continue;

    /*
      Work, not goods.

      Alterations and sewing are rung up at the same counter into the same
      takings, and they have no shelf. Depleting one takes a piece off a count
      that does not exist: it starts at nothing, goes to minus one, and keeps
      going, because nobody counts alterations and so nobody ever sees it.

      The maker is still credited — that runs off the sale, in the ledger
      below, not off the shelf — so a seamstress on a commission is paid for
      her work exactly as a basket-maker is paid for a basket.
    */
    if (item?.is_service === true) continue;

    await db.createDocument(DB_ID, 'product_moves', 'unique()', {
      venue_id: order.venue_id,
      menu_item_id: line.menu_item_id,
      variant_id: line.variant_id || '',
      consignor_id: line.consignor_id || '',
      type: 'sale',
      qty_delta: -(line.qty || 1),
      unit_price: line.unit_price || 0,
      ref_type: 'order_item',
      ref_id: line.$id,
      shift_id: order.shift_id || '',
    }).catch(() => undefined);

    if (variant) {
      await db.updateDocument(DB_ID, 'product_variants', variant.$id, {
        on_hand: (variant.on_hand || 0) - (line.qty || 1),
      }).catch(() => undefined);
    } else if (item) {
      await db.updateDocument(DB_ID, 'menu_items', item.$id, {
        on_hand: (item.on_hand || 0) - (line.qty || 1),
      }).catch(() => undefined);
    }
    moved++;
  }

  if (moved) log(`${moved} piece(s) off the shelf for ${order.order_no}`);
  return moved;
}

/**
 * Take a cocktail's ingredients off the shelf as it is poured.
 *
 * The kitchen does this at shift close, from what was sold, and that is right
 * for a kitchen: nobody needs to know at eight o'clock how much rice is left,
 * and a count at the end of the night is accurate enough to cost a menu from.
 *
 * A bar cannot wait. The whole reason a bar counts its bottles is to see one
 * running out BEFORE a customer orders the drink it makes, and a gin level
 * that only moves at midnight cannot tell anybody that. So a bar's recipes are
 * poured off at the moment the drink is paid for.
 *
 * Idempotent by the sale line, the same way the shop's shelf is: a payment
 * retried on a bad connection finds the movements already written and pours
 * nothing twice.
 *
 * The kitchen's dishes too, now. A kitchen whose ingredients only moved at
 * shift close spent every service looking at last night's figures, and its
 * count-in was measured against them. Each side pours from its own counter:
 * a dish off the kitchen's, a drink off the bar's. The shop is not here; its
 * pieces come off the shelf in depleteShelf. The close no longer deducts
 * anything, so nothing comes off twice.
 */
async function pourFromBottles({ db, DB_ID, order, lines, log }) {
  let poured = 0;

  /*
    A pour comes off the BAR, not off the business.

    A bar with nine tonics behind it and thirty-three in the store has nine to
    pour from. Taking the measure off the total would leave the bar's own level
    untouched, so the count at the end of the night would find nine where the
    system expected nine, every night, however much was actually sold — which
    is a stock system that reports success and measures nothing.
  */
  const places = await db.listDocuments(DB_ID, 'stock_locations', [
    Query.equal('venue_id', order.venue_id), Query.limit(50),
  ]).catch(() => ({ documents: [] }));
  /** Each side's counter: where its sales are poured from. Mirrors saleLocation in core. */
  // Never Suspense, which holds a count's surplus and is never poured from.
  const counterOf = (side) => places.documents
    .filter((l) => l.active !== false && l.kind !== 'suspense' && (l.module || 'kitchen') === side)
    .sort((a, b) => (a.sort || 0) - (b.sort || 0))
    .find((l) => l.kind === 'counter')
    || places.documents.find((l) => l.kind !== 'suspense' && (l.module || 'kitchen') === side)
    || null;

  for (const line of lines) {
    if (line.status === 'void') continue;

    const already = await db.listDocuments(DB_ID, 'stock_movements', [
      Query.equal('ref_type', 'order_item'), Query.equal('ref_id', line.$id), Query.limit(1),
    ]).catch(() => ({ total: 0 }));
    if (already.total > 0) continue;

    const item = await db.getDocument(DB_ID, 'menu_items', line.menu_item_id).catch(() => null);
    if (!item) continue;
    const side = item.module || 'kitchen';
    if (side === 'craft') continue;
    const bar = counterOf(side);

    const recipes = await db.listDocuments(DB_ID, 'recipes', [
      Query.equal('menu_item_id', line.menu_item_id), Query.limit(50),
    ]).catch(() => ({ documents: [] }));
    /*
      And each add-on chosen with it. An option with stock behind it (a
      double, an extra shot, a mixer) was priced and never poured, so every
      count found it missing and charged it to the bar. Mirrors pourRowsFor
      in core.
    */
    const addonIds = lineAddonIds(line.addons);
    const addonRows = addonIds.length
      ? await db.listDocuments(DB_ID, 'recipes', [
        Query.equal('addon_option_id', addonIds), Query.limit(100),
      ]).then((r) => r.documents).catch(() => [])
      : [];
    if (recipes.documents.length === 0 && addonRows.length === 0) continue;

    /*
      What was actually sold, not what the drink is called.

      A size may carry its own stock — a small Club and a large Club are two
      objects on two shelves — and where it does, its rows win outright rather
      than adding to the drink's. Taking both would pour the small as well and
      leave the bar one short every time somebody bought a large.

      A size with nothing of its own falls back to the drink's, so putting
      sizes on an existing cocktail does not silently stop it depleting.
      Mirrors recipeFor in core; the parity suite fails the build if they
      drift apart.
    */
    const mine = recipes.documents.filter((r) => !r.addon_option_id);
    const own = line.variant_id ? mine.filter((r) => r.variant_id === line.variant_id) : [];
    const applies = [
      ...(own.length > 0 ? own : mine.filter((r) => !r.variant_id)),
      // One pour per option chosen, in the order they were chosen.
      ...addonIds.flatMap((id) => addonRows.filter((r) => r.addon_option_id === id)),
    ];

    for (const r of applies) {
      const ingredient = await db.getDocument(DB_ID, 'ingredients', r.ingredient_id).catch(() => null);
      if (!ingredient) continue;

      /*
        The field is `qty_per_unit`, and wastage counts.

        Both of these are the kitchen's arithmetic, mirrored rather than
        reinvented: see theoreticalUsage. A bar spills and over-pours exactly
        as a kitchen trims, and a recipe that ignored wastage would report a
        shortage every single night for a reason nobody could act on.
      */
      const perUnit = (r.qty_per_unit || 0) * (1 + (r.wastage_bp || 0) / 10000);
      const used = perUnit * (line.qty || 1);
      if (!used) continue;

      await db.createDocument(DB_ID, 'stock_movements', 'unique()', {
        // Required, and easy to miss from a function that has the order in
        // hand and not the venue. Appwrite rejects the whole document without
        // it, so the pour would silently never happen.
        venue_id: order.venue_id,
        ingredient_id: r.ingredient_id,
        type: 'sale_depletion',
        qty_delta: -used,
        unit_cost: ingredient.base_unit_cost || 0,
        location_id: bar ? bar.$id : '',
        ref_type: 'order_item',
        ref_id: line.$id,
        shift_id: order.shift_id || '',
        note: `${line.name_snapshot}`,
      }).catch(() => undefined);

      if (bar) {
        // The bar's own level, and the total put back together from the places
        // afterwards. Mirrors adjustLevel in core.
        const rows = await db.listDocuments(DB_ID, 'stock_levels', [
          Query.equal('ingredient_id', r.ingredient_id), Query.equal('location_id', bar.$id), Query.limit(1),
        ]).catch(() => ({ documents: [] }));
        const at = rows.documents[0];
        const next = (at ? at.qty : 0) - used;
        if (at) {
          await db.updateDocument(DB_ID, 'stock_levels', at.$id, { qty: next }).catch(() => undefined);
        } else {
          await db.createDocument(DB_ID, 'stock_levels', 'unique()', {
            ingredient_id: r.ingredient_id, location_id: bar.$id, qty: next,
          }).catch(() => undefined);
        }
        const all = await db.listDocuments(DB_ID, 'stock_levels', [
          Query.equal('ingredient_id', r.ingredient_id), Query.limit(50),
        ]).catch(() => ({ documents: [] }));
        // Every other place as read, this one as just written: a row created a
        // moment ago is already in the list. Mirrors adjustLevel in core.
        const total = all.documents.filter((l) => l.location_id !== bar.$id).reduce((sum, l) => sum + (l.qty || 0), 0) + next;
        await db.updateDocument(DB_ID, 'ingredients', r.ingredient_id, {
          current_qty: Number(total.toFixed(4)),
        }).catch(() => undefined);
      } else {
        /*
          The shelf is allowed to go below nothing.

          Clamping at zero would hide the one thing this is for. A bar pouring
          from a bottle the system thinks is empty is either a bottle nobody
          booked in or a recipe with the wrong measure on it, and a level stuck
          politely at zero says neither. The count settles it.
        */
        await db.updateDocument(DB_ID, 'ingredients', r.ingredient_id, {
          current_qty: (ingredient.current_qty || 0) - used,
        }).catch(() => undefined);
      }

      poured++;
    }
  }

  if (poured) log(`${poured} ingredient(s) taken off the shelf for ${order.order_no}`);
  return poured;
}

/**
 * Credit every consignor whose work was on a bill that has just been settled.
 *
 * On payment, not on the sale. An order that is cancelled, voided or walked out
 * on owes nobody anything, and a credit written at the till and reversed later
 * is two lines on somebody's statement where there should be none.
 *
 * Server-side, and only server-side. The ledger collection is created by
 * nobody: a credit a till could type is not a record of anything, and this is
 * the number a maker is paid from. It is also the only place with a guaranteed
 * view of every payment against the bill, which is what "fully paid" means when
 * a bill can be split three ways.
 *
 * Safe to run twice, `order_item_id` carries a unique index, so a payment
 * retried on a bad connection collides instead of paying somebody twice.
 */
async function creditConsignors({ db, DB_ID, payment, log }) {
  const order = await db.getDocument(DB_ID, 'orders', payment.order_id).catch(() => null);
  if (!order) return { skipped: 'no order' };

  // Everything taken against this bill, however many goes it took. Read back
  // rather than trusting the payment that triggered this: a part payment must
  // not credit anybody, and the row that completes a split is not special.
  const paid = await db.listDocuments(DB_ID, 'payments', [
    Query.equal('order_id', order.$id), Query.limit(100),
  ]).catch(() => ({ documents: [] }));
  const taken = paid.documents
    .filter((p) => p.status !== 'voided' && p.status !== 'refunded')
    .reduce((sum, p) => sum + (p.amount || 0), 0);
  if (taken < (order.total || 0)) return { skipped: 'not settled yet' };

  const items = await db.listDocuments(DB_ID, 'order_items', [
    Query.equal('order_id', order.$id), Query.limit(100),
  ]);
  // Stock comes off the shelf for everything the shop sells, whoever owns it.
  // Done here rather than at the till because a till on a bad connection is
  // exactly where a decrement gets lost, and a count that drifts is a count
  // nobody trusts a week later.
  await depleteShelf({ db, DB_ID, order, lines: items.documents, log });
  await pourFromBottles({ db, DB_ID, order, lines: items.documents, log });

  const mine = items.documents.filter((i) => i.status !== 'void' && i.consignor_id);
  if (mine.length === 0) return { ok: true, credited: 0, note: 'nothing on consignment' };

  const settings = await db.getDocument(DB_ID, 'settings', 'main').catch(() => ({}));
  const at = new Date().toISOString();
  let credited = 0;

  for (const line of mine) {
    const consignor = await db.getDocument(DB_ID, 'consignors', line.consignor_id).catch(() => null);

    // Most specific first: the piece, then the maker, then the shop's default.
    // Through money.js rather than open-coded here, so the browser and the
    // server cannot drift; the parity suite fails the build if they do.
    const rate = rateFor(line, consignor, settings);
    const flat = flatFor(line, consignor);
    const split = splitSale(line.line_total || 0, rate, flat, line.qty || 1);
    const { gross, commission } = split;

    try {
      await db.createDocument(DB_ID, 'consignor_ledger', 'unique()', {
        venue_id: order.venue_id,
        consignor_id: line.consignor_id,
        entry_at: at,
        kind: 'sale',
        amount: gross - commission,
        description: `${line.name_snapshot}${line.variant_label ? ` · ${line.variant_label}` : ''}`,
        order_id: order.$id,
        order_item_id: line.$id,
        menu_item_id: line.menu_item_id,
        variant_label: line.variant_label || '',
        qty: line.qty,
        gross,
        commission,
        commission_bp: split.bp,
        commission_flat: split.flat,
        created_by: payment.taken_by || '',
      });
      credited++;
    } catch (e) {
      // Already credited. The unique index did its job; carry on rather than
      // failing a sale that has already been paid for.
      if (!/already exists|unique/i.test(e.message || '')) throw e;
    }
  }

  if (credited) log(`Credited ${credited} consignment line(s) on ${order.order_no}`);
  return { ok: true, credited };
}

/**
 * Turn a recorded payout into the ledger line that moves the balance.
 *
 * The admin app writes the payout. It cannot write the ledger, and should not
 * be able to: the ledger is what a maker is paid from, and a balance somebody
 * can type into is not evidence. So the payment is recorded as an event and the
 * server draws the conclusion, which is the same shape as a sale crediting on
 * payment rather than at the till.
 *
 * Safe to run twice. A payout already carrying a ledger line is left alone, so
 * a retried event cannot pay somebody down twice.
 */
async function postPayoutToLedger({ db, DB_ID, payout, log }) {
  if (payout.status === 'reversed') return { skipped: 'reversed' };
  if (!(payout.amount > 0)) return { skipped: 'nothing to post' };

  const already = await db.listDocuments(DB_ID, 'consignor_ledger', [
    Query.equal('payout_id', payout.$id), Query.limit(1),
  ]).catch(() => ({ documents: [] }));
  if (already.documents.length > 0) return { skipped: 'already posted' };

  await db.createDocument(DB_ID, 'consignor_ledger', 'unique()', {
    venue_id: payout.venue_id || '',
    consignor_id: payout.consignor_id,
    entry_at: payout.paid_at || new Date().toISOString(),
    kind: 'payout',
    // Negative: paying somebody reduces what they are owed.
    amount: -payout.amount,
    description: `Paid ${payout.method}${payout.transaction_ref ? ` · ${payout.transaction_ref}` : ''}`,
    payout_id: payout.$id,
    created_by: payout.paid_by || '',
  });

  log(`Posted payout ${payout.reference} to the ledger.`);
  return { ok: true, posted: payout.amount };
}

/** How long after sending an order a customer may still call it back. */
const CANCEL_WINDOW_MS = 2 * 60 * 1000;

/*
  How much notice a group has to give to cancel.

  Mirrors CHANGE_CUTOFF_DAYS in packages/core/src/booking-changes.ts. The two
  are the same number on purpose: a party that cannot change a booking five
  days out cannot get out of it another way either, and two different answers
  to "how late is too late" is how a rule stops being believed.
*/
const CANCEL_BOOKING_DAYS = 5;

/**
 * Honour a cancellation request, or say why not.
 *
 * Two things can close the window, and both are checked here rather than in the
 * browser, because a clock on a phone is whatever its owner sets it to.
 *
 * The first is time. The second is the kitchen: once a cook has taken the
 * ticket, the food may already be on. The request is refused then even if the
 * two minutes have not run out, because the alternative is a customer cancelling
 * a dish that is halfway cooked and a kitchen finding out by reading a screen.
 * A guest in that position can still ask staff; a person can weigh whether the
 * pan has gone on, which is precisely the judgement this cannot make.
 *
 * The row is always updated, never deleted. Somebody asking tomorrow why the
 * food they thought they had called off still arrived deserves an answer.
 */
/**
 * Take a paid sale back out again.
 *
 * Runs here, not in the browser, because `consignor_ledger` has no create,
 * update or delete permission for anybody at all. That is deliberate: it is
 * what a maker is paid from, and a balance somebody can type into is not
 * evidence. An admin asks, and the thing holding the API key acts.
 *
 * Stock goes back by INVERTING THE MOVEMENTS THAT HAPPENED, not by working out
 * afresh what the sale should have used. A recipe edited since the sale, a
 * pack size corrected, a variant renamed — any of those make a recomputed
 * reversal put back a different amount from what was taken, and the error is
 * silent and permanent. The movement rows are the record of what actually
 * left the shelf, so they are what gets undone.
 *
 * Two modes, because two different things are asked for in the same words:
 *
 *   erase   a test. Nothing should be left anywhere, so the movement rows go
 *           too and the shelf simply reads as it did before.
 *   refund  a real sale coming back. The stock returns as its own movement, so
 *           the history reads as a sale and a return rather than as a sale
 *           that quietly unhappened.
 *
 * The order itself, its lines and its payments are left to the admin page,
 * which already removes them with the audit entry and the shift recomputation
 * that belong with that. Doing it in two places is how the two drift apart.
 *
 * The consignment credit is REMOVED in both modes rather than reversed. A
 * statement carrying "Sale 49" and "Refund -49" for a piece that never left
 * the shop is one a maker has to read twice and the shop has to explain. The
 * exception is a line already paid out: the payout points at it, so deleting
 * would leave real money sitting against nothing. Those get an opposite entry
 * and the note says so.
 */
/**
 * The same product, from a different supplier.
 *
 * Runs here for the reason reverseSale does: `consignor_ledger` has no create,
 * update or delete permission for anybody at all, because it is what a maker
 * is paid from. An admin says what should happen; the thing holding the API
 * key does it.
 *
 * Four modes, differing along two axes — whether the stock on the shelf
 * changes hands, and whether anything already recorded does. Mirrors
 * reassign.ts in core, which carries the reasoning and the tests.
 *
 * One rule holds across all four: an entry already PAID OUT never moves. The
 * payout points at it, so moving it would leave real money sitting against a
 * sale that is no longer on the statement it was paid from. Those are counted
 * and named rather than silently skipped.
 */
async function reassignSupplier({ db, DB_ID, doc, log }) {
  const settle = (status, note) =>
    db.updateDocument(DB_ID, 'consignor_reassignments', doc.$id, {
      status,
      note: (note || '').slice(0, 1000),
    }).catch(() => undefined);

  const item = await db.getDocument(DB_ID, 'menu_items', doc.menu_item_id).catch(() => null);
  if (!item) return settle('failed', 'That product no longer exists.').then(() => ({ ok: false }));

  const from = doc.from_consignor_id || '';
  const to = doc.to_consignor_id;
  const mode = doc.mode;
  const said = [];

  /** Everything of a kind belonging to this product and the old supplier. */
  const mine = async (collection) => {
    const q = [Query.equal('menu_item_id', item.$id), Query.limit(100)];
    if (from) q.push(Query.equal('consignor_id', from));
    const out = [];
    let cursor = null;
    for (;;) {
      const page = await db.listDocuments(DB_ID, collection, cursor ? [...q, Query.cursorAfter(cursor)] : q)
        .catch(() => ({ documents: [] }));
      out.push(...page.documents);
      if (page.documents.length < 100) return out;
      cursor = page.documents[page.documents.length - 1].$id;
    }
  };

  /* --------------------------------------------------------- the shelf itself */

  if (mode === 'split') {
    /*
      Two products, because a product row has one owner.

      Leaving the old stock with the old maker and giving new deliveries to the
      new one cannot be done by changing a field: the shelf has to become two
      things with the same name. The alternative is telling a maker their
      remaining baskets now belong to a supplier who never brought them.

      The new one starts empty. It is the row the next delivery books into.
    */
    const copy = await db.createDocument(DB_ID, 'menu_items', 'unique()', {
      category_id: item.category_id,
      name: item.name,
      description: item.description || '',
      price: item.price || 0,
      active: true,
      prep_minutes: 0,
      station: 'inherit',
      station_key: '',
      sort: item.sort || 0,
      track_stock: false,
      image_focal_x: 0.5,
      image_focal_y: 0.5,
      module: 'craft',
      consignor_id: to,
      // Deliberately not copied: the picture belongs to the old maker's piece,
      // the barcode is one physical label, and the count starts at nothing.
      on_hand: 0,
      is_one_off: false,
    }).catch(() => null);
    if (!copy) return settle('failed', 'Could not create the second product.').then(() => ({ ok: false }));
    said.push(`A second "${item.name}" was created for the new supplier, empty.`);
    said.push(`${item.on_hand || 0} on the shelf stayed with the old supplier.`);
    await settle('done', said.join(' '));
    log(`Split ${item.name} between suppliers`);
    return { ok: true, mode, created: copy.$id };
  }

  await db.updateDocument(DB_ID, 'menu_items', item.$id, { consignor_id: to }).catch(() => undefined);
  said.push('The product now belongs to the new supplier.');
  if (item.on_hand) said.push(`${item.on_hand} on the shelf moved with it.`);

  if (mode === 'future_and_stock') {
    said.push('Sales already made were left with the old supplier.');
    await settle('done', said.join(' '));
    log(`${item.name} moved to a new supplier, history untouched`);
    return { ok: true, mode };
  }

  /* ------------------------------------------------------------- the history */

  // Both ends included: somebody naming the day the supplier changed means
  // that whole day, and a window stopping at the previous midnight leaves a
  // day behind with nothing on screen to say so.
  const withinWindow = (at) => {
    if (mode !== 'period') return true;
    if (!at) return false;
    if (doc.from_at && at < doc.from_at) return false;
    if (doc.to_at && at > doc.to_at) return false;
    return true;
  };

  let moved = 0;
  let paidOut = 0;

  for (const e of await mine('consignor_ledger')) {
    if (!withinWindow(e.entry_at || e.$createdAt)) continue;
    if ((e.payout_id || '').trim()) { paidOut += 1; continue; }
    await db.updateDocument(DB_ID, 'consignor_ledger', e.$id, { consignor_id: to }).catch(() => undefined);
    moved += 1;
  }

  let movesMoved = 0;
  for (const m of await mine('product_moves')) {
    if (!withinWindow(m.$createdAt)) continue;
    await db.updateDocument(DB_ID, 'product_moves', m.$id, { consignor_id: to }).catch(() => undefined);
    movesMoved += 1;
  }

  // The sale lines too, so a receipt reprinted next year names the supplier
  // the statement was actually settled against.
  let linesMoved = 0;
  for (const l of await mine('order_items')) {
    if (!withinWindow(l.$createdAt)) continue;
    await db.updateDocument(DB_ID, 'order_items', l.$id, { consignor_id: to }).catch(() => undefined);
    linesMoved += 1;
  }

  said.push(`${moved} statement entr${moved === 1 ? 'y' : 'ies'}, ${movesMoved} stock movement${movesMoved === 1 ? '' : 's'} and ${linesMoved} sale line${linesMoved === 1 ? '' : 's'} moved.`);
  if (paidOut > 0) {
    said.push(`${paidOut} could not move because the old supplier has already been paid for ${paidOut === 1 ? 'it' : 'them'}; ${paidOut === 1 ? 'it stays' : 'they stay'} where ${paidOut === 1 ? 'it is' : 'they are'}.`);
  }

  const note = said.join(' ');
  log(`${item.name}: ${note}`);
  await settle('done', note);
  return { ok: true, mode, moved, paidOut };
}

async function reverseSale({ db, DB_ID, doc, log }) {
  const settle = (status, note) =>
    db.updateDocument(DB_ID, 'order_reversals', doc.$id, {
      status,
      note: (note || '').slice(0, 1000),
    }).catch(() => undefined);

  const erase = doc.mode === 'erase';
  const order = await db.getDocument(DB_ID, 'orders', doc.order_id).catch(() => null);
  if (!order) return settle('failed', 'That order no longer exists.').then(() => ({ ok: false }));

  const items = await db.listDocuments(DB_ID, 'order_items', [
    Query.equal('order_id', order.$id), Query.limit(100),
  ]).catch(() => ({ documents: [] }));
  const lineIds = items.documents.map((l) => l.$id);
  const said = [];

  /* ------------------------------------------------- the pieces, back on the shelf */

  let putBack = 0;
  for (const lineId of lineIds) {
    const moves = await db.listDocuments(DB_ID, 'product_moves', [
      Query.equal('ref_type', 'order_item'), Query.equal('ref_id', lineId), Query.limit(50),
    ]).catch(() => ({ documents: [] }));

    for (const m of moves.documents) {
      const back = -(m.qty_delta || 0);
      if (!back) continue;

      if (m.variant_id) {
        const v = await db.getDocument(DB_ID, 'product_variants', m.variant_id).catch(() => null);
        if (v) {
          await db.updateDocument(DB_ID, 'product_variants', v.$id, {
            on_hand: (v.on_hand || 0) + back,
          }).catch(() => undefined);
        }
      } else if (m.menu_item_id) {
        const it = await db.getDocument(DB_ID, 'menu_items', m.menu_item_id).catch(() => null);
        if (it) {
          await db.updateDocument(DB_ID, 'menu_items', it.$id, {
            on_hand: (it.on_hand || 0) + back,
          }).catch(() => undefined);
        }
      }

      if (erase) {
        await db.deleteDocument(DB_ID, 'product_moves', m.$id).catch(() => undefined);
      } else {
        // The opposite move, so the history reads as a sale and a return
        // rather than as a sale that quietly unhappened.
        await db.createDocument(DB_ID, 'product_moves', 'unique()', {
          venue_id: m.venue_id,
          menu_item_id: m.menu_item_id,
          variant_id: m.variant_id || '',
          consignor_id: m.consignor_id || '',
          type: 'refund',
          qty_delta: back,
          unit_price: m.unit_price || 0,
          ref_type: 'order_item',
          ref_id: '',
          shift_id: order.shift_id || '',
          note: `Reversed: ${doc.reason || 'no reason given'}`,
        }).catch(() => undefined);
      }
      putBack += back;
    }
  }
  if (putBack) said.push(`${putBack} piece(s) back on the shelf.`);

  /* ------------------------------------------------------ the bar, back in the bottle */

  let pouredBack = 0;
  for (const lineId of lineIds) {
    const moves = await db.listDocuments(DB_ID, 'stock_movements', [
      Query.equal('ref_type', 'order_item'), Query.equal('ref_id', lineId), Query.limit(50),
    ]).catch(() => ({ documents: [] }));

    for (const m of moves.documents) {
      const back = -(m.qty_delta || 0);
      if (!back) continue;

      // Back to the same place it came off. Putting it on the total, or on
      // the store, would leave the bar's own level short and the next count
      // wrong in a way nobody could trace.
      if (m.location_id) {
        const rows = await db.listDocuments(DB_ID, 'stock_levels', [
          Query.equal('ingredient_id', m.ingredient_id),
          Query.equal('location_id', m.location_id),
          Query.limit(1),
        ]).catch(() => ({ documents: [] }));
        const at = rows.documents[0];
        if (at) {
          await db.updateDocument(DB_ID, 'stock_levels', at.$id, { qty: (at.qty || 0) + back }).catch(() => undefined);
        }
      }

      if (erase) {
        await db.deleteDocument(DB_ID, 'stock_movements', m.$id).catch(() => undefined);
      } else {
        await db.createDocument(DB_ID, 'stock_movements', 'unique()', {
          venue_id: m.venue_id,
          ingredient_id: m.ingredient_id,
          type: 'adjustment',
          qty_delta: back,
          unit_cost: m.unit_cost || 0,
          location_id: m.location_id || '',
          ref_type: 'order_item',
          ref_id: '',
          shift_id: order.shift_id || '',
          note: `Reversed: ${doc.reason || 'no reason given'}`,
        }).catch(() => undefined);
      }
      pouredBack += 1;
    }
  }
  if (pouredBack) said.push(`${pouredBack} pour(s) put back.`);

  /* -------------------------------------------------------- the maker's statement */

  const entries = await db.listDocuments(DB_ID, 'consignor_ledger', [
    Query.equal('order_id', order.$id), Query.limit(100),
  ]).catch(() => ({ documents: [] }));

  let removed = 0;
  let offset = 0;
  for (const e of entries.documents) {
    if ((e.payout_id || '').trim()) {
      // Already paid for. Deleting would leave the payout covering a sale that
      // does not exist, and the statement would stop adding up.
      await db.createDocument(DB_ID, 'consignor_ledger', 'unique()', {
        venue_id: e.venue_id,
        consignor_id: e.consignor_id,
        entry_at: new Date().toISOString(),
        kind: 'refund',
        amount: -(e.amount || 0),
        description: `Reversed: ${e.description || ''}`.slice(0, 200),
        order_id: '',
        menu_item_id: e.menu_item_id || '',
        variant_label: e.variant_label || '',
        qty: e.qty || 0,
        gross: -(e.gross || 0),
        commission: -(e.commission || 0),
        created_by: doc.requested_by || '',
      }).catch(() => undefined);
      offset += 1;
    } else {
      await db.deleteDocument(DB_ID, 'consignor_ledger', e.$id).catch(() => undefined);
      removed += 1;
    }
  }
  if (removed) said.push(`${removed} consignment entr${removed === 1 ? 'y' : 'ies'} removed from the statement.`);
  if (offset) {
    said.push(`${offset} could not be removed because the maker has already been paid for `
      + `${offset === 1 ? 'it' : 'them'}; an opposite entry was written instead.`);
  }

  /*
    The order, its lines and its payments are deliberately NOT touched here.

    The admin page already cancels or deletes them, with the audit entry and
    the shift recomputation that go with it, and doing it twice from two
    places is how the two drift. This does only the part a browser cannot:
    stock levels, which need reading the movements back, and the consignor
    ledger, which nobody is permitted to write to at all.

    The page waits for this to finish before removing the order, because the
    lines have to still exist for the movements to be found.
  */
  const note = said.join(' ') || 'Nothing needed putting back.';
  log(`Reversed ${order.order_no || order.$id} (${doc.mode}): ${note}`);
  await settle('done', note);
  return { ok: true, mode: doc.mode, note };
}

async function cancelForCustomer({ db, DB_ID, doc, log }) {
  const settle = (status, refused_reason) =>
    db.updateDocument(DB_ID, 'order_cancellations', doc.$id, {
      status,
      ...(refused_reason ? { refused_reason } : {}),
    }).catch(() => undefined);

  const order = await db.getDocument(DB_ID, 'orders', doc.order_id).catch(() => null);
  if (!order) {
    await settle('refused', 'That order could not be found.');
    return { ok: true, refused: 'no such order' };
  }

  if (['CANCELLED', 'REJECTED'].includes(order.status)) {
    // Already off. Not a refusal, they got what they asked for.
    await settle('cancelled');
    return { ok: true, already: true };
  }

  /*
    A group cancelling a booking, which is a different thing entirely.

    The two-minute window below is for "I pressed send too fast" — it is short
    because a kitchen must not be throwing away food somebody has started. A
    party cancelling a booking made three weeks ago is not that: nothing has
    been cooked, nothing has been started, and the sitting is days away. What
    protects the kitchen there is notice, not speed, so the rule is the same
    one the form uses — five clear days before the FIRST sitting of the
    booking, because a stay is shopped for as a whole.

    Checked here and not only on the form. The date is on the booking and the
    clock is the browser's, and both belong to whoever is holding the page.
  */
  if (order.is_group && order.status === 'SCHEDULED') {
    const booking = order.group_booking_id
      ? await db.getDocument(DB_ID, 'group_bookings', order.group_booking_id).catch(() => null)
      : null;
    const firstAt = Date.parse(booking?.first_at || order.scheduled_for || '');
    const daysLeft = Number.isFinite(firstAt)
      ? Math.floor((firstAt - Date.now()) / 86400000)
      : Number.NaN;

    if (!Number.isFinite(daysLeft)) {
      await settle('refused', 'This booking has no date on it. Please ring the restaurant.');
      return { ok: true, refused: 'no date' };
    }
    if (daysLeft < CANCEL_BOOKING_DAYS) {
      await settle(
        'refused',
        `A booking can only be cancelled ${CANCEL_BOOKING_DAYS} days or more before the first sitting, and that `
        + 'has passed. The food is already being shopped for. Please ring the restaurant.',
      );
      return { ok: true, refused: 'too close' };
    }

    await db.updateDocument(DB_ID, 'orders', order.$id, {
      status: 'CANCELLED',
      rejected_at: new Date().toISOString(),
      reject_reason_code: 'customer_request',
      reject_reason_note: `Group booking cancelled by the customer, ${daysLeft} days before the first sitting.`,
    });
    // The place it was holding in a capped slot goes back, or the slot stays
    // full of a party that is not coming.
    if (order.preorder_seat_id) {
      await db.deleteDocument(DB_ID, 'preorder_seats', order.preorder_seat_id).catch(() => undefined);
    }
    await settle('cancelled');
    log(`${order.order_no} cancelled with the booking, ${daysLeft} days out`);

    /*
      And once the LAST sitting is off, the booking itself is off.

      Written here rather than by the page, for two reasons. A guest is not
      staff and cannot write to the booking — they never could, and giving
      them that would let anybody holding a link mark a booking whatever they
      liked. And the cancellation is settled one order at a time, so only the
      server is in a position to know that the last one has just gone.

      Marking it is also what TELLS everybody: notify watches this collection,
      so the party and the restaurant each get one message about the booking
      rather than one per sitting, and there is no way to cancel a booking
      and not say so. Nobody was told at all before this.
    */
    if (order.group_booking_id) {
      const siblings = await db.listDocuments(DB_ID, 'orders', [
        Query.equal('group_booking_id', order.group_booking_id),
        Query.limit(100),
      ]).then((r) => r.documents).catch(() => []);
      const allOff = siblings.length > 0
        && siblings.every((o) => ['CANCELLED', 'REJECTED'].includes(o.status));
      if (allOff && booking && booking.status !== 'cancelled') {
        await db.updateDocument(DB_ID, 'group_bookings', order.group_booking_id, {
          status: 'cancelled',
          decided_at: new Date().toISOString(),
          decided_note: `Cancelled by the party, ${daysLeft} days before the first sitting.`,
        }).catch((e) => log(`Could not mark booking ${order.group_booking_id} cancelled: ${e.message}`));
      }
    }

    return { ok: true, cancelled: order.order_no };
  }

  const age = Date.now() - Date.parse(order.$createdAt);
  if (!(age <= CANCEL_WINDOW_MS)) {
    await settle('refused', 'The two minutes to cancel have passed. Please speak to a member of staff.');
    return { ok: true, refused: 'window closed' };
  }

  if (order.status !== 'PENDING' || order.accepted_at) {
    await settle('refused', 'The kitchen has already started this order. Please speak to a member of staff.');
    return { ok: true, refused: 'kitchen started' };
  }

  if (order.payment_status === 'paid' || order.payment_status === 'partial') {
    await settle('refused', 'This order has already been paid for. Please speak to a member of staff.');
    return { ok: true, refused: 'already paid' };
  }

  await db.updateDocument(DB_ID, 'orders', order.$id, {
    status: 'CANCELLED',
    rejected_at: new Date().toISOString(),
    reject_reason_code: 'customer_request',
    reject_reason_note: 'Cancelled by the customer within two minutes of ordering.',
  });
  await settle('cancelled');

  log(`${order.order_no} cancelled by the customer after ${Math.round(age / 1000)}s`);
  return { ok: true, cancelled: order.order_no };
}

export default async ({ req, res, log, error }) => {
  const client = new Client()
    .setEndpoint(process.env.APPWRITE_FUNCTION_API_ENDPOINT || process.env.APPWRITE_ENDPOINT)
    .setProject(process.env.APPWRITE_FUNCTION_PROJECT_ID || process.env.APPWRITE_PROJECT_ID)
    .setKey(process.env.APPWRITE_API_KEY);

  const db = new Databases(client);
  const DB_ID = process.env.DB_ID || 'snpos';

  const doc = req.bodyJson ?? (req.body ? JSON.parse(req.body) : null);
  if (!doc?.$id) return res.json({ ok: true, skipped: 'nothing sent' });

  const events = (req.headers['x-appwrite-event'] || '').split(',').filter(Boolean);

  // ------------------------------------------------------ voucher redeemed
  //
  // Triggered by the redemption row itself, not by the order.
  //
  // It used to be done on the order's own event, and that was a race it lost
  // more often than it won: the browser writes the order first and the
  // redemption a moment later, so this function ran, found no redemption, and
  // moved on, which is why a code with five uses could be typed for ever and
  // the count never moved. The row exists by definition when its own creation
  // is the trigger.
  if (events.some((e) => e.includes('collections.discount_redemptions'))) {
    try {
      const settings = await db.getDocument(DB_ID, 'settings', 'main');
      return res.json(await redeem({ db, DB_ID, doc, settings, log, error }));
    } catch (e) {
      error(`Redemption check failed for ${doc.$id}: ${e.message}`);
      return res.json({ ok: false, error: e.message }, 500);
    }
  }

  // --------------------------------------------------------- a bill settled
  if (events.some((e) => e.includes('collections.payments'))) {
    /*
      THE SAME BILL PAID TWICE, CAUGHT HERE BECAUSE NOTHING ELSE CAN.

      A GH₵270 order arrived with three GH₵270 cash payments on it and the
      night's takings were over by GH₵540. The till refuses to take more than
      a bill owes — but to know what it owes it must READ what is already on
      it, and when that read fails it takes the money anyway, on purpose,
      because a restaurant has to be able to sell in a power cut. So on a bad
      connection the check is skipped exactly when somebody is most likely to
      press the button again.

      This runs on the server, once per payment, with every row already
      written in front of it. A surplus row is VOIDED rather than deleted:
      the drawer was counted against these rows, and a row that says money was
      recorded and taken back out is the only version a person counting can
      make sense of. See duplicate-payment.js, and voidPayment in core, which
      does the same thing by hand from the Orders page.
    */
    try {
      const order = doc.order_id
        ? await db.getDocument(DB_ID, 'orders', doc.order_id).catch(() => null)
        : null;
      if (order) {
        const rows = await db.listDocuments(DB_ID, 'payments', [
          Query.equal('order_id', doc.order_id),
          Query.limit(100),
        ]).then((r) => r.documents).catch(() => []);

        const verdict = surplusPayment({
          payment: doc,
          payments: rows,
          orderTotal: Number(order.total) || 0,
        });

        if (verdict.surplus) {
          await db.updateDocument(DB_ID, 'payments', doc.$id, {
            status: 'voided',
            reference: `${doc.reference ? `${doc.reference} · ` : ''}duplicate, voided automatically`.slice(0, 120),
          });
          error(`Voided a duplicate payment on ${order.order_no || doc.order_id}: ${verdict.why}`);
          /*
            And the bill is settled from what is left, not assumed.

            This used to say the order's status was "unchanged and correct:
            it was already paid by the row that came first". That holds only
            if the till got it right when that first row landed — and the
            whole reason ORD0889 read partial on a bill paid in full is that
            it sometimes cannot. See settleBill.
          */
          await settleBill({ db, DB_ID, Query, orderId: doc.order_id, log, error })
            .catch((e) => error(`Could not settle ${doc.order_id}: ${e.message}`));
          return res.json({ ok: true, voided: doc.$id, reason: 'duplicate', covered: verdict.covered });
        }
      }
    } catch (e) {
      // Never fatal. A payment that could not be checked is still a payment,
      // and refusing to credit a consignor because a duplicate check went
      // wrong would turn a rare bookkeeping fault into a daily one.
      error(`Duplicate-payment check failed for ${doc.$id}, letting it stand: ${e.message}`);
    }

    /*
      WHAT THE BILL NOW READS, before anything else is decided from it.

      The till writes this too, the moment it records the payment, so the
      screen moves at once — but it works it out by reading every payment back,
      and a read that fails comes back empty, which is indistinguishable from
      "nothing has ever been paid". Here every row is already written and
      visible. See settleBill.

      Its own step rather than folded into the consignor credit below, which
      returns early on a part-paid bill: a bill going from unpaid to partial is
      exactly the case that must still be recorded.
    */
    await settleBill({ db, DB_ID, Query, orderId: doc.order_id, log, error })
      .catch((e) => error(`Could not settle ${doc.order_id}: ${e.message}`));

    try {
      return res.json(await creditConsignors({ db, DB_ID, payment: doc, log }));
    } catch (e) {
      error(`Consignor credit failed for payment ${doc.$id}: ${e.message}`);
      return res.json({ ok: false, error: e.message }, 500);
    }
  }

  // ------------------------------------------------------- a consignor paid
  //
  // The admin app records the payment; the ledger line is drawn here, because
  // nothing in a browser may write to the ledger.
  if (events.some((e) => e.includes('collections.consignor_payouts'))) {
    try {
      return res.json(await postPayoutToLedger({ db, DB_ID, payout: doc, log }));
    } catch (e) {
      error(`Payout posting failed for ${doc.$id}: ${e.message}`);
      return res.json({ ok: false, error: e.message }, 500);
    }
  }

  // ------------------------------------------------------ customer cancelled
  //
  // The guest asked; the server decides. The window is short on purpose: a
  // couple of minutes covers the ordinary "wrong thing, sent too fast" and
  // stops short of food that has been started.
  // An admin asking for a paid sale to be taken back out. Only the server may
  // touch the consignor ledger, so the request comes in as a row and the work
  // happens here.
  // An admin moving a product to a different supplier. Only the server may
  // touch the consignor ledger, so the request arrives as a row.
  if (events.some((e) => e.includes('collections.consignor_reassignments'))) {
    if (doc.status && doc.status !== 'requested') return res.json({ skipped: 'already handled' });
    try {
      return res.json(await reassignSupplier({ db, DB_ID, doc, log }));
    } catch (e) {
      error(`Reassignment failed for ${doc.$id}: ${e.message}`);
      await db.updateDocument(DB_ID, 'consignor_reassignments', doc.$id, {
        status: 'failed', note: e.message.slice(0, 1000),
      }).catch(() => undefined);
      return res.json({ ok: false, error: e.message }, 500);
    }
  }

  if (events.some((e) => e.includes('collections.order_reversals'))) {
    if (doc.status && doc.status !== 'requested') return res.json({ skipped: 'already handled' });
    try {
      return res.json(await reverseSale({ db, DB_ID, doc, log }));
    } catch (e) {
      error(`Reversal failed for ${doc.$id}: ${e.message}`);
      await db.updateDocument(DB_ID, 'order_reversals', doc.$id, {
        status: 'failed', note: e.message.slice(0, 1000),
      }).catch(() => undefined);
      return res.json({ ok: false, error: e.message }, 500);
    }
  }

  if (events.some((e) => e.includes('collections.order_cancellations'))) {
    try {
      return res.json(await cancelForCustomer({ db, DB_ID, doc, log }));
    } catch (e) {
      error(`Cancellation failed for ${doc.$id}: ${e.message}`);
      return res.json({ ok: false, error: e.message }, 500);
    }
  }

  const order = doc;

  try {
    const settings = await db.getDocument(DB_ID, 'settings', 'main');

    // ------------------------------------------------ the real order number
    //
    // A guest cannot read the order list; that is the whole point of the
    // permissions on the collection, so they cannot work out what number
    // comes next. They send a placeholder starting with "~" and it is settled
    // here, where the server can see every order.
    //
    // Done first, before the re-pricing below, because a customer is staring
    // at a screen waiting for this number.
    //
    // The rule itself mirrors nextOrderNo() in packages/core/src/orders.ts.
    // Two copies because a browser bundle and a function bundle cannot share
    // one; if you change the numbering, change it in both.
    if ((order.order_no || '').startsWith('~')) {
      // Each side counts on its own, so a shop receipt and a restaurant
      // receipt can never wear the same number.
      const side = order.module === 'craft' ? 'craft' : 'kitchen';
      const prefix = side === 'craft'
        ? (settings.craft_order_prefix ?? 'S') || (settings.order_number_prefix || '')
        : settings.order_number_prefix || '';
      const padding = Math.max(1, settings.order_number_padding || 4);
      // A window rather than just the last order. Several placeholders can be
      // in flight at once on a busy night, and the newest row is quite likely
      // to be one of them, including this order itself.
      //
      // Filtering happens below rather than in the query on purpose:
      // `order_no` is only the second half of the composite unique index, so
      // Appwrite refuses to query it on its own. Asking anyway threw here,
      // killed the function, and left every order stuck on its placeholder, 
      // which is exactly what "Order ~msciu67tsi36" was.
      const queries = [
        Query.equal('venue_id', order.venue_id),
        Query.orderDesc('$createdAt'),
        Query.limit(80),
      ];
      if (settings.order_number_mode === 'daily') {
        const midnight = new Date();
        midnight.setHours(0, 0, 0, 0);
        queries.push(Query.greaterThanEqual('$createdAt', midnight.toISOString()));
      } else if (settings.order_number_reset_on) {
        queries.push(Query.greaterThanEqual('$createdAt', settings.order_number_reset_on));
      }
      /*
        Only this prefix's orders, asked for as such, where the plain index on
        order_no exists; the wide window otherwise, as before. A side that sells
        rarely never had its last number inside the venue's latest eighty, so
        it started again from one and collided with every number it had used.
        See nextOrderNo in core.
      */
      const latest = prefix
        ? await db.listDocuments(DB_ID, 'orders', [...queries, Query.startsWith('order_no', prefix)])
          .catch(() => db.listDocuments(DB_ID, 'orders', queries))
        : await db.listDocuments(DB_ID, 'orders', queries);
      // Placeholders are not numbers; counting one as the last order would
      // send the next guest back to the start.
      const previous = latest.documents.filter(
        (d) => d.$id !== order.$id
          && !(d.order_no || '').startsWith('~')
          && (d.module === 'craft' ? 'craft' : 'kitchen') === side,
      );
      // The highest number in the run, not the newest row: two tills selling
      // in the same second do not agree with the clock about which came last.
      const highest = previous.reduce((top, d) => {
        const no = d.order_no || '';
        if (prefix && !no.startsWith(prefix)) return top;
        const digits = (prefix ? no.slice(prefix.length) : no);
        return /^\d+$/.test(digits) ? Math.max(top, Number(digits)) : top;
      }, 0);
      let next = highest === 0
        ? Math.max(1, settings.order_number_next || 1)
        : highest + 1;

      // Two guests ordering in the same second land on the same number. The
      // unique index on (venue_id, order_no) refuses the second, so take the
      // one after it rather than failing an order that is already paid for in
      // the customer's mind.
      let assigned = null;
      for (let i = 0; i < 25; i++) {
        const candidate = `${prefix}${String(next + i).padStart(padding, '0')}`;
        try {
          await db.updateDocument(DB_ID, 'orders', order.$id, { order_no: candidate });
          assigned = candidate;
          break;
        } catch (e) {
          if (!/already exists|unique/i.test(e.message || '')) throw e;
        }
      }
      if (assigned) {
        order.order_no = assigned;
        log(`Numbered ${order.$id} as ${assigned}`);
      } else {
        error(`Could not find a free order number for ${order.$id}; it keeps its placeholder`);
      }
    }

    /**
     * Wait for ALL of the order's lines, not for the first of them.
     *
     * The order is written and its lines follow, one document each, landing
     * within a moment but not together. This stopped as soon as it saw any
     * line at all — so a three-dish order read a moment too early was repriced
     * from one dish, and the wrong subtotal and total were written back onto
     * the order and stayed there. The ticket then showed a figure that did not
     * add up to what was ordered, for ever, and no amount of reloading fixed
     * it because the stored figure itself was wrong.
     *
     * How many to expect is not something to guess at: the order carries its
     * own subtotal, which is the sum of the line totals worked out from the
     * whole basket before any of them were written. That is used ONLY to know
     * the lines have all arrived. What they cost is still worked out from the
     * menu below, because a client is never trusted on a price — but a client
     * saying "there were three of them" is a different question from a client
     * saying what they cost.
     */
    const claimed = order.subtotal || 0;
    const sumOf = (rows) => rows.reduce((n, i) => n + (i.line_total || 0), 0);
    let items = { documents: [], total: 0 };
    for (let attempt = 0; attempt < 6; attempt++) {
      items = await db.listDocuments(DB_ID, 'order_items', [
        Query.equal('order_id', order.$id),
        Query.limit(100),
      ]);
      // Greater or equal, so a line voided between the write and this read
      // does not keep it waiting for value that has been taken away.
      if (items.total > 0 && (claimed <= 0 || sumOf(items.documents) >= claimed)) break;
      await new Promise((r) => setTimeout(r, 700));
    }
    if (items.total === 0) return res.json({ ok: true, skipped: 'no items yet' });

    /**
     * Still short after all that, so write nothing.
     *
     * Repricing from a partial set produces a total LOWER than the order's
     * own, and writing it replaces a figure that is probably right with one
     * that is certainly wrong. Leaving the order alone keeps the sender's
     * total, which is unverified but complete; the mismatch is logged so it
     * can be looked at rather than silently accepted.
     */
    if (claimed > 0 && sumOf(items.documents) < claimed) {
      error(
        `Not repricing ${order.order_no || order.$id}: found ${items.total} line(s) worth `
        + `${sumOf(items.documents)} against an order claiming ${claimed}. `
        + 'Some of its lines never arrived, so the order keeps the total it was sent with.',
      );
      return res.json({ ok: true, skipped: 'lines incomplete' });
    }

    // Per-venue price overrides beat the base menu price.
    const overrides = await db.listDocuments(DB_ID, 'venue_menu_items', [
      Query.equal('venue_id', order.venue_id),
      Query.limit(500),
    ]);
    const overrideFor = new Map(overrides.documents.map((o) => [o.menu_item_id, o]));

    let subtotal = 0;
    let prepTotal = 0;
    const corrections = [];
    /*
      A bill rung up at a till keeps what the till charged; differences from
      the menu are written down, not written over it. See tillSale.
    */
    const shift = order.shift_id
      ? await db.getDocument(DB_ID, 'shifts', order.shift_id).catch(() => null)
      : null;
    const fromTill = tillSale(order, shift);
    const differences = [];

    /*
      EVERY LIVE LINE CONTRIBUTES SOMETHING. See reprice.js.

      A line that adds nothing here does not vanish from the order — it still
      shows on the bill, the kitchen still cooks it, the customer still eats
      it — it simply stops being charged for, and the total is rewritten as
      though it were never there. This dropped any line whose dish could not be
      read, and a read that fails and a dish that was deleted are the same null.
    */
    for (const item of items.documents) {
      if (isVoid(item)) continue;

      const menuItem = await db.getDocument(DB_ID, 'menu_items', item.menu_item_id).catch(() => null);
      prepTotal += linePrep(item, menuItem);

      // Add-ons are priced from the database too, not from what was sent. Only
      // where the dish itself was readable: with no dish the line keeps what it
      // was sold for, add-ons and all, so pricing them again would double them.
      let addonTotal = 0;
      if (menuItem) {
        const addons = item.addons ? JSON.parse(item.addons) : [];
        const options = [];
        for (const a of addons) {
          options.push(await db.getDocument(DB_ID, 'addon_options', a.option_id).catch(() => null));
        }
        addonTotal = addonsPriced(addons, options);
      }

      // The size it was sold as, which is priced as itself. See linePrice.
      const variant = item.variant_id && menuItem
        ? await db.getDocument(DB_ID, 'product_variants', item.variant_id).catch(() => null)
        : null;

      const priced = linePrice({
        item,
        menuItem,
        overridePrice: overrideFor.get(item.menu_item_id)?.price_override,
        addonTotal,
        variant,
      });

      if (fromTill) {
        // What the till charged, and what the customer paid. A difference is
        // noted for somebody to look at, never written onto the bill.
        if (priced.correction) differences.push(priced.correction);
        subtotal += Number(item.line_total) || 0;
        continue;
      }
      if (priced.correction) corrections.push(priced.correction);
      if (priced.rewrite) {
        await db.updateDocument(DB_ID, 'order_items', item.$id, priced.rewrite);
      }
      subtotal += priced.amount;
    }

    // Discounts are only honoured if a matching redemption exists.
    //
    // Given a moment to arrive when the order claims one: the browser writes
    // the order and its redemption as two calls, and stripping a legitimate
    // discount because the second had not landed yet would overcharge a
    // customer who did nothing wrong.
    //
    // Whether the voucher was still allowed to be used is decided on the
    // redemption's own event, not here, see redeem() below. This only totals
    // up what survived that check.
    let redemptions = { documents: [] };
    for (let attempt = 0; attempt < 5; attempt++) {
      redemptions = await db.listDocuments(DB_ID, 'discount_redemptions', [
        Query.equal('order_id', order.$id),
        Query.limit(10),
      ]);
      if (redemptions.total > 0 || !order.discount_total) break;
      await new Promise((r) => setTimeout(r, 600));
    }

    const allowedDiscount = redemptions.documents
      .filter((r) => r.status === 'applied')
      .reduce((sum, r) => sum + r.amount, 0);

    const discount = Math.min(order.discount_total || 0, allowedDiscount, subtotal);
    if ((order.discount_total || 0) > allowedDiscount) {
      corrections.push(`discount: claimed ${order.discount_total}, allowed ${allowedDiscount}`);
    }

    const fees = (order.pack_fee || 0) + (order.delivery_fee || 0);
    const { service, tax, total } = totalsFor(subtotal, discount, settings, fees);

    /**
     * The wait, worked out where the queue is actually visible.
     *
     * The phone that placed the order quoted its own dishes and nothing else,
     * because a guest cannot read the kitchen's order list and should not be
     * able to. So the first number a customer sees is the cooking time alone,
     * and it is wrong on a busy night in the one direction that matters: a
     * fifteen-minute dish behind four other tickets is not fifteen minutes.
     *
     * Here the whole pass is readable, so the tickets ahead are added, what is
     * LEFT of each, not what it started as. Then the cap: nothing is ever quoted
     * past an hour, because past that the number stops being something a person
     * can decide on and starts being something they stop believing.
     *
     * Pre-orders are left alone. Somebody collecting at seven is not waiting in
     * tonight's queue.
     */
    let eta = order.eta_minutes;
    let openingWait = order.opening_wait_minutes ?? 0;
    if (order.status !== 'SCHEDULED' && !order.is_preorder && prepTotal > 0) {
      /*
        The kitchen may not be open yet.

        Somebody ordering at noon from a kitchen that opens at one is waiting
        for the doors before they are waiting for a cook, and this recomputation
        used to know nothing about that — so it took the eighty minutes the
        customer was quoted at the door and quietly put it back to twenty,
        leaving their screen, the ticket and the promise all disagreeing.
      */
      const venue = await db.getDocument(DB_ID, 'venues', order.venue_id).catch(() => null);
      const windows = parseWindows(venue?.opening_hours);
      const live = await db.listDocuments(DB_ID, 'orders', [
        Query.equal('venue_id', order.venue_id),
        Query.equal('status', ['PENDING', 'ACCEPTED', 'PREPARING']),
        Query.limit(200),
      ]).catch(() => ({ documents: [] }));

      const now = Date.now();
      let ahead = 0;
      for (const o of live.documents) {
        if (o.$id === order.$id) continue;
        // This side only. A shop sale is rung up at a counter and never sees a
        // stove, so counting one would add a wait no cook is working through.
        if ((o.module || 'kitchen') !== (order.module || 'kitchen')) continue;
        // Cooking time, not the wait that order's own customer was quoted, 
        // their quote already contains the queue that was ahead of them, and
        // adding up quotes counts the same stove time again for every ticket
        // that has joined since. What is left to cook is what is left to cook.
        const work = cookTimeOf(o);
        // Nothing comes off a ticket no cook has picked up yet.
        const started = o.accepted_at ? Date.parse(o.accepted_at) : NaN;
        const elapsed = Number.isFinite(started) ? Math.max(0, (now - started) / 60000) : 0;
        ahead += Math.max(0, work - elapsed);
      }
      const quoted = waitIncludingOpening(prepTotal, ahead, windows);
      eta = quoted.total;
      openingWait = quoted.doors;
    }

    // The cooking time on its own, from the menu rather than from the phone.
    // This is what decides whether a ticket on the pass is late, so it is
    // settled here where the prep times cannot be edited by the sender.
    const cookTime = prepTotal > 0 ? Math.max(1, Math.round(prepTotal)) : order.prep_minutes;

    if (
      corrections.length ||
      order.subtotal !== subtotal ||
      order.total !== total ||
      order.tax_total !== tax ||
      order.service_total !== service ||
      order.eta_minutes !== eta ||
      (order.opening_wait_minutes ?? 0) !== openingWait ||
      order.prep_minutes !== cookTime
    ) {
      await db.updateDocument(DB_ID, 'orders', order.$id, {
        subtotal,
        discount_total: discount,
        service_total: service,
        tax_total: tax,
        total,
        ...(typeof eta === 'number' ? { eta_minutes: eta } : {}),
        opening_wait_minutes: openingWait,
        ...(typeof cookTime === 'number' ? { prep_minutes: cookTime } : {}),
      });

      if (corrections.length) {
        await db.createDocument(DB_ID, 'audit_log', 'unique()', {
          venue_id: order.venue_id,
          actor_id: order.placed_by || 'guest',
          actor_role: order.channel === 'qr' ? 'guest' : 'staff',
          action: 'order_price_corrected',
          entity_type: 'order',
          entity_id: order.$id,
          after: JSON.stringify({ order_no: order.order_no, corrections }).slice(0, 3900),
        }).catch(() => undefined);
        log(`Corrected ${order.order_no}: ${corrections.join('; ')}`);
      }
    }

    // Kept as charged, and said. A till whose price disagrees with the menu is
    // a till showing something stale, or a menu changed mid-shift; either way
    // somebody should know, and nobody's bill should move because of it.
    if (differences.length) {
      await db.createDocument(DB_ID, 'audit_log', 'unique()', {
        venue_id: order.venue_id,
        actor_id: order.placed_by || 'staff',
        actor_role: 'staff',
        action: 'order_price_differs',
        entity_type: 'order',
        entity_id: order.$id,
        after: JSON.stringify({ order_no: order.order_no, differences }).slice(0, 3900),
      }).catch(() => undefined);
      log(`Kept ${order.order_no} as the till charged it: ${differences.join('; ')}`);
    }

    return res.json({ ok: true, subtotal, total, corrections: corrections.length, kept: differences.length });
  } catch (e) {
    error(`order-guard failed for ${order.$id}: ${e.message}`);
    return res.json({ ok: false, error: e.message }, 500);
  }
};
