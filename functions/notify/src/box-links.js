/**
 * Petty cash boxes reported from a link, the way a float holder reports in
 * Insight. Two paths, answered for anybody holding a box's link:
 *
 *   POST /box/open     the box, what is in it, its side's stock items and the
 *                      suppliers to choose from, and the holder's last reports
 *   POST /box/report   a spend: the vendor, each item with how many and what
 *                      one cost, a note, and a receipt photo if there is one
 *   POST /box/edit     a change to a spend already sent, with supporting
 *                      documents: kept waiting for an admin, nothing moves
 *
 * THE LINK IS THE KEY. Each box can carry one, ending in a short code (barp42)
 * whose SHA-256 is kept on the box (link_hash). Every request names the code
 * in its body; the box is found by its hash, and a box that is switched off,
 * or whose link was replaced, answers that the link no longer works. Nothing
 * is read or written before that.
 *
 * RECORDED AT ONCE, no manager's approval. A report is kept in box_reports and
 * recorded straight away the way the till's spend form records a spend: the
 * spend, approved and paid out of the box; the box's movement; each stocked
 * item onto the side's store room at the average cost; and the books, which
 * the spend's own event writes. If recording cannot begin, the report waits
 * on To do for a manager instead. The rules for a report are the same as the
 * page's, in packages/core/src/box-links.ts; a parity test holds the two
 * together.
 *
 * See docs/25-petty-cash-links.md.
 */
import { createHash } from 'node:crypto';
import { storeReceipt, defaultMakeFile, droppingWriter } from './insight-floats.js';

const PATHS = new Set(['/box/open', '/box/report', '/box/edit']);
const MAX_FILES = 5;
const MODULES = ['kitchen', 'bar', 'craft'];
const MAX_LINES = 40;
const VENUE = 'main';
const NO_LINK = 'This link no longer works. Ask whoever looks after petty cash for a new one.';

const fail = (message, status) => Object.assign(new Error(message), { status });
const clip = (v, n) => String(v ?? '').trim().slice(0, n);

/** SHA-256 of a link's code, however it was capitalised. Mirrors boxTokenHash in core. */
export const hashToken = (token) => createHash('sha256').update(String(token ?? '').trim().toLowerCase()).digest('hex');

/** What a line comes to. Mirrors lineTotal in core/box-links.ts. */
export const lineTotal = (qty, unitPrice) =>
  (Number.isFinite(qty) && Number.isFinite(unitPrice) ? Math.round(qty * unitPrice) : 0);

/**
 * Why a report cannot be kept, or null. Mirrors reportProblem in
 * core/box-links.ts: the vendor is required, the receipt is not.
 */
export function reportProblem(r, today) {
  const lines = r.lines || [];
  if (String(r.reportedBy ?? '').trim().length < 2) return 'Say who you are.';
  if (!r.supplierId && String(r.payee ?? '').trim().length < 2) return 'Choose the vendor.';
  if (r.boughtOn && (!/^\d{4}-\d{2}-\d{2}$/.test(r.boughtOn) || r.boughtOn > today)) return 'The day it was bought cannot be in the future.';
  if (lines.length === 0) return 'Add what you bought.';
  if (lines.length > MAX_LINES) return `At most ${MAX_LINES} items on one report.`;
  for (const l of lines) {
    if (!l.ingredient_id && String(l.name || '').trim().length < 2) return 'Say what each item is.';
    if (!(l.qty > 0) || l.qty > 100000) return `Check how many ${l.name || 'of an item'}.`;
    if (!Number.isInteger(l.unit_price) || l.unit_price <= 0) return `Say what one ${l.name || 'item'} cost.`;
  }
  const stocked = lines.filter((l) => l.ingredient_id).length;
  if (stocked > 0 && stocked < lines.length) return 'Send things that are not on the stock list on a report of their own.';
  if (new Set(lines.filter((l) => l.ingredient_id).map((l) => l.ingredient_id)).size < stocked) return 'Each item once: put the quantities together.';
  if (lines.reduce((s, l) => s + (Number(l.total) || 0), 0) <= 0) return 'The total must be more than nothing.';
  return null;
}

