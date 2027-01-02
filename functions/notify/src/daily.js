import { Query } from 'node-appwrite';
import { receiptPdf } from './receipt-pdf.js';
import { brandColour } from './brand.js';

/**
 * What the mail server actually said, written onto the report row.
 *
 * sendMail resolves when the message is accepted for AT LEAST ONE recipient,
 * so "it did not throw" and "everybody got it" are different facts and only
 * the first one was ever recorded. And a provider that accepts a message and
 * then drops it — an unverified sender, a bounce, a spam filter — leaves a row
 * here reading "sent" with nothing to look the message up by.
 *
 * So the accepted list, the refused list and the server's own reply are all
 * kept. `250 Ok, queued as ...` is the reference the provider's records are
 * searched by, and it is the only way past "it says sent and it never came".
 */
export function deliveryFrom(info, asked) {
  const took = info?.accepted ?? asked;
  const refused = info?.rejected ?? [];
  return {
    delivery_status: refused.length === 0 ? 'sent' : (took.length > 0 ? 'partial' : 'failed'),
    sent_at: new Date().toISOString(),
    delivered_to: took.join(', ').slice(0, 2000),
    provider_ref: (info?.messageId ?? '').slice(0, 200),
    provider_reply: String(info?.response ?? '').slice(0, 300),
    ...(refused.length ? { last_error: `The mail server refused ${refused.join(', ')}`.slice(0, 500) } : {}),
  };
}


/**
 * The two things that happen once a day rather than once a shift.
 *
 * Both hang off the same hourly timer the availability sweep uses, because
 * this plan allows four functions and they are all spoken for. Each checks
 * whether it is its hour in the restaurant's own timezone, not the server's,
 * which is UTC and would fire the "end of day" report in the middle of dinner.
 */

/** The hour right now where the restaurant actually is. */
export function localHour(timezone, at = new Date()) {
  try {
    return Number(
      new Intl.DateTimeFormat('en-GB', { timeZone: timezone, hour: 'numeric', hour12: false }).format(at),
    );
  } catch {
    return at.getUTCHours();
  }
}

/** The day that is ending, as a local calendar date. */
export function localDay(timezone, at = new Date()) {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: timezone }).format(at);
  } catch {
    return at.toISOString().slice(0, 10);
  }
}

const esc = (s) =>
  String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * Everyone signed up for a given report.
 *
 * An empty list is not an error and not a silence to be worked around, it is
 * an admin saying they do not want this one. It is only worth logging when
 * something was actually generated and had nowhere to go.
 */
export async function recipientsFor(db, DB_ID, event) {
  const subs = await db
    .listDocuments(DB_ID, 'report_subscriptions', [Query.equal('active', true), Query.limit(50)])
    .catch(() => ({ documents: [] }));
  return subs.documents
    .filter((s) => s.channel === 'email' && (s.events || []).includes(event))
    .map((s) => s.destination)
    .filter(Boolean);
}

/**
 * Write down that something was not sent, and why.
 *
 * The failures this file can have are all invisible ones. "Nobody is
 * subscribed" returns quietly, once an hour, into a log nobody reads, and the
 * owner's experience is simply that backups never arrive, with nothing
 * anywhere to say so. Three separate email paths in this system have now
 * failed exactly that way.
 *
 * So a skip that a person would want to know about leaves a row instead. It
 * shows on the settings page next to the recipients, where somebody looking
 * for "why am I not getting these" will actually find it.
 *
 * Once a day, not once an hour: the timer fires hourly and a repeated notice
 * is a notice that gets ignored.
 */
