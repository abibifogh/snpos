import { db, DB_ID, Query, listAll, saveDropping } from './client';
import type { BoxReportStatus } from './box-links';
import type { Doc } from './types';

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
}

const hex = (buf: ArrayBuffer): string => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');

/** A long random token, safe in an address. */
export function newBoxToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** SHA-256 of the token, in hex: what the box keeps, and what the server looks for. */
export async function boxTokenHash(token: string): Promise<string> {
  return hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)));
}

/**
 * Give a box a new link. The old one, if any, stops working. Returns the
 * token, to be shown once: only its hash is kept.
 */
export async function makeBoxLink(boxId: string, userId: string): Promise<string> {
  const token = newBoxToken();
  const { dropped } = await saveDropping('imprest_floats', boxId, {
    link_hash: await boxTokenHash(token),
    link_made_at: new Date().toISOString(),
    link_made_by: userId,
  });
  if (dropped.includes('link_hash')) {
    throw new Error('The database has not been set up for box links yet. Run Provision Appwrite, then try again.');
  }
  return token;
}

/** Switch a box's link off. Anybody holding it is told it no longer works. */
export async function clearBoxLink(boxId: string): Promise<void> {
  await saveDropping('imprest_floats', boxId, { link_hash: '', link_made_at: null, link_made_by: '' });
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
