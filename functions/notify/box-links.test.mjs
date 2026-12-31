/**
 * A petty cash box's link: the holder opens the box and reports a spend from
 * a phone. The link is the key, checked by its hash before anything is read;
 * a report is checked against the box's own items and the supplier list, its
 * totals worked out here, and it only waits for a manager. Made-up names.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { handleBoxLinks, hashToken, reportProblem, lineTotal, editProblem } from './src/box-links.js';

const TOKEN = 'a-long-random-token-for-the-bar-box-0001';
const Query = {
  equal: (field, value) => ({ field, value }),
  limit: () => ({ limit: true }),
  cursorAfter: () => ({ cursor: true }),
};

function world() {
  let n = 0;
  const tables = {
    imprest_floats: [
      { $id: 'bx', name: 'Bar petty cash', module: 'bar', fixed_amount: 50000, active: true, link_hash: hashToken(TOKEN) },
      { $id: 'old', name: 'Old box', module: 'bar', active: false, link_hash: hashToken('a-switched-off-box-link-token-000') },
    ],
    imprest_movements: [{ float_id: 'bx', amount: 50000 }, { float_id: 'bx', amount: -12000 }],
    ingredients: [
      { $id: 'tonic', module: 'bar', name: 'Tonic water', unit: 'bottle', pack_size: 24, pack_name: 'crate', active: true, current_qty: 24, base_unit_cost: 300, expense_category_key: 'drinks' },
      { $id: 'lime', module: 'bar', name: 'Limes', unit: 'each', active: true, current_qty: 0, base_unit_cost: 0 },
      { $id: 'rice', module: 'kitchen', name: 'Rice', unit: 'kg', active: true },
    ],
    payment_methods: [{ $id: 'momo', kind: 'momo', enabled: true }, { $id: 'cash', kind: 'cash', enabled: true }],
    stock_locations: [
      { $id: 'counter', venue_id: 'main', module: 'bar', kind: 'counter', active: true },
      { $id: 'store', venue_id: 'main', module: 'bar', kind: 'store', active: true },
    ],
    stock_levels: [{ $id: 'l1', ingredient_id: 'tonic', location_id: 'counter', qty: 24 }],
    shift_expenses: [],
    expense_items: [],
    stock_movements: [],
    suppliers: [{ $id: 's1', name: 'A Drinks Depot', active: true }, { $id: 's2', name: 'Gone Ltd', active: false }],
    box_reports: [],
  };
  const db = {
    async listDocuments(_d, table, queries = []) {
      let rows = tables[table] || [];
      for (const q of queries) if (q.field) rows = rows.filter((r) => (Array.isArray(q.value) ? q.value.includes(r[q.field]) : r[q.field] === q.value));
      return { documents: rows, total: rows.length };
    },
    async getDocument(_d, table, id) {
      if (table === 'settings') return { currency_symbol: 'GH₵', currency_decimals: 2, restaurant_name: 'Test Bistro' };
      const row = (tables[table] || []).find((r) => r.$id === id);
      if (!row) throw new Error('Document not found');
      return row;
    },
    async createDocument(_d, table, id, data) {
      const row = { $id: id === 'unique()' ? `u${(n += 1)}` : id, $createdAt: new Date().toISOString(), ...data };
      tables[table].push(row);
      return row;
    },
    async updateDocument(_d, table, id, data) {
      const row = (tables[table] || []).find((r) => r.$id === id);
      if (!row) throw new Error('Document not found');
      Object.assign(row, data);
      return row;
    },
  };
  const stored = [];
  const storage = { async createFile(bucket, _id, file) { stored.push({ bucket, file }); return { $id: `f${stored.length}` }; } };
  return { tables, db, storage, stored, newId: () => `r${(n += 1)}` };
}

async function call(w, path, body, method = 'POST') {
  let answer;
  const res = { json: (b, status = 200) => { answer = { body: b, status }; return answer; } };
  const out = await handleBoxLinks({
    req: { path, method, bodyJson: body }, res, db: w.db, DB_ID: 'x', Query, storage: w.storage, newId: w.newId,
    makeFile: async (buf, name) => ({ buf, name }),
  });
  return out === null ? null : answer;
}

const report = (over = {}) => ({
  token: TOKEN, reportedBy: 'Esi Test', supplierId: 's1', boughtOn: '2026-12-01',
  lines: [
    { ingredient_id: 'tonic', qty: 2, unit_price: 9600, buy_key: 'pack', total: 1 },
    { ingredient_id: 'lime', qty: 10, unit_price: 150, total: 1500 },
  ],
  ...over,
});

test('only the two box paths, POST only', async () => {
  const w = world();
  assert.equal(await call(w, '/approvals/list', {}), null, 'anything else is not answered here');
  assert.equal((await call(w, '/box/open', { token: TOKEN }, 'GET')).status, 405);
});

test('a link opens its box, and only a live link opens anything', async () => {
  const w = world();
  const ok = await call(w, '/box/open', { token: TOKEN });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.box.name, 'Bar petty cash');
  assert.equal(ok.body.balance, 38000);
  assert.deepEqual(ok.body.items.map((i) => i.$id), ['lime', 'tonic'], "the bar's items only, by name");
  assert.deepEqual(ok.body.suppliers.map((s) => s.$id), ['s1'], 'a supplier switched off is not offered');
  for (const bad of ['', 'short', 'a-long-random-token-for-the-bar-box-0002', 'a-switched-off-box-link-token-000']) {
    const r = await call(w, '/box/open', { token: bad });
    assert.equal(r.status, 404, `${bad || 'no token'} opens nothing`);
    assert.match(r.body.error, /no longer works/);
  }
});

test('a short code opens its box, however it is typed', async () => {
  const w = world();
  w.tables.imprest_floats.push({ $id: 'kx', name: 'Kitchen petty cash', module: 'kitchen', active: true, link_hash: hashToken('kitc07') });
  for (const code of ['kitc07', 'KITC07', ' Kitc07 ']) {
    const r = await call(w, '/box/open', { token: code });
    assert.equal(r.status, 200, code);
    assert.equal(r.body.box.name, 'Kitchen petty cash');
  }
  assert.equal((await call(w, '/box/open', { token: 'kit' })).status, 404, 'too short to be one');
  assert.equal((await call(w, '/box/open', { token: 'kitc 07' })).status, 404, 'not a code');
});

test('a report is recorded at once, out of the box, the way the till records a spend', async () => {
  const w = world();
  const r = await call(w, '/box/report', report());
  assert.equal(r.status, 200);
  assert.equal(r.body.recorded, true);
  const kept = w.tables.box_reports[0];
  assert.equal(kept.status, 'recorded', 'no manager in between');
  assert.equal(kept.total, 2 * 9600 + 10 * 150, "the page's sum is not taken on trust");
  const spend = w.tables.shift_expenses[0];
  assert.equal(spend.$id, kept.expense_id);
  assert.deepEqual(
    [spend.amount, spend.source, spend.imprest_float_id, spend.from_takings, spend.approval_status, spend.paid_from_method_id, spend.supplier_id, spend.category_key, spend.kind],
    [20700, 'box', 'bx', false, 'approved', 'cash', 's1', 'drinks', 'stock'],
  );
  assert.match(spend.note, /^Reported by Esi Test from the Bar petty cash link, bought 2026-12-01/);
  assert.equal(spend.spent_on, '2026-12-01', 'listed on the day it was bought, not the day it was sent');
  assert.deepEqual(w.tables.expense_items.map((i) => [i.expense_id === spend.$id, i.name_snapshot, i.qty, i.unit_cost, i.line_total]), [
    [true, 'Tonic water', 48, 400, 19200],
    [true, 'Limes', 10, 150, 1500],
  ], 'two crates are 48 bottles at 4.00 a bottle');
  assert.deepEqual(w.tables.imprest_movements.at(-1), {
    $id: w.tables.imprest_movements.at(-1).$id, $createdAt: w.tables.imprest_movements.at(-1).$createdAt,
    venue_id: 'main', float_id: 'bx', amount: -20700, kind: 'spend', ref_type: 'expense', ref_id: spend.$id, entry_id: '',
    note: spend.note, created_by: 'box_link', occurred_at: w.tables.imprest_movements.at(-1).occurred_at,
  });
  assert.deepEqual(w.tables.stock_movements.map((m) => [m.ingredient_id, m.qty_delta, m.location_id, m.ref_id === spend.$id]), [
    ['tonic', 48, 'store', true], ['lime', 10, 'store', true],
  ], 'into the store room');
  const tonic = w.tables.ingredients.find((i) => i.$id === 'tonic');
  assert.deepEqual([tonic.current_qty, tonic.base_unit_cost, tonic.last_unit_cost], [72, 367, 400], 'the total from the places, the cost averaged');
  assert.equal(w.tables.stock_levels.find((l) => l.ingredient_id === 'tonic' && l.location_id === 'store').qty, 48);
  const again = await call(w, '/box/report', report());
  assert.equal(again.body.already, true, 'pressed twice is the same spend');
  assert.equal(w.tables.shift_expenses.length, 1);
});

test('when it cannot be recorded, it waits on To do for a manager rather than being lost', async () => {
  const w = world();
  w.tables.payment_methods = [];
  const r = await call(w, '/box/report', report());
  assert.equal(r.status, 200);
  assert.equal(r.body.recorded, false);
  assert.equal(w.tables.box_reports[0].status, 'waiting');
  assert.equal(w.tables.shift_expenses.length, 0);
});

test('the vendor is required, the receipt is not, and the items must be this side\'s', async () => {
  const w = world();
  assert.match((await call(w, '/box/report', report({ supplierId: '', payee: '' }))).body.error, /vendor/);
  assert.equal((await call(w, '/box/report', report({ supplierId: '', payee: 'Market woman, Makola' }))).status, 200, 'a vendor not on the list, by name');
  assert.match((await call(w, '/box/report', report({ supplierId: 's2' }))).body.error, /not on the list/);
  assert.match((await call(w, '/box/report', report({ lines: [{ ingredient_id: 'rice', qty: 1, unit_price: 100 }] }))).body.error, /stock list/);
  assert.match((await call(w, '/box/report', report({ reportedBy: '' }))).body.error, /who you are/);
  const withPhoto = await call(w, '/box/report', report({ supplierId: '', payee: 'Another vendor', receipt: { mime: 'image/jpeg', data: Buffer.from('jpeg').toString('base64') } }));
  assert.equal(withPhoto.status, 200);
  assert.equal(w.stored.length, 1, 'a receipt, when there is one, goes in the bucket');
  assert.equal(w.tables.box_reports.at(-1).receipt_file_id, 'f1');
});

test('the rules both ends share', () => {
  const lines = [{ ingredient_id: 'tonic', name: 'Tonic', qty: 2, unit_price: 100, total: 200 }];
  assert.equal(reportProblem({ reportedBy: 'Esi', supplierId: 's1', lines }, '2026-12-01'), null);
  assert.match(reportProblem({ reportedBy: 'Esi', supplierId: 's1', boughtOn: '2026-12-02', lines }, '2026-12-01'), /future/);
  assert.match(reportProblem({ reportedBy: 'Esi', supplierId: 's1', lines: [...lines, { ingredient_id: '', name: 'Taxi', qty: 1, unit_price: 500, total: 500 }] }, '2026-12-01'), /report of their own/);
  assert.match(reportProblem({ reportedBy: 'Esi', supplierId: 's1', lines: [...lines, ...lines] }, '2026-12-01'), /Each item once/);
  assert.match(reportProblem({ reportedBy: 'Esi', supplierId: 's1', lines: [{ ...lines[0], unit_price: 0 }] }, '2026-12-01'), /cost/);
  assert.equal(lineTotal(3, 333.4), 1000);
});

test('a change to a sent spend waits for an admin, with its documents, and moves nothing', async () => {
  const w = world();
  await call(w, '/box/report', report());
  const kept = w.tables.box_reports[0];
  const spendBefore = { ...w.tables.shift_expenses[0] };
  const levelsBefore = JSON.stringify(w.tables.stock_levels);
  const change = {
    token: TOKEN, reportId: kept.$id, reportedBy: 'Esi Test', supplierId: 's1', boughtOn: '2026-12-01',
    lines: [
      { ingredient_id: 'tonic', qty: 2, unit_price: 9600, buy_key: 'pack' },
      { ingredient_id: 'lime', qty: 8, unit_price: 150 },
    ],
    reason: 'The receipt says 8 limes, not 10',
    files: [{ mime: 'image/jpeg', data: Buffer.from('a').toString('base64') }, { mime: 'application/pdf', data: Buffer.from('b').toString('base64') }],
  };
  const r = await call(w, '/box/edit', change);
  assert.equal(r.status, 200);
  assert.equal(r.body.total, 19200 + 1200);
  assert.equal(r.body.files, 2);
  const after = w.tables.box_reports[0];
  assert.equal(after.edit_status, 'waiting');
  const edit = JSON.parse(after.edit_json);
  assert.deepEqual([edit.reason, edit.total, edit.files.length, edit.lines[1].qty], ['The receipt says 8 limes, not 10', 20400, 2, 8]);
  assert.deepEqual(w.tables.shift_expenses[0], spendBefore, 'the spend stands as recorded');
  assert.equal(JSON.stringify(w.tables.stock_levels), levelsBefore, 'the shelf has not moved');
  assert.equal(after.total, 20700, 'the report keeps what was recorded until it is approved');

  const twice = await call(w, '/box/edit', change);
  assert.equal(twice.status, 409, 'one change at a time');
  assert.match(twice.body.error, /already waiting/);
});

test('a change must say why, change something, and be one of this box\'s spends', async () => {
  const w = world();
  await call(w, '/box/report', report());
  const id = w.tables.box_reports[0].$id;
  const base = { token: TOKEN, reportId: id, reportedBy: 'Esi Test', supplierId: 's1', boughtOn: '2026-12-01', lines: report().lines.map((l) => ({ ...l })) };
  assert.match((await call(w, '/box/edit', { ...base, reason: '' })).body.error, /what changed/);
  assert.match((await call(w, '/box/edit', { ...base, reason: 'Nothing really' })).body.error, /Nothing has changed/);
  assert.equal((await call(w, '/box/edit', { ...base, reason: 'Adding the receipt', files: [{ mime: 'image/png', data: Buffer.from('p').toString('base64') }] })).status, 200, 'a document alone is a change');
  assert.equal((await call(w, '/box/edit', { ...base, reportId: 'someone-elses', reason: 'Hello there' })).status, 404);
  w.tables.box_reports[0].edit_status = 'refused';
  w.tables.box_reports[0].status = 'refused';
  assert.equal((await call(w, '/box/edit', { ...base, reason: 'Try again', lines: [{ ingredient_id: 'lime', qty: 1, unit_price: 100 }] })).status, 409, 'a refused spend is not changed');
  assert.match(editProblem({ reportedBy: 'Esi', supplierId: 's1', lines: [{ ingredient_id: 'a', name: 'A', qty: 1, unit_price: 100, total: 100 }], reason: 'x' }, { supplierId: 's1', lines: [] }, '2026-12-01'), /what changed/);
});

test('several receipts: the first is the receipt, the rest go with the spend as attachments', async () => {
  const w = world();
  const jpeg = (t) => ({ mime: 'image/jpeg', data: Buffer.from(t).toString('base64') });
  const r = await call(w, '/box/report', report({ receipts: [jpeg('front'), jpeg('back'), { mime: 'application/pdf', data: Buffer.from('inv').toString('base64') }] }));
  assert.equal(r.status, 200);
  const kept = w.tables.box_reports[0];
  assert.equal(kept.receipt_file_id, 'f1');
  assert.deepEqual(JSON.parse(kept.files), ['f2', 'f3']);
  const spend = w.tables.shift_expenses[0];
  assert.equal(spend.receipt_file_id, 'f1');
  assert.deepEqual(JSON.parse(spend.attachments), ['f2', 'f3']);
  const tooMany = await call(w, '/box/report', report({ supplierId: '', payee: 'Elsewhere', receipts: Array.from({ length: 6 }, (_, i) => jpeg(`p${i}`)) }));
  assert.equal(tooMany.status, 400);
  assert.match(tooMany.body.error, /At most 5 files/);
});