async function listAll(ctx, table, queries = []) {
  const { db, DB_ID, Query } = ctx;
  const out = [];
  let cursor = null;
  for (let page = 0; page < 50; page += 1) {
    const q = [...queries, Query.limit(100), ...(cursor ? [Query.cursorAfter(cursor)] : [])];
    const { documents } = await db.listDocuments(DB_ID, table, q);
    out.push(...documents);
    if (documents.length < 100) break;
    cursor = documents[documents.length - 1].$id;
  }
  return out;
}

/** The box a link's code opens, or a 404. A code that cannot be one is never looked up. */
export async function boxForToken(ctx, token) {
  const t = String(token || '').trim().toLowerCase();
  if (t.length < 4 || t.length > 200 || !/^[a-z0-9_-]+$/.test(t)) throw fail(NO_LINK, 404);
  const rows = await listAll(ctx, 'imprest_floats', [ctx.Query.equal('link_hash', hashToken(t))]).catch(() => []);
  const box = rows.find((b) => b.link_hash === hashToken(t) && b.active !== false);
  if (!box) throw fail(NO_LINK, 404);
  return box;
}

/** The sides a box serves: its own, or every side when it serves them all. */
const sidesOf = (box, settings = {}) => (box.module
  ? [box.module]
  : MODULES.filter((m) => (m === 'kitchen' ? settings.kitchen_enabled !== false : m === 'bar' ? settings.bar_enabled !== false : settings.craft_enabled === true)));

