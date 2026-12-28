/**
 * Petty cash boxes reported from a link, the way a float holder reports in
 * Insight. Two paths, answered for anybody holding a box's link:
 *
 *   POST /box/open     the box, what is in it, its side's stock items and the
 *                      suppliers to choose from, and the holder's last reports
 *   POST /box/report   a spend: the vendor, each item with how many and what
 *                      one cost, a note, and a receipt photo if there is one
 *
 * THE LINK IS THE KEY. Each box can carry one, ending in a short code (barp42)
 * whose SHA-256 is kept on the box (link_hash). Every request names the code
 * in its body; the box is found by its hash, and a box that is switched off,
 * or whose link was replaced, answers that the link no longer works. Nothing
 * is read or written before that. A short code can be guessed, which is why a
 * report only ever waits for a manager.
 *
 * NOTHING MOVES HERE. A report is written to box_reports, waiting. A manager
 * checks it on To do and records it through the ordinary spend form, which
 * puts the items on the shelf, takes the money out of the box and writes the
 * books, the one way every spend does. Or refuses it, with a reason the
 * holder sees here. The rules for a report are the same as the page's, in
 * packages/core/src/box-links.ts; a parity test holds the two together.
 *
 * See docs/25-petty-cash-links.md.
 */
import { createHash } from 'node:crypto';
import { storeReceipt, defaultMakeFile } from './insight-floats.js';

const PATHS = new Set(['/box/open', '/box/report']);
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
      })),
  };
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
  const problem = reportProblem({
    reportedBy: body?.reportedBy, supplierId: supplier?.$id, payee: supplier ? '' : body?.payee, boughtOn, lines,
  }, today);
  if (problem) throw fail(problem, 400);
  const total = lines.reduce((s, l) => s + l.total, 0);

  // Pressed twice: the same box, vendor and total in the last two minutes is the same report.
  const recent = await listAll(ctx, 'box_reports', [Query.equal('float_id', box.$id), Query.equal('status', 'waiting')]).catch(() => []);
  const twice = recent.find((r) => r.total === total
    && (supplier ? r.supplier_id === supplier.$id : !r.supplier_id && r.payee === clip(body?.payee, 120))
    && now.getTime() - new Date(r.$createdAt).getTime() < 120_000);
  if (twice) return { report: twice, again: true };

  const receiptFileId = await storeReceipt({
    storage, makeFile, settings, receipt: body?.receipt, key: `box-${box.$id}-${now.getTime()}`, log,
  });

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
    reported_by: clip(body?.reportedBy, 120),
  });
  return { report, again: false };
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
    const { report, again } = await keepReport(ctx, body, { storage, makeFile, log });
    if (!again) log?.(`Petty cash report ${report.$id} from a box link.`);
    return send({ ok: true, id: report.$id, total: report.total, ...(again ? { already: true } : {}) });
  } catch (e) {
    if (!e.status) error?.(`Box link: ${e.message}`);
    return send({ ok: false, error: e.status ? e.message : 'That did not go through. Try again in a moment.' }, e.status || 500);
  }
}