async function recordNotSent({ db, DB_ID, kind, day, venueId, reason, log }) {
  const already = await db
    .listDocuments(DB_ID, 'summary_reports', [
      Query.equal('kind', kind),
      Query.orderDesc('$createdAt'),
      Query.limit(1),
    ])
    .catch(() => ({ documents: [] }));
  if (already.documents[0] && JSON.parse(already.documents[0].payload || '{}').day === day) return;

  const now = new Date().toISOString();
  await db
    .createDocument(DB_ID, 'summary_reports', 'unique()', {
      venue_id: venueId || '',
      kind,
      period_start: now,
      period_end: now,
      payload: JSON.stringify({ day, not_sent: true }),
      delivery_status: 'failed',
      last_error: reason,
      delivered_to: '',
    })
    .catch(() => undefined);
  log(`${kind} not sent: ${reason}`);
}

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** How far back one summary will reach for what an earlier one did not send. */
export const DIGEST_CATCH_UP_DAYS = 7;

/**
 * The stretch of time one daily summary covers.
 *
 * It used to be "today, midnight to midnight", worked out at the report hour.
 * Sent at 23:00, that is a day that stops at 23:00: the last hour of every
 * night was in no summary at all, and on the busiest night of the year that
 * hour is most of the takings. Set to go out at 03:00, after a bar closes, it
 * reported three hours and called them the day.
 *
 * So each summary starts where the one before it ended, and ends at the top
 * of the hour it is sent in. The start is left out and the end is counted, so
 * a sale on the boundary is in exactly one of them. The end is the top of the
 * hour rather than this instant: every row written before it is already
 * there to be read, and the next summary can begin from a round figure.
 *
 * `since` is where the last summary that reached somebody ended; see
 * coveredUntil. With nothing to go on, or nothing in the last week, the
 * summary covers the 24 hours to now: somebody who has just asked for these
 * wants yesterday, not the year.
 */
export function digestWindow(since, now = new Date()) {
  const end = new Date(Math.floor(now.getTime() / HOUR_MS) * HOUR_MS);
  const ended = Date.parse(since || '');
  const known = Number.isFinite(ended) && ended < end.getTime() && end.getTime() - ended <= DIGEST_CATCH_UP_DAYS * DAY_MS;
  return { from: new Date(known ? ended : end.getTime() - DAY_MS).toISOString(), to: end.toISOString() };
}

/**
 * Where the summaries somebody was actually sent stop, from the rows newest
 * first.
 *
 * A note that nothing went (nobody subscribed, no mail server) covers
 * nothing and is passed over. A summary that was worked out and then refused
 * by the mail server reached nobody, so its period is still owed and the
 * next one starts where IT started. One written before summaries kept their
 * own end is taken to have ended when it was made, which is as far as it
 * could see.
 */
export function coveredUntil(rows) {
  let owed = null;
  for (const r of rows || []) {
    let stored = {};
    try { stored = JSON.parse(r.payload || '{}'); } catch { /* read as a row with nothing in it */ }
    if (stored.not_sent) continue;
    if (r.delivery_status === 'failed') { owed = stored.from || owed; continue; }
    return owed || stored.to || r.$createdAt || null;
  }
  return owed;
}

const PAGE = 500;

/**
 * Every row that matches, a page at a time.
 *
 * One call returns 500 at most and says nothing about the rest. A busy night
 * is more payments than that, and a summary that quietly stops at the 500th
 * reads exactly like a quiet night.
 */
async function listEvery(db, DB_ID, collection, queries) {
  const out = [];
  let cursor = null;
  for (let page = 0; page < 200; page += 1) {
    const { documents } = await db.listDocuments(DB_ID, collection, [
      ...queries, Query.limit(PAGE), ...(cursor ? [Query.cursorAfter(cursor)] : []),
    ]);
    out.push(...documents);
    if (documents.length < PAGE) break;
    cursor = documents[documents.length - 1].$id;
  }
  return out;
}