/** Everything the page needs to draw the form. */
export async function openBox(ctx, token) {
  const box = await boxForToken(ctx, token);
  const { Query } = ctx;
  const settings = await ctx.db.getDocument(ctx.DB_ID, 'settings', VENUE).catch(() => ({}));
  const sides = sidesOf(box, settings);
  const [moves, items, suppliers, reports] = await Promise.all([
    listAll(ctx, 'imprest_movements', [Query.equal('float_id', box.$id)]).catch(() => []),
    listAll(ctx, 'ingredients', [Query.equal('module', sides)]).catch(() => []),
    listAll(ctx, 'suppliers').catch(() => []),
    listAll(ctx, 'box_reports', [Query.equal('float_id', box.$id)]).catch(() => []),
  ]);
  const balance = moves.reduce((s, m) => s + (Number(m.amount) || 0), 0);
  const waiting = reports.filter((r) => r.status === 'waiting').reduce((s, r) => s + (Number(r.total) || 0), 0);
  const supplierName = (id) => suppliers.find((x) => x.$id === id)?.name;
  return {
    box: { name: box.name, module: box.module || '', fixed: box.fixed_amount || 0 },
    sides,
    balance,
    waiting,
    money: {
      symbol: settings.currency_symbol || '', code: settings.currency_code || '',
      decimals: Number.isInteger(settings.currency_decimals) ? settings.currency_decimals : 2,
      before: settings.symbol_position !== 'after',
    },
    business: settings.restaurant_name || '',
    colour: settings.primary_color || '',
    items: items
      .filter((i) => i.active !== false && i.name)
      .map((i) => ({
        $id: i.$id, name: i.name, unit: i.unit || '', module: i.module || 'kitchen',
        pack_size: Number(i.pack_size) || 0, pack_name: i.pack_name || '',
      }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    suppliers: suppliers
      .filter((x) => x.active !== false && x.name)
      .map((x) => ({ $id: x.$id, name: x.name }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    recent: reports
      .sort((a, b) => String(b.$createdAt).localeCompare(String(a.$createdAt)))
      .slice(0, 15)
      .map((r) => ({
        id: r.$id, at: r.$createdAt, total: r.total || 0, status: r.status,
        vendor: supplierName(r.supplier_id) || r.payee || '', note: r.decided_note || '',
        // What a change starts from, and where the last change got to.
        module: r.module || '', supplierId: r.supplier_id || '', payee: r.payee || '', boughtOn: r.bought_on || '',
        spendNote: r.note || '', lines: readLines(r.lines), files: readList(r.files).length,
        editStatus: r.edit_status || '', editNote: r.edit_decided_note || '',
      })),
  };
}

const readLines = (json) => { try { const v = JSON.parse(json || '[]'); return Array.isArray(v) ? v : []; } catch { return []; } };
const readList = (json) => { try { const v = JSON.parse(json || '[]'); return Array.isArray(v) ? v.map(String) : []; } catch { return []; } };

/**
 * A spend as sent, checked against the side's own items and the supplier
 * list, its totals worked out here whatever the page said. Shared by a new
 * report and a change to one.
 */
async function checkedSpend(ctx, body, module, now) {
  const { Query } = ctx;
  if (body?.lines !== undefined && !Array.isArray(body.lines)) throw fail('The items must be a list.', 400);
  const [items, suppliers] = await Promise.all([
    listAll(ctx, 'ingredients', [Query.equal('module', module)]).catch(() => []),
    listAll(ctx, 'suppliers').catch(() => []),
  ]);
  const supplier = body?.supplierId ? suppliers.find((x) => x.$id === body.supplierId && x.active !== false) : null;
  if (body?.supplierId && !supplier) throw fail('That vendor is not on the list any more. Choose again.', 400);
  const lines = (body?.lines || []).slice(0, MAX_LINES + 1).map((l) => {
    const item = l?.ingredient_id ? items.find((i) => i.$id === l.ingredient_id && i.active !== false) : null;
    if (l?.ingredient_id && !item) throw fail('One of the items is not on this side\'s stock list any more. Choose again.', 400);
    const qty = Number(l?.qty);
    const unitPrice = Number(l?.unit_price);
    return {
      ingredient_id: item ? item.$id : '',
      name: item ? item.name : clip(l?.name, 120),
      unit: item?.unit || '',
      buy_key: l?.buy_key === 'pack' && Number(item?.pack_size) > 1 ? 'pack' : 'unit',
      qty: Number.isFinite(qty) ? Number(qty.toFixed(4)) : 0,
      unit_price: unitPrice,
      // Worked out here, whatever the page said: the page's sum is a courtesy.
      total: lineTotal(qty, unitPrice),
    };
  });
  const today = now.toISOString().slice(0, 10);
  const boughtOn = clip(body?.boughtOn, 10) || today;
  const total = lines.reduce((s, l) => s + l.total, 0);
  return { items, supplier, lines, boughtOn, total, today };
}

/**
 * Why a change cannot be kept, or null. Mirrors editProblem in core: the
 * rules of a report, a reason, and something changed or a document added.
 */
export function editProblem(e, before, today) {
  const first = reportProblem(e, today);
  if (first) return first;
  if (String(e.reason ?? '').trim().length < 3) return 'Say what changed, and why.';
  const key = (lines) => lines.map((l) => [l.ingredient_id || l.name, l.buy_key, l.qty, l.unit_price]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  const same = (e.supplierId || '') === (before.supplierId || '')
    && (e.supplierId ? true : String(e.payee ?? '').trim() === String(before.payee ?? '').trim())
    && (e.boughtOn || '') === (before.boughtOn || '')
    && JSON.stringify(key(e.lines || [])) === JSON.stringify(key(before.lines || []));
  if (same && !(e.files ?? 0)) return 'Nothing has changed. Change something, or add a document.';
  return null;
}

/**
 * A change to a spend already sent, from the same link: kept waiting for an
 * admin, with any supporting documents. Nothing about the spend moves here.
 * One change at a time; a refused spend cannot be changed.
 */
export async function keepEdit(ctx, body, { now = new Date(), storage, makeFile = defaultMakeFile, log } = {}) {
  const box = await boxForToken(ctx, body?.token);
  const report = await ctx.db.getDocument(ctx.DB_ID, 'box_reports', String(body?.reportId || '')).catch(() => null);
  if (!report || report.float_id !== box.$id) throw fail('That spend is not one of this box\'s.', 404);
  if (report.status === 'refused') throw fail('That spend was refused, so it cannot be changed. Send it again if it is right.', 409);
  if (report.edit_status === 'waiting') throw fail('A change to that spend is already waiting for approval.', 409);
  const module = report.module || box.module;
  if (!module) throw fail('Which side was it bought for?', 400);
  if (body?.files !== undefined && !Array.isArray(body.files)) throw fail('The documents must be a list.', 400);
  const docs = (body?.files || []).slice(0, MAX_FILES + 1);
  if (docs.length > MAX_FILES) throw fail(`At most ${MAX_FILES} documents on one change.`, 400);

  const { supplier, lines, boughtOn, total, today } = await checkedSpend(ctx, body, module, now);
  const problem = editProblem({
    reportedBy: body?.reportedBy, supplierId: supplier?.$id, payee: supplier ? '' : body?.payee, boughtOn, lines,
    reason: body?.reason, files: docs.length,
  }, { supplierId: report.supplier_id, payee: report.payee, boughtOn: report.bought_on, lines: readLines(report.lines) }, today);
  if (problem) throw fail(problem, 400);

  const settings = await ctx.db.getDocument(ctx.DB_ID, 'settings', VENUE).catch(() => ({}));
  const files = [];
  for (const [i, doc] of docs.entries()) {
    const id = await storeReceipt({ storage, makeFile, settings, receipt: doc, key: `box-${box.$id}-edit-${now.getTime()}-${i}`, log });
    if (id) files.push(id);
  }
  const edit = {
    supplierId: supplier?.$id || '',
    payee: supplier ? supplier.name : clip(body?.payee, 120),
    boughtOn,
    note: clip(body?.note, 1000),
    reason: clip(body?.reason, 1000),
    lines,
    total,
    files,
    by: clip(body?.reportedBy, 120),
    at: now.toISOString(),
  };
  const kept = await ctx.db.updateDocument(ctx.DB_ID, 'box_reports', report.$id, {
    edit_status: 'waiting', edit_json: JSON.stringify(edit), edit_decided_by: '', edit_decided_at: null, edit_decided_note: '',
  });
  return { report: kept, edit, lost: docs.length - files.length };
}

/** Keep a report, checked against the box's own items and the supplier list. */
export async function keepReport(ctx, body, { now = new Date(), storage, makeFile = defaultMakeFile, log } = {}) {
  const box = await boxForToken(ctx, body?.token);
  const { Query } = ctx;
  const settings = await ctx.db.getDocument(ctx.DB_ID, 'settings', VENUE).catch(() => ({}));
  const sides = sidesOf(box, settings);
  const module = box.module || (sides.includes(body?.module) ? body.module : '');
  if (!module) throw fail('Which side was it bought for?', 400);
  if (body?.lines !== undefined && !Array.isArray(body.lines)) throw fail('The items must be a list.', 400);

  const { items, supplier, lines, boughtOn, total, today } = await checkedSpend(ctx, body, module, now);
  const problem = reportProblem({
    reportedBy: body?.reportedBy, supplierId: supplier?.$id, payee: supplier ? '' : body?.payee, boughtOn, lines,
  }, today);
  if (problem) throw fail(problem, 400);

  // Pressed twice: the same box, vendor and total in the last two minutes is the same report.
  const recent = await listAll(ctx, 'box_reports', [Query.equal('float_id', box.$id)]).catch(() => []);
  const twice = recent.find((r) => r.total === total
    && (supplier ? r.supplier_id === supplier.$id : !r.supplier_id && r.payee === clip(body?.payee, 120))
    && now.getTime() - new Date(r.$createdAt).getTime() < 120_000);
  if (twice) return { report: twice, again: true, recorded: twice.status === 'recorded' };

  // The receipt and anything else sent with it: the first is the receipt, the rest are kept beside it.
  if (body?.receipts !== undefined && !Array.isArray(body.receipts)) throw fail('The receipts must be a list.', 400);
  const sentFiles = [...(body?.receipts || []), ...(body?.receipt ? [body.receipt] : [])].slice(0, MAX_FILES + 1);
  if (sentFiles.length > MAX_FILES) throw fail(`At most ${MAX_FILES} files on one spend.`, 400);
  const kept = [];
  for (const [i, receipt] of sentFiles.entries()) {
    const id = await storeReceipt({ storage, makeFile, settings, receipt, key: `box-${box.$id}-${now.getTime()}-${i}`, log });
    if (id) kept.push(id);
  }
  const receiptFileId = kept[0] || '';

  const report = await ctx.db.createDocument(ctx.DB_ID, 'box_reports', ctx.newId(), {
    venue_id: VENUE,
    float_id: box.$id,
    module,
    status: 'waiting',
    bought_on: boughtOn,
    supplier_id: supplier?.$id || '',
    payee: supplier ? supplier.name : clip(body?.payee, 120),
    category_key: '',
    lines: JSON.stringify(lines),
    total,
    note: clip(body?.note, 1000),
    receipt_file_id: receiptFileId || '',
    files: JSON.stringify(kept.slice(1)),
    reported_by: clip(body?.reportedBy, 120),
  });

  /*
    RECORDED AT ONCE, from the box: no manager's approval. The report is kept
    first, so that if recording cannot even begin it still waits on To do for
    a manager, and nothing the holder sent is lost. Once the spend itself is
    written the report is recorded, whatever happens to the stock after it:
    marking it waiting then would invite recording it twice.
  */
  let expenseId = '';
  let stockFailures = 0;
  try {
    ({ expenseId, stockFailures } = await recordReport(ctx, {
      box, report, lines, items, supplier, settings, module, now, log,
    }));
  } catch (e) {
    log?.(`Petty cash report ${report.$id} kept for a manager: it could not be recorded (${e.message}).`);
    return { report, again: false, recorded: false };
  }
  const decided = {
    status: 'recorded', decided_by: ACTOR, decided_at: now.toISOString(), expense_id: expenseId,
    decided_note: stockFailures ? `${stockFailures} item${stockFailures === 1 ? '' : 's'} could not be put on the shelf: check them on Stock.` : '',
  };
  await ctx.db.updateDocument(ctx.DB_ID, 'box_reports', report.$id, decided).catch(() => undefined);
  return { report: { ...report, ...decided }, again: false, recorded: true };
}

/** Who the server writes a box link's spend as. */
const ACTOR = 'box_link';

/** How a line bought in its pack counts on the shelf. Mirrors buyOptions in core/packs.ts. */
const perFor = (item, buyKey) => (buyKey === 'pack' && Number(item?.pack_size) > 1 ? Number(item.pack_size) : 1);

/** Where a delivery lands for a side: its store room, else its first place. Mirrors purchaseLocation in core. */
export function purchasePlace(places, side) {
  const mine = places.filter((l) => l.active !== false && (l.module || 'kitchen') === side && l.kind !== 'suspense');
  return mine.find((l) => l.kind === 'store') || mine[0] || null;
}

/** The shelf's cost after a delivery: the average of what was paid. Mirrors weightedUnitCost in core. */
export function weightedCost({ onHand, currentCost, boughtQty, boughtCost }) {
  const bought = Math.max(0, boughtQty);
  const price = Math.max(0, Math.round(boughtCost));
  if (bought === 0 || price === 0) return Math.max(0, Math.round(currentCost));
  const held = Math.max(0, onHand);
  const current = Math.max(0, Math.round(currentCost));
  if (held === 0 || current === 0) return price;
  return Math.round((held * current + bought * price) / (held + bought));
}

/**
 * Write the spend the way the till's spend form does (packages/ui/src/till.tsx):
 * its items first, under the spend's id, so the books written from the spend
 * see them; then the spend, approved, out of the box; the box's movement; and
 * each stocked item onto the side's store room at the average cost.
 */
export async function recordReport(ctx, { box, report, lines, items, supplier, settings, module, now, log }) {
  const { db, DB_ID, Query } = ctx;
  const methods = await listAll(ctx, 'payment_methods').catch(() => []);
  const usable = methods.filter((m) => m.enabled !== false);
  const method = usable.find((m) => m.kind === 'cash') || usable[0];
  if (!method) throw new Error('no payment method to file it under');

  const stocked = lines.filter((l) => l.ingredient_id);
  const firstItem = items.find((i) => i.$id === stocked[0]?.ingredient_id);
  const categoryKey = firstItem?.expense_category_key || (stocked.length ? 'supplies' : 'other');
  const legacy = ['supplies', 'transport', 'utilities', 'repairs', 'staff_advance', 'petty_cash', 'other'];
  const payee = supplier ? supplier.name : report.payee;
  const others = lines.filter((l) => !l.ingredient_id).map((l) => `${l.qty} × ${l.name}`);
  const note = [
    `Reported by ${report.reported_by || 'the holder'} from the ${box.name} link${report.bought_on ? `, bought ${report.bought_on}` : ''}`,
    others.join('; '),
    report.note || '',
  ].filter(Boolean).join(' · ').slice(0, 500);
  const write = droppingWriter(db, DB_ID);
  const expenseId = ctx.newId();

  const shelved = [];
  for (const l of stocked) {
    const item = items.find((i) => i.$id === l.ingredient_id);
    const per = perFor(item, l.buy_key);
    const qty = Number((l.qty * per).toFixed(4));
    const unitCost = Math.round(Math.round(l.total / l.qty) / per);
    const stockedLine = item?.counted_at_close !== false;
    await db.createDocument(DB_ID, 'expense_items', ctx.newId(), {
      expense_id: expenseId, ingredient_id: l.ingredient_id, name_snapshot: l.name,
      qty, unit_cost: unitCost, line_total: l.total, stocked: stockedLine,
    }).catch((e) => log?.(`Box link: an item line was not kept (${e.message}).`));
    if (stockedLine) shelved.push({ item, qty, unitCost });
  }

  await write('shift_expenses', null, {
    venue_id: VENUE,
    shift_id: '',
    module,
    category: legacy.includes(categoryKey) ? categoryKey : 'other',
    category_key: categoryKey,
    paid_to_kind: supplier ? 'supplier' : 'other',
    supplier_id: supplier?.$id || '',
    paid_to_staff_id: '',
    payee,
    amount: report.total,
    paid_from_method_id: method.$id,
    note,
    from_takings: false,
    pay_later: false,
    due_on: '',
    kind: stocked.length && shelved.length ? 'stock' : 'overhead',
    source: 'box',
    imprest_float_id: box.$id,
    // The day the holder said it was bought: what the spends list shows.
    spent_on: report.bought_on || now.toISOString().slice(0, 10),
    receipt_file_id: report.receipt_file_id || '',
    // Anything else sent with it, beside the receipt. See spendFiles in core.
    attachments: JSON.stringify(readList(report.files)),
    created_by: ACTOR,
    approval_status: 'approved',
    approved_by: ACTOR,
  }, expenseId);

  await db.createDocument(DB_ID, 'imprest_movements', ctx.newId(), {
    venue_id: VENUE, float_id: box.$id, amount: -Math.abs(report.total), kind: 'spend',
    ref_type: 'expense', ref_id: expenseId, entry_id: '', note, created_by: ACTOR, occurred_at: now.toISOString(),
  }).catch((e) => log?.(`Box link: the box movement for ${expenseId} was not kept (${e.message}).`));

  let stockFailures = 0;
  const places = shelved.length ? await listAll(ctx, 'stock_locations', [Query.equal('venue_id', VENUE)]).catch(() => []) : [];
  const where = purchasePlace(places, module);
  for (const { item, qty, unitCost } of shelved) {
    try {
      await db.createDocument(DB_ID, 'stock_movements', ctx.newId(), {
        venue_id: VENUE, ingredient_id: item.$id, type: 'purchase', qty_delta: qty, unit_cost: unitCost,
        location_id: where?.$id || '', ref_type: 'expense', ref_id: expenseId, shift_id: '', created_by: ACTOR,
        note: `Bought from ${payee}`,
      });
      const costing = unitCost > 0
        ? { base_unit_cost: weightedCost({ onHand: item.current_qty || 0, currentCost: item.base_unit_cost || 0, boughtQty: qty, boughtCost: unitCost }), last_unit_cost: unitCost }
        : {};
      if (where) {
        // The level moves and the total follows from the places. Mirrors adjustLevel in core.
        const levels = await listAll(ctx, 'stock_levels', [Query.equal('ingredient_id', item.$id)]);
        const here = levels.find((r) => r.location_id === where.$id);
        const next = Number(((here?.qty || 0) + qty).toFixed(4));
        if (here) await db.updateDocument(DB_ID, 'stock_levels', here.$id, { qty: next });
        else await db.createDocument(DB_ID, 'stock_levels', ctx.newId(), { ingredient_id: item.$id, location_id: where.$id, qty: next });
        const total = levels.filter((r) => r.location_id !== where.$id).reduce((s, r) => s + (Number(r.qty) || 0), 0) + next;
        await write('ingredients', item.$id, { current_qty: Number(total.toFixed(4)), ...costing });
      } else {
        await write('ingredients', item.$id, { current_qty: Number(((item.current_qty || 0) + qty).toFixed(4)), ...costing });
      }
    } catch (e) {
      stockFailures += 1;
      log?.(`Box link: ${item.name} could not be put on the shelf (${e.message}).`);
    }
  }
  return { expenseId, stockFailures };
}

/**
 * The two paths, for main.js. Returns null when the request is not for them,
 * and has already answered when it is.
 */
export async function handleBoxLinks({ req, res, db, DB_ID, Query, storage, newId, makeFile, log, error }) {
  const path = String(req.path || '/').replace(/\/+$/, '') || '/';
  if (!PATHS.has(path)) return null;
  const send = (body, status = 200) => res.json(body, status);
  if (String(req.method || '').toUpperCase() !== 'POST') return send({ ok: false, error: 'POST only.' }, 405);
  let body;
  try {
    body = req.bodyJson && typeof req.bodyJson === 'object' ? req.bodyJson : JSON.parse(req.bodyText || req.body || '{}');
  } catch {
    return send({ ok: false, error: 'That was not JSON.' }, 400);
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return send({ ok: false, error: 'That was not a JSON object.' }, 400);
  const ctx = { db, DB_ID, Query, newId };
  try {
    if (path === '/box/open') return send({ ok: true, ...(await openBox(ctx, body.token)) });
    if (path === '/box/edit') {
      const { report, edit, lost } = await keepEdit(ctx, body, { storage, makeFile, log });
      log?.(`A change to petty cash spend ${report.$id} from a box link, waiting for approval.`);
      return send({ ok: true, id: report.$id, total: edit.total, files: edit.files.length, ...(lost ? { warning: `${lost} document${lost === 1 ? '' : 's'} could not be kept.` } : {}) });
    }
    const { report, again, recorded } = await keepReport(ctx, body, { storage, makeFile, log });
    if (!again) log?.(`Petty cash spend ${report.$id} from a box link${recorded ? ', recorded' : ', kept for a manager'}.`);
    return send({ ok: true, id: report.$id, total: report.total, recorded: !!recorded, ...(again ? { already: true } : {}) });
  } catch (e) {
    if (!e.status) error?.(`Box link: ${e.message}`);
    return send({ ok: false, error: e.status ? e.message : 'That did not go through. Try again in a moment.' }, e.status || 500);
  }
}
