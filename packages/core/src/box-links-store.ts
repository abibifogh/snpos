import { db, DB_ID, ID, Query, listAll, listByIds, saveDropping } from './client';
import { boxCodeProblem, normalBoxCode, readBoxEdit, readFiles } from './box-links';
import type { BoxReportStatus, BoxEditStatus } from './box-links';
import type { Doc } from './types';
import { adjustLevel, loadLocations } from './stock';
import { purchaseLocation } from './locations';
import { settleBoxSpend } from './imprest';
import { logSpendChange, spendSnapshot } from './spend-decide';
import { buyOptions } from './packs';
import { spendFiles } from './money-out';

/**
 * Making a box's link, and deciding what is reported through it. The rules are
 * in box-links.ts; the holder's side is answered by the server, in
 * functions/notify/src/box-links.js.
 */

export interface BoxReportDoc extends Doc {
  venue_id: string;
  float_id: string;
  module?: string;
  status: BoxReportStatus;
  bought_on?: string;
  supplier_id?: string;
  payee?: string;
  category_key?: string;
  lines?: string;
  total: number;
  note?: string;
  receipt_file_id?: string;
  reported_by?: string;
  decided_by?: string;
  decided_at?: string;
  decided_note?: string;
  expense_id?: string;
  files?: string;
  edit_status?: BoxEditStatus | null;
  edit_json?: string;
  edit_decided_by?: string;
  edit_decided_at?: string | null;
  edit_decided_note?: string;
}

const hex = (buf: ArrayBuffer): string => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');

/** SHA-256 of a code, in hex, however it was capitalised: what the server looks for. */
export async function boxTokenHash(code: string): Promise<string> {
  return hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(normalBoxCode(code))));
}

/** The codes the other boxes use, for suggesting one nobody has. */
export async function takenBoxCodes(exceptBoxId?: string): Promise<Set<string>> {
  const boxes = await listAll<{ $id: string; link_code?: string }>('imprest_floats').catch(() => []);
  return new Set(boxes.filter((b) => b.$id !== exceptBoxId && b.link_code).map((b) => normalBoxCode(b.link_code as string)));
}

/**
 * Give a box its link, with this code. The old link, if any, stops working.
 * Refused when the code is not usable or another box has it.
 */
export async function makeBoxLink(boxId: string, userId: string, code: string): Promise<string> {
  const problem = boxCodeProblem(code);
  if (problem) throw new Error(problem);
  const c = normalBoxCode(code);
  const hash = await boxTokenHash(c);
  const clash = (await listAll<{ $id: string }>('imprest_floats', [Query.equal('link_hash', hash)]).catch(() => []))
    .some((b) => b.$id !== boxId);
  if (clash) throw new Error('Another box already uses that link. Choose another.');
  const { dropped } = await saveDropping('imprest_floats', boxId, {
    link_code: c,
    link_hash: hash,
    link_made_at: new Date().toISOString(),
    link_made_by: userId,
  });
  if (dropped.includes('link_hash')) {
    throw new Error('The database has not been set up for box links yet. Run Provision Appwrite, then try again.');
  }
  return c;
}

/** Switch a box's link off. Anybody holding it is told it no longer works. */
export async function clearBoxLink(boxId: string): Promise<void> {
  await saveDropping('imprest_floats', boxId, { link_code: '', link_hash: '', link_made_at: null, link_made_by: '' });
}

/** Reports waiting for a manager, oldest first. Nothing, rather than an error, before Provision. */
export const waitingBoxReports = async (): Promise<BoxReportDoc[]> =>
  (await listAll<BoxReportDoc>('box_reports', [Query.equal('status', 'waiting')]).catch(() => [] as BoxReportDoc[]))
    .sort((a, b) => a.$createdAt.localeCompare(b.$createdAt));

/** One box's reports, newest first. */
export const reportsForBox = async (boxId: string): Promise<BoxReportDoc[]> =>
  (await listAll<BoxReportDoc>('box_reports', [Query.equal('float_id', boxId)]).catch(() => [] as BoxReportDoc[]))
    .sort((a, b) => b.$createdAt.localeCompare(a.$createdAt));

export const loadBoxReport = async (id: string): Promise<BoxReportDoc> =>
  db.getDocument(DB_ID, 'box_reports', id) as unknown as Promise<BoxReportDoc>;

/** Recorded: the spend it became. */
export async function markBoxReportRecorded(id: string, userId: string, expenseId: string): Promise<void> {
  await db.updateDocument(DB_ID, 'box_reports', id, {
    status: 'recorded', decided_by: userId, decided_at: new Date().toISOString(), expense_id: expenseId,
  });
}