/** "31 Dec, 23:00", on the restaurant's own clock. */
function momentWords(iso, timezone) {
  try {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone: timezone, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

/**
 * The day's trading, in one email.
 *
 * Separate from the shift summary on purpose. A day with two shifts produces
 * two shift emails and no figure for the day, which is the number an owner
 * actually asks for.
 *
 * The money is counted from the payments taken in the period, not from the
 * orders opened in it. A bill opened before one summary and paid after it
 * belonged to neither when orders were counted; a payment is taken at one
 * moment and so falls in exactly one summary. See digestWindow.
 */
export async function dailyDigest({ db, DB_ID, settings, transport, from, shell, row, money, log, error, now = new Date() }) {
  const tz = settings.timezone || 'UTC';
  if (localHour(tz, now) !== Number(settings.daily_report_hour ?? 23)) return { skipped: 'not the hour' };

  // The calendar day this is sent on: what "once a day" is counted by.
  const today = localDay(tz, now);
  const venues = await db.listDocuments(DB_ID, 'venues', [Query.limit(25)]);
  const venue = venues.documents[0];
  if (!venue) return { skipped: 'no venue' };

  const to = await recipientsFor(db, DB_ID, 'daily_digest');
  if (to.length === 0) {
    await recordNotSent({
      db, DB_ID, kind: 'daily_digest', day: today, venueId: venue.$id, log,
      reason: 'Nobody is subscribed to the daily summary. Admin → Settings → Reports and backups by email: add an address and tick "Daily summary".',
    });
    return { skipped: 'nobody subscribed to the daily summary' };
  }
  if (!transport) {
    await recordNotSent({
      db, DB_ID, kind: 'daily_digest', day: today, venueId: venue.$id, log,
      reason: 'No email provider is configured on the server. The SMTP secrets are missing, re-run Deploy functions with them set.',
    });
    return { skipped: 'no smtp' };
  }

  // Sent once per day. The timer fires hourly and a clock change or a retry
  // must not produce two.
  const earlier = await db
    .listDocuments(DB_ID, 'summary_reports', [
      Query.equal('kind', 'daily_digest'),
      Query.equal('venue_id', venue.$id),
      Query.orderDesc('$createdAt'),
      Query.limit(25),
    ])
    .catch(() => ({ documents: [] }));
  const latest = earlier.documents[0];
  if (latest) {
    const stored = JSON.parse(latest.payload || '{}');
    if ((stored.sent_on ?? stored.day) === today) return { skipped: 'already sent today' };
  }

  // From where the last one that went out ended, to the top of this hour.
  const period = digestWindow(coveredUntil(earlier.documents), now);
  const start = period.from;
  const end = period.to;
  // The day the figures belong to: the one most of the period fell on. Sent
  // at 23:00 that is today; sent at 03:00, after a late close, it is yesterday.
  const day = localDay(tz, new Date(Date.parse(end) - DAY_MS / 2));
  const between = (field) => [Query.greaterThan(field, start), Query.lessThanEqual(field, end)];

  const [orders, paymentsAll, expenses, shifts, methods] = await Promise.all([
    listEvery(db, DB_ID, 'orders', [Query.equal('venue_id', venue.$id), ...between('$createdAt')]),
    listEvery(db, DB_ID, 'payments', between('$createdAt')),
    listEvery(db, DB_ID, 'shift_expenses', between('$createdAt')),
    // The shifts that CLOSED in the period, so a shift that ran past midnight
    // is in the summary for the night it ended, with its cash difference.
    // A database that will not be asked by closing time is asked the way it
    // always was, by when the shift was opened, rather than failing the email.
    listEvery(db, DB_ID, 'shifts', [
      Query.equal('venue_id', venue.$id), Query.equal('status', 'closed'), ...between('closed_at'),
    ]).catch(() => listEvery(db, DB_ID, 'shifts', [Query.equal('venue_id', venue.$id), ...between('$createdAt')])
      .then((rows) => rows.filter((s) => s.status === 'closed'))),
    db.listDocuments(DB_ID, 'payment_methods', [Query.limit(50)]),
  ]);

  // Money that was taken and stayed taken, at this venue.
  const payments = paymentsAll.filter(
    (p) => p.status !== 'voided' && p.status !== 'refunded' && (!p.venue_id || p.venue_id === venue.$id),
  );
  const sales = payments.reduce((s, p) => s + (p.amount || 0), 0);
  const tips = payments.reduce((s, p) => s + (p.tip || 0), 0);

  // The bills that money was for. One opened before the period is read by its
  // id, for its guests; a bill paid in two halves either side of a summary is
  // a bill in each, and its money is still counted once.
  const billIds = [...new Set(payments.map((p) => p.order_id).filter(Boolean))];
  const bills = new Map(orders.map((o) => [o.$id, o]));
  const elsewhere = billIds.filter((id) => !bills.has(id));
  for (let i = 0; i < elsewhere.length; i += 100) {
    const found = await db
      .listDocuments(DB_ID, 'orders', [Query.equal('$id', elsewhere.slice(i, i + 100)), Query.limit(100)])
      .catch(() => ({ documents: [] }));
    for (const o of found.documents) bills.set(o.$id, o);
  }
  const covers = billIds.reduce((s, id) => s + (bills.get(id)?.guest_count || 1), 0);
  const spend = expenses.reduce((s, e) => s + (e.amount || 0), 0);
  const unpaid = orders.filter(
    (o) => o.payment_status !== 'paid' && !['CANCELLED', 'REJECTED', 'SCHEDULED'].includes(o.status),
  );

  const byMethod = new Map();
  for (const p of payments) {
    byMethod.set(p.method_id, (byMethod.get(p.method_id) || 0) + (p.amount || 0));
  }

  const variance = shifts
    .reduce((sum, s) => {
      try {
        return sum + Object.values(JSON.parse(s.variance || '{}')).reduce((a, b) => a + b, 0);
      } catch {
        return sum;
      }
    }, 0);

  const caughtUp = Date.parse(end) - Date.parse(start) > DAY_MS + HOUR_MS;

  const section = (title, rows) =>
    rows.length
      ? `<h3 style="margin:20px 0 6px;font-size:15px">${title}</h3>
         <ul style="margin:0;padding-left:18px;font-size:14px;line-height:1.7">${rows.join('')}</ul>`
      : '';

  const html = shell(
    `${day} · takings`,
    `<p style="margin:0 0 12px;font-size:13px;color:#5d6b7a">From ${esc(momentWords(start, tz))} to ${esc(momentWords(end, tz))}.${
       caughtUp ? ' Longer than a day, because the summary before this one did not go out.' : ''
     } Anything after that is in the next summary.</p>
     <table style="width:100%;border-collapse:collapse;font-size:15px">
       ${row('Sales', money(sales, settings))}
       ${row('Orders', String(billIds.length))}
       ${row('Covers', String(covers))}
       ${row('Average bill', money(billIds.length ? Math.round(sales / billIds.length) : 0, settings))}
       ${row('Tips', money(tips, settings))}
       ${row('Money paid out', money(spend, settings))}
       ${row('Shifts closed', String(shifts.length))}
       ${row(
         'Cash difference',
         variance === 0 ? 'Balanced' : `${variance > 0 ? '+' : ''}${money(variance, settings)}`,
         variance !== 0,
       )}
     </table>
     ${section(
       'Taken by',
       [...byMethod.entries()].map(
         ([id, amount]) =>
           `<li>${esc(methods.documents.find((m) => m.$id === id)?.name || 'Unknown')}, ${money(amount, settings)}</li>`,
       ),
     )}
     ${section(
       'Opened in this period and still unpaid',
       unpaid.map((o) => `<li>${esc(o.order_no)}, ${money(o.total, settings)}</li>`),
     )}
     ${
       unpaid.length
         ? '<p style="margin:14px 0 0;font-size:13px;color:#b54708">An order still unpaid after close is money that will not be chased tomorrow unless somebody writes it down tonight.</p>'
         : ''
     }`,
    brandColour(settings.primary_color),
  );

  const report = await db.createDocument(DB_ID, 'summary_reports', 'unique()', {
    venue_id: venue.$id,
    kind: 'daily_digest',
    period_start: start,
    period_end: end,
    // `from` and `to` are the period really covered, and where the next one
    // starts. `sent_on` is the calendar day it went out, for once-a-day.
    payload: JSON.stringify({ day, sent_on: today, from: start, to: end, sales, covers, tips, spend, variance, orders: billIds.length }),
    delivery_status: 'queued',
    delivered_to: to.join(', '),
  });

  if (!transport) {
    await db.updateDocument(DB_ID, 'summary_reports', report.$id, {
      delivery_status: 'failed',
      last_error: 'No SMTP configured',
    });
    error('Daily summary generated but SMTP is not configured.');
    return { ok: false, error: 'smtp' };
  }

  try {
    const info = await transport.sendMail({
      from,
      to: to.join(','),
      subject: `${settings.restaurant_name}, ${day} · ${money(sales, settings)} taken`,
      html,
    });
    const delivery = deliveryFrom(info, to);
    await db.updateDocument(DB_ID, 'summary_reports', report.$id, delivery).catch(() => undefined);
    log(`Daily summary for ${day} accepted for ${delivery.delivered_to || 'nobody'}`
      + `${info?.response ? ` — ${info.response}` : ''}`);
    return { sent: to.length };
  } catch (e) {
    await db.updateDocument(DB_ID, 'summary_reports', report.$id, {
      delivery_status: 'failed',
      last_error: e.message,
    });
    error(`Daily summary failed: ${e.message}`);
    return { ok: false, error: e.message };
  }
}

// ---------------------------------------------------------------------------
//  Backup
// ---------------------------------------------------------------------------

/** Excel is the target, so quote everything and neutralise formula prefixes. */
function csv(rows) {
  const cell = (v) => {
    if (v === null || v === undefined) return '""';
    let s = typeof v === 'object' ? JSON.stringify(v) : String(v);
    if (/^[=+\-@]/.test(s)) s = `\t${s}`;
    return `"${s.replace(/"/g, '""')}"`;
  };
  return rows.map((r) => r.map(cell).join(',')).join('\r\n');
}

/** Every row of a collection, page by page, the default page size is 25. */
async function everything(db, DB_ID, collection) {
  const out = [];
  let cursor = null;
  for (let page = 0; page < 60; page++) {
    const queries = [Query.limit(100)];
    if (cursor) queries.push(Query.cursorAfter(cursor));
    const res = await db.listDocuments(DB_ID, collection, queries).catch(() => null);
    if (!res || res.documents.length === 0) break;
    out.push(...res.documents);
    if (res.documents.length < 100) break;
    cursor = res.documents[res.documents.length - 1].$id;
  }
  return out;
}

/**
 * What is worth being able to get back.
 *
 * Not the whole database: the menu can be retyped in an afternoon and the
 * settings in ten minutes. What cannot be reconstructed is what happened, 
 * every order, every payment, every expense, every shift and every count. That
 * is what goes in the email.
 */
const BACKUP = [
  'orders', 'order_items', 'payments', 'shifts', 'shift_expenses', 'expense_items',
  'stock_movements', 'waste_log', 'ingredients', 'menu_items', 'categories',
  'staff_profiles', 'discounts', 'discount_redemptions', 'journal_entries', 'journal_lines',
  'audit_log', 'tables', 'venues', 'payment_methods',
];

/**
 * A copy of the records, emailed out every night.
 *
 * This plan has no backups of its own, and the admin app now has a button that
 * erases a period permanently. A restaurant should not be one mis-click or one
 * bad afternoon away from having no history at all, and an attachment sitting
 * in somebody's inbox is a real, boring, restorable copy.
 */
export async function nightlyBackup({ db, DB_ID, settings, transport, from, shell, log, error }) {
  const tz = settings.timezone || 'UTC';
  if (localHour(tz) !== Number(settings.daily_report_hour ?? 23)) return { skipped: 'not the hour' };

  const day = localDay(tz);
  const venues = await db.listDocuments(DB_ID, 'venues', [Query.limit(5)]);
  const venue = venues.documents[0];
  if (!venue) return { skipped: 'no venue' };

  const to = await recipientsFor(db, DB_ID, 'backup');
  if (to.length === 0) {
    await recordNotSent({
      db, DB_ID, kind: 'backup', day, venueId: venue.$id, log,
      reason: 'Nobody is subscribed to backups. Admin → Settings → Reports and backups by email: add an address and tick "Nightly backup".',
    });
    return { skipped: 'nobody subscribed to backups' };
  }
  if (!transport) {
    await recordNotSent({
      db, DB_ID, kind: 'backup', day, venueId: venue.$id, log,
      reason: 'No email provider is configured on the server. The SMTP secrets are missing, re-run Deploy functions with them set.',
    });
    return { skipped: 'no smtp' };
  }

  const already = await db
    .listDocuments(DB_ID, 'summary_reports', [
      Query.equal('kind', 'backup'),
      Query.orderDesc('$createdAt'),
      Query.limit(1),
    ])
    .catch(() => ({ documents: [] }));
  if (already.documents[0] && JSON.parse(already.documents[0].payload || '{}').day === day) {
    return { skipped: 'already backed up today' };
  }

  const attachments = [];
  const counts = {};
  let rowsTotal = 0;

  for (const collection of BACKUP) {
    const docs = await everything(db, DB_ID, collection);
    counts[collection] = docs.length;
    rowsTotal += docs.length;
    if (docs.length === 0) continue;

    // Every key any row uses, so a field only some rows carry is not lost.
    const headers = [...new Set(docs.flatMap((d) => Object.keys(d)))].filter(
      (k) => !k.startsWith('$') || k === '$id' || k === '$createdAt' || k === '$updatedAt',
    );
    attachments.push({
      filename: `${collection}.csv`,
      content: Buffer.from('﻿' + csv([headers, ...docs.map((d) => headers.map((h) => d[h]))]), 'utf8'),
      contentType: 'text/csv',
    });
  }

  const listed = Object.entries(counts)
    .filter(([, n]) => n > 0)
    .map(([name, n]) => `<li>${esc(name)}, ${n}</li>`)
    .join('');

  const report = await db.createDocument(DB_ID, 'summary_reports', 'unique()', {
    venue_id: venue.$id,
    kind: 'backup',
    period_start: new Date(`${day}T00:00:00`).toISOString(),
    period_end: new Date().toISOString(),
    payload: JSON.stringify({ day, counts, rows: rowsTotal }).slice(0, 19000),
    delivery_status: 'queued',
    delivered_to: to.join(', '),
  });

  if (!transport) {
    await db.updateDocument(DB_ID, 'summary_reports', report.$id, {
      delivery_status: 'failed',
      last_error: 'No SMTP configured',
    });
    error('Backup built but SMTP is not configured.');
    return { ok: false, error: 'smtp' };
  }

  try {
    const info = await transport.sendMail({
      from,
      to: to.join(','),
      subject: `${settings.restaurant_name}, backup ${day} (${rowsTotal} records)`,
      html: shell(
        `Backup · ${day}`,
        `<p style="margin:0 0 12px">A copy of everything the system holds, as spreadsheets. Keep the last one somewhere
          other than this inbox.</p>
         <ul style="margin:0;padding-left:18px;font-size:14px;line-height:1.6">${listed}</ul>
         <p style="margin:18px 0 0;color:#5d6b7a;font-size:13px">
           This is your only copy. The hosting plan keeps none, so if something is deleted by mistake, this email is
           what it comes back from.
         </p>`,
        brandColour(settings.primary_color),
      ),
      attachments,
    });
    const delivery = deliveryFrom(info, to);
    await db.updateDocument(DB_ID, 'summary_reports', report.$id, delivery).catch(() => undefined);
    log(`Backup for ${day} accepted for ${delivery.delivered_to || 'nobody'}: `
      + `${rowsTotal} rows in ${attachments.length} files`
      + `${info?.response ? ` — ${info.response}` : ''}`);
    return { sent: to.length, rows: rowsTotal };
  } catch (e) {
    await db.updateDocument(DB_ID, 'summary_reports', report.$id, {
      delivery_status: 'failed',
      last_error: e.message,
    });
    error(`Backup failed: ${e.message}`);
    return { ok: false, error: e.message };
  }
}
