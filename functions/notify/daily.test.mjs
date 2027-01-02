/**
 * The daily summary: what stretch of time each one covers.
 *
 * It was "today, midnight to midnight", worked out at the report hour. Sent at
 * 23:00 that left the last hour of every night in no summary at all, and on
 * 31 December that hour is most of the night. These run the function as it
 * ships, against rows held in memory, either side of a new year.
 *
 * Made-up people and figures throughout.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { dailyDigest, digestWindow, coveredUntil, DIGEST_CATCH_UP_DAYS } from './src/daily.js';

/* --------------------------------------------------------- a database in memory */

/** Rows by collection, answering the queries the function really sends. */
function world(seed = {}) {
  const rows = {
    venues: [{ $id: 'main' }],
    report_subscriptions: [{ $id: 'sub', active: true, channel: 'email', events: ['daily_digest'], destination: 'owner@example.test' }],
    payment_methods: [{ $id: 'm-cash', name: 'Cash' }, { $id: 'm-momo', name: 'Mobile money' }],
    summary_reports: [], orders: [], payments: [], shift_expenses: [], shifts: [],
    ...seed,
  };
  const sent = [];
  let n = 0;
  let clock = null;
  const passes = (row, q) => {
    const v = row[q.attribute];
    const [x] = q.values ?? [];
    if (q.method === 'equal') return q.values.includes(v);
    if (q.method === 'greaterThan') return v !== undefined && v !== null && v > x;
    if (q.method === 'greaterThanEqual') return v !== undefined && v !== null && v >= x;
    if (q.method === 'lessThanEqual') return v !== undefined && v !== null && v <= x;
    return true;
  };
  const db = {
    async listDocuments(_db, collection, queries = []) {
      const qs = queries.map((q) => JSON.parse(q));
      // Nothing written after the moment the function runs can be read by it.
      let list = (rows[collection] ?? []).filter((r) => !clock || !r.$createdAt || r.$createdAt <= clock);
      list = list.filter((r) => qs.every((q) => passes(r, q)));
      if (qs.some((q) => q.method === 'orderDesc')) list = [...list].sort((a, b) => String(b.$createdAt).localeCompare(String(a.$createdAt)));
      const after = qs.find((q) => q.method === 'cursorAfter')?.values[0];
      if (after) list = list.slice(list.findIndex((r) => r.$id === after) + 1);
      // One call never returns more than 500, whatever it is asked for.
      const limit = Math.min(500, qs.find((q) => q.method === 'limit')?.values[0] ?? 25);
      return { documents: list.slice(0, limit), total: list.length };
    },
    async createDocument(_db, collection, _id, data) {
      const row = { $id: `${collection}-${(n += 1)}`, $createdAt: clock, ...data };
      rows[collection].push(row);
      return row;
    },
    async updateDocument(_db, collection, id, data) {
      const row = rows[collection].find((r) => r.$id === id);
      if (row) Object.assign(row, data);
      return row ?? {};
    },
  };
  const transport = {
    fail: false,
    async sendMail(mail) {
      if (transport.fail) throw new Error('The mail server is down.');
      sent.push(mail);
      return { accepted: ['owner@example.test'], rejected: [], response: '250 Ok' };
    },
  };
  /** Run the hourly job as the clock would, at this moment. */
  const run = (at, settings = {}) => {
    clock = at;
    return dailyDigest({
      db, DB_ID: 'x', transport, from: 'till@example.test',
      settings: { timezone: 'Africa/Accra', restaurant_name: 'Test Bistro', daily_report_hour: 23, ...settings },
      shell: (title, body) => `${title}\n${body}`, row: (label, value) => `[${label}=${value}]`,
      money: (v) => String(v), log: () => undefined, error: () => undefined, now: new Date(at),
    });
  };
  const summaries = () => rows.summary_reports.filter((r) => r.kind === 'daily_digest').map((r) => ({ ...r, figures: JSON.parse(r.payload) }));
  return { rows, sent, run, transport, summaries };
}

const pay = (id, at, amount, over = {}) => ({
  $id: id, $createdAt: at, venue_id: 'main', order_id: `o-${id}`, method_id: 'm-cash', amount, tip: 0, status: 'captured', ...over,
});
const bill = (id, at, over = {}) => ({
  $id: id, $createdAt: at, venue_id: 'main', order_no: id.toUpperCase(), payment_status: 'paid', status: 'CLOSED', total: 0, guest_count: 2, ...over,
});