/** Refused, with the reason the holder sees on their link. */
export async function refuseBoxReport(id: string, userId: string, reason: string): Promise<void> {
  const why = reason.trim();
  if (why.length < 3) throw new Error('Say why, for whoever sent it.');
  await db.updateDocument(DB_ID, 'box_reports', id, {
    status: 'refused', decided_by: userId, decided_at: new Date().toISOString(), decided_note: why.slice(0, 500),
  });
}

/* ------------------------------------------------ changes to a sent spend */

/** Changes the holders asked for, waiting for an admin, oldest first. */
export const waitingBoxEdits = async (): Promise<BoxReportDoc[]> =>
  (await listAll<BoxReportDoc>('box_reports', [Query.equal('edit_status', 'waiting')]).catch(() => [] as BoxReportDoc[]))
    .sort((a, b) => (readBoxEdit(a.edit_json)?.at ?? a.$updatedAt ?? '').localeCompare(readBoxEdit(b.edit_json)?.at ?? b.$updatedAt ?? ''));

/** Refused: nothing moves, and the holder sees why on their link. */
export async function refuseBoxEdit(id: string, userId: string, reason: string): Promise<void> {
  const why = reason.trim();
  if (why.length < 3) throw new Error('Say why, for whoever sent it.');
  await db.updateDocument(DB_ID, 'box_reports', id, {
    edit_status: 'refused', edit_decided_by: userId, edit_decided_at: new Date().toISOString(), edit_decided_note: why.slice(0, 500),
  });
}

interface ItemRow extends Doc { expense_id: string; ingredient_id?: string; name_snapshot: string; qty: number; unit_cost?: number; line_total?: number; stocked?: boolean }
interface Shelf { $id: string; name: string; unit: string; module?: string; pack_size?: number; pack_name?: string; counted_at_close?: boolean; current_qty?: number }

/**
 * Approve a change: the spend as recorded is corrected to what the holder
 * now says, the one way a spend is corrected anywhere.
 *
 *   - Each item line is set to its new quantity and price (in counting units,
 *     a crate of 24 being 24), and a line no longer there is set to nothing.
 *   - The shelf moves by the difference, in the side's store room, as a
 *     purchase marked as a correction: more bought adds, less takes off.
 *   - The spend's amount, vendor and note follow, with who changed what in its
 *     history, and the box's own record moves by the difference.
 *   - The books follow from the spend, as for any correction.
 *
 * A report not recorded yet (it is waiting on To do) only takes the new
 * figures: recording it later records them.
 */
export async function applyBoxEdit(id: string, userId: string): Promise<{ moved: number }> {
  const report = await loadBoxReport(id);
  if (report.edit_status !== 'waiting') throw new Error('That change has already been decided.');
  const edit = readBoxEdit(report.edit_json);
  if (!edit) throw new Error('That change could not be read.');
  const when = new Date().toISOString();
  let moved = 0;

  if (report.status === 'recorded' && report.expense_id) {
    const expenseId = report.expense_id;
    const expense = await db.getDocument(DB_ID, 'shift_expenses', expenseId) as unknown as Record<string, unknown> & {
      venue_id?: string; shift_id?: string; imprest_float_id?: string; receipt_file_id?: string; module?: string;
    };
    const rows = await listAll<ItemRow>('expense_items', [Query.equal('expense_id', expenseId)]).catch(() => [] as ItemRow[]);
    const ids = [...new Set([...rows.map((r) => r.ingredient_id ?? ''), ...edit.lines.map((l) => l.ingredient_id)].filter(Boolean))];
    const shelves = ids.length ? await listByIds<Shelf>('ingredients', '$id', ids).catch(() => [] as Shelf[]) : [];
    const module = report.module || expense.module || 'kitchen';
    const where = purchaseLocation(await loadLocations(report.venue_id || 'main'), module);
    const note = `Corrected from the petty cash link: ${edit.reason}`.slice(0, 300);

    // What each item comes to now, in counting units.
    const wanted = new Map<string, { qty: number; unitCost: number; total: number; name: string }>();
    for (const l of edit.lines.filter((x) => x.ingredient_id)) {
      const shelf = shelves.find((x) => x.$id === l.ingredient_id);
      const per = shelf ? (buyOptions(shelf).find((o) => o.key === l.buy_key) ?? { per: 1 }).per : 1;
      wanted.set(l.ingredient_id, {
        qty: Number((l.qty * per).toFixed(4)),
        unitCost: Math.round(Math.round(l.total / l.qty) / per),
        total: l.total,
        name: l.name,
      });
    }

    for (const iid of ids) {
      const shelf = shelves.find((x) => x.$id === iid);
      const had = rows.filter((r) => r.ingredient_id === iid);
      const before = had.reduce((s, r) => s + (Number(r.qty) || 0), 0);
      const want = wanted.get(iid);
      const after = want?.qty ?? 0;
      const stocked = shelf ? shelf.counted_at_close !== false : (had[0]?.stocked ?? true);
      // The line itself: the first row carries the new figures, any others go to nothing.
      if (had[0]) {
        await db.updateDocument(DB_ID, 'expense_items', had[0].$id, {
          qty: after, unit_cost: want?.unitCost ?? had[0].unit_cost ?? 0, line_total: want?.total ?? 0,
        });
        for (const extra of had.slice(1)) await db.updateDocument(DB_ID, 'expense_items', extra.$id, { qty: 0, line_total: 0 });
      } else if (want) {
        await db.createDocument(DB_ID, 'expense_items', ID.unique(), {
          expense_id: expenseId, ingredient_id: iid, name_snapshot: want.name, qty: want.qty,
          unit_cost: want.unitCost, line_total: want.total, stocked,
        });
      }
      const delta = Number((after - before).toFixed(4));
      if (delta === 0 || !stocked) continue;
      await db.createDocument(DB_ID, 'stock_movements', ID.unique(), {
        venue_id: report.venue_id || 'main', ingredient_id: iid, type: 'purchase', qty_delta: delta,
        unit_cost: want?.unitCost ?? had[0]?.unit_cost ?? 0, location_id: where?.$id ?? '',
        ref_type: 'expense', ref_id: expenseId, shift_id: expense.shift_id ?? '', created_by: userId, note,
      });
      if (where) await adjustLevel({ ingredientId: iid, locationId: where.$id, delta });
      else {
        await saveDropping('ingredients', iid, { current_qty: Number(((shelf?.current_qty ?? 0) + delta).toFixed(4)) });
      }
      moved += 1;
    }

    // The spend, after its lines, so the books written from it see them.
    const others = edit.lines.filter((l) => !l.ingredient_id).map((l) => `${l.qty} × ${l.name}`);
    const changes = {
      amount: edit.total,
      paid_to_kind: edit.supplierId ? 'supplier' : 'other',
      supplier_id: edit.supplierId || '',
      payee: edit.payee || '',
      note: [
        `Reported by ${edit.by || report.reported_by || 'the holder'} from the petty cash link${edit.boughtOn ? `, bought ${edit.boughtOn}` : ''}`,
        `changed: ${edit.reason}`,
        others.join('; '),
        edit.note || '',
      ].filter(Boolean).join(' · ').slice(0, 500),
      kind: edit.lines.some((l) => l.ingredient_id) ? 'stock' : 'overhead',
      receipt_file_id: expense.receipt_file_id || edit.files[0] || '',
      // The documents sent with the change join the spend's files.
      attachments: JSON.stringify(
        [...spendFiles(expense as { receipt_file_id?: string; attachments?: string }), ...edit.files]
          .filter((f, i, all) => f !== (expense.receipt_file_id || edit.files[0]) && all.indexOf(f) === i),
      ),
      ...(edit.boughtOn ? { spent_on: edit.boughtOn } : {}),
    };
    await saveDropping('shift_expenses', expenseId, changes);
    void logSpendChange({
      venueId: expense.venue_id ?? 'main', expenseId, shiftId: expense.shift_id, actorId: userId, action: 'spend_edited',
      before: spendSnapshot(expense), after: spendSnapshot({ ...expense, ...changes }),
      reason: `From the petty cash link: ${edit.reason}`,
    });
    await settleBoxSpend({
      venueId: expense.venue_id ?? 'main', expenseId, boxId: expense.imprest_float_id || report.float_id,
      amount: edit.total, userId, note: `the holder changed it: ${edit.reason}`,
    });
  }

  await db.updateDocument(DB_ID, 'box_reports', id, {
    supplier_id: edit.supplierId || '',
    payee: edit.payee || '',
    bought_on: edit.boughtOn || report.bought_on || '',
    note: (edit.note || '').slice(0, 1000),
    lines: JSON.stringify(edit.lines),
    total: edit.total,
    files: JSON.stringify([...readFiles(report.files), ...edit.files].slice(0, 40)),
    edit_status: 'approved',
    edit_decided_by: userId,
    edit_decided_at: when,
    edit_decided_note: '',
  });
  return { moved };
}