/* ------------------------------------------------------------------ the period */

test('a summary starts where the last one ended and ends at the top of the hour', () => {
  const at = new Date('2026-12-31T23:00:20.000Z');
  const row = (over) => ({ $createdAt: '2026-12-30T23:00:21.000Z', delivery_status: 'sent', ...over });
  const sent = row({ payload: JSON.stringify({ day: '2026-12-30', from: '2026-12-29T23:00:00.000Z', to: '2026-12-30T23:00:00.000Z' }) });
  assert.deepEqual(digestWindow(coveredUntil([sent]), at), { from: '2026-12-30T23:00:00.000Z', to: '2026-12-31T23:00:00.000Z' });

  // The first ever, or the first in over a week: the 24 hours to now.
  assert.deepEqual(digestWindow(coveredUntil([]), at), { from: '2026-12-30T23:00:00.000Z', to: '2026-12-31T23:00:00.000Z' });
  assert.equal(digestWindow('2026-12-01T23:00:00.000Z', at).from, '2026-12-30T23:00:00.000Z');
  assert.ok(DIGEST_CATCH_UP_DAYS >= 2, 'a weekend without email is caught up');

  // One made before summaries kept their own end: it ended when it was made.
  const before = row({ $createdAt: '2026-12-30T23:00:20.500Z', payload: JSON.stringify({ day: '2026-12-30' }) });
  assert.equal(digestWindow(coveredUntil([before]), at).from, '2026-12-30T23:00:20.500Z');

  // A note that nothing went covers nothing; a refused one is still owed.
  const note = row({ delivery_status: 'failed', payload: JSON.stringify({ day: '2026-12-31', not_sent: true }) });
  const refused = row({ delivery_status: 'failed', payload: JSON.stringify({ from: '2026-12-29T23:00:00.000Z', to: '2026-12-30T23:00:00.000Z' }) });
  const older = row({ payload: JSON.stringify({ from: '2026-12-28T23:00:00.000Z', to: '2026-12-29T23:00:00.000Z' }) });
  assert.equal(coveredUntil([note, sent]), '2026-12-30T23:00:00.000Z');
  assert.equal(coveredUntil([refused, older]), '2026-12-29T23:00:00.000Z');
  assert.equal(coveredUntil([note]), null);
});

test('the last hour of 31 December is in a summary, and nothing is in two', async () => {
  const w = world({
    payments: [
      pay('a', '2026-12-31T20:00:00.000Z', 10_000),
      pay('b', '2026-12-31T23:00:00.000Z', 1_500),   // on the boundary: the first night's
      pay('c', '2026-12-31T23:30:00.000Z', 20_000),  // after the email went: was in neither
      pay('d', '2027-01-01T00:30:00.000Z', 40_000),
      pay('e', '2027-01-01T23:00:00.001Z', 700),     // a moment after the second: the third night's
    ],
    orders: [
      bill('o-a', '2026-12-31T19:55:00.000Z'), bill('o-b', '2026-12-31T22:50:00.000Z'),
      bill('o-c', '2026-12-31T23:25:00.000Z'), bill('o-d', '2027-01-01T00:20:00.000Z'),
    ],
  });

  assert.deepEqual(await w.run('2026-12-31T23:00:20.000Z'), { sent: 1 });
  assert.deepEqual(await w.run('2027-01-01T23:00:05.000Z'), { sent: 1 });
  const [first, second] = w.summaries();

  assert.equal(first.figures.sales, 11_500, 'the boundary sale is counted here');
  assert.equal(second.figures.sales, 60_000, 'and the 23:30 sale is counted here, with the one after midnight');
  assert.equal(first.figures.sales + second.figures.sales, 10_000 + 1_500 + 20_000 + 40_000, 'each sale once');

  // The period each really covered is what is stored, and they meet exactly.
  assert.deepEqual([first.period_start, first.period_end], ['2026-12-30T23:00:00.000Z', '2026-12-31T23:00:00.000Z']);
  assert.deepEqual([second.period_start, second.period_end], ['2026-12-31T23:00:00.000Z', '2027-01-01T23:00:00.000Z']);
  assert.equal(second.figures.from, first.figures.to);
  assert.deepEqual([first.figures.day, second.figures.day], ['2026-12-31', '2027-01-01']);

  // And the email says so, in the restaurant's own time.
  assert.match(w.sent[0].subject, /2026-12-31/);
  assert.match(w.sent[1].html, /From 31 Dec, 23:00 to 1 Jan, 23:00\./);
});

test('the hourly timer landing twice in the hour sends one', async () => {
  const w = world({ payments: [pay('a', '2026-12-31T20:00:00.000Z', 10_000)] });
  await w.run('2026-12-31T23:00:20.000Z');
  assert.deepEqual(await w.run('2026-12-31T23:40:00.000Z'), { skipped: 'already sent today' });
  assert.deepEqual(await w.run('2027-01-01T09:00:00.000Z'), { skipped: 'not the hour' });
  assert.equal(w.sent.length, 1);
});

test('a bill opened before the period and paid in it is counted; a voided payment is not', async () => {
  const w = world({
    orders: [
      // A tab opened the night before, settled tonight. Four guests.
      bill('o-tab', '2026-12-30T21:00:00.000Z', { guest_count: 4 }),
      // Opened tonight and not paid yet.
      bill('o-open', '2026-12-31T22:00:00.000Z', { payment_status: 'unpaid', status: 'SERVED', total: 3_000 }),
    ],
    payments: [
      pay('tab', '2026-12-31T21:00:00.000Z', 9_000, { order_id: 'o-tab', tip: 500, method_id: 'm-momo' }),
      pay('void', '2026-12-31T21:05:00.000Z', 9_000, { order_id: 'o-tab', status: 'voided' }),
      pay('other', '2026-12-31T21:10:00.000Z', 5_000, { venue_id: 'second', order_id: 'o-x' }),
    ],
  });
  await w.run('2026-12-31T23:00:20.000Z');
  const [s] = w.summaries();
  assert.deepEqual(
    [s.figures.sales, s.figures.orders, s.figures.covers, s.figures.tips],
    [9_000, 1, 4, 500],
  );
  assert.match(w.sent[0].html, /Mobile money, 9000/);
  assert.match(w.sent[0].html, /O-OPEN, 3000/);
});

test('more than one page of payments is all counted', async () => {
  const payments = Array.from({ length: 1_203 }, (_, i) => pay(`p${i}`, '2026-12-31T22:00:00.000Z', 100, { order_id: `o${i % 700}` }));
  const w = world({ payments });
  await w.run('2026-12-31T23:00:20.000Z');
  const [s] = w.summaries();
  assert.equal(s.figures.sales, 120_300);
  assert.equal(s.figures.orders, 700);
});

test('a summary the mail server refused is made up for by the next', async () => {
  const w = world({
    payments: [pay('a', '2026-12-31T20:00:00.000Z', 10_000), pay('d', '2027-01-01T00:30:00.000Z', 40_000)],
  });
  w.transport.fail = true;
  await w.run('2026-12-31T23:00:20.000Z');
  w.transport.fail = false;
  await w.run('2027-01-01T23:00:05.000Z');
  const [failed, next] = w.summaries();
  assert.equal(failed.delivery_status, 'failed');
  assert.equal(next.figures.sales, 50_000, 'nobody was sent the first night, so it is in the second');
  assert.equal(next.period_start, '2026-12-30T23:00:00.000Z');
  assert.match(w.sent[0].html, /Longer than a day/);
});

test('sent after a late close, it is the whole night and carries that night’s date', async () => {
  const w = world({
    payments: [
      pay('a', '2026-12-31T21:00:00.000Z', 10_000),
      pay('d', '2027-01-01T01:30:00.000Z', 40_000),
      pay('late', '2027-01-01T03:10:00.000Z', 900),
    ],
    shifts: [{
      $id: 'nye', $createdAt: '2026-12-31T19:00:00.000Z', venue_id: 'main', status: 'closed',
      opened_at: '2026-12-31T19:00:00.000Z', closed_at: '2027-01-01T02:10:00.000Z', variance: JSON.stringify({ 'm-cash': -200 }),
    }],
  });
  await w.run('2027-01-01T03:00:10.000Z', { daily_report_hour: 3 });
  const [s] = w.summaries();
  assert.equal(s.figures.sales, 50_000);
  assert.equal(s.figures.day, '2026-12-31', 'the night it was, not the morning it was sent');
  assert.equal(s.figures.variance, -200, 'the shift that closed after midnight is in it');
  assert.match(w.sent[0].html, /\[Shifts closed=1\]/);
});
