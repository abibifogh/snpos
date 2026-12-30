/** A petty cash box's link: the holder's report, on the page and on the server. Made-up names. */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  reportLines, reportTotal, reportProblem, reportLineTotal, spendFillFromReport, reportSpendNote, boxLinkUrl,
  tokenFromPath, boxReportWords, moneyFromText, suggestBoxCode, boxCodeProblem, normalBoxCode,
  editProblem, editDiff, readBoxEdit, boxEditWords,
} from '../box-links.ts';
import type { BoxReportLine } from '../box-links.ts';
import { reportProblem as serverProblem, lineTotal as serverLineTotal, hashToken, editProblem as serverEditProblem } from '../../../../functions/notify/src/box-links.js';
import { createHash } from 'node:crypto';

const items = [
  { $id: 'tonic', name: 'Tonic water', unit: 'bottle' },
  { $id: 'lime', name: 'Limes', unit: 'each' },
];

test('lines from what was typed: totals work themselves out', () => {
  const lines = reportLines([
    { ingredientId: 'tonic', qtyText: '2', unitPriceText: '96', buyKey: 'pack' },
    { ingredientId: 'lime', qtyText: '10', unitPriceText: '1.50' },
    { ingredientId: '', qtyText: '', unitPriceText: '' },
  ], items, 2);
  assert.deepEqual(lines.map((l) => [l.name, l.buy_key, l.qty, l.unit_price, l.total]), [
    ['Tonic water', 'pack', 2, 9600, 19200],
    ['Limes', 'unit', 10, 150, 1500],
  ]);
  assert.equal(reportTotal(lines), 20700);
  assert.equal(moneyFromText('1,250.5'), 125050);
  assert.equal(moneyFromText('abc'), null);
});

const good: BoxReportLine[] = [{ ingredient_id: 'tonic', name: 'Tonic water', unit: 'bottle', buy_key: 'unit', qty: 2, unit_price: 100, total: 200 }];
const taxi: BoxReportLine = { ingredient_id: '', name: 'Taxi', unit: '', buy_key: 'unit', qty: 1, unit_price: 500, total: 500 };

test('the vendor is required, the receipt is not, and the page agrees with the server', () => {
  const cases: [Parameters<typeof reportProblem>[0], RegExp | null][] = [
    [{ reportedBy: 'Esi', supplierId: 's1', lines: good }, null],
    [{ reportedBy: 'Esi', payee: 'Makola market', lines: good }, null],
    [{ reportedBy: 'Esi', lines: good }, /vendor/],
    [{ reportedBy: '', supplierId: 's1', lines: good }, /who you are/],
    [{ reportedBy: 'Esi', supplierId: 's1', lines: [] }, /what you bought/],
    [{ reportedBy: 'Esi', supplierId: 's1', lines: [{ ...good[0], unit_price: 0, total: 0 }] }, /cost/],
    [{ reportedBy: 'Esi', supplierId: 's1', lines: [...good, taxi] }, /report of their own/],
    [{ reportedBy: 'Esi', supplierId: 's1', lines: [taxi] }, null],
    [{ reportedBy: 'Esi', supplierId: 's1', lines: [...good, ...good] }, /Each item once/],
    [{ reportedBy: 'Esi', supplierId: 's1', boughtOn: '2026-12-09', lines: good }, /future/],
  ];
  for (const [input, want] of cases) {
    const page = reportProblem(input, '2026-12-08');
    const server = serverProblem(input, '2026-12-08');
    if (want) assert.match(page ?? '', want); else assert.equal(page, null);
    assert.equal(server, page, 'the server says what the page says');
  }
  assert.equal(reportLineTotal(3, 333.4), serverLineTotal(3, 333.4));
});

test('recorded: the spend form fills in from the report', () => {
  const fill = spendFillFromReport([{ ...good[0], buy_key: 'pack', total: 19200, qty: 2 }], 2);
  assert.deepEqual(fill.lines, [{ ingredientId: 'tonic', qtyText: '2', totalText: '192.00', buyKey: 'pack' }]);
  assert.equal(fill.amountText, '', 'the lines add up on the form');
  const others = spendFillFromReport([taxi], 2);
  assert.deepEqual([others.lines, others.amountText, others.others], [[], '5.00', ['1 × Taxi at 5.00']]);
  assert.match(reportSpendNote({ reportedBy: 'Esi', boxName: 'Bar petty cash', boughtOn: '2026-12-01', others: others.others }),
    /^Reported by Esi from the Bar petty cash link, bought 2026-12-01 · 1 × Taxi at 5.00$/);
});

test('the link, and finding the token in it again', () => {
  const url = boxLinkUrl('https://pos.example.test/admin/#/imprest', 'abc_DEF-123');
  assert.equal(url, 'https://pos.example.test/admin/#/box/abc_DEF-123');
  assert.equal(tokenFromPath('/box/abc_DEF-123'), 'abc_DEF-123');
  assert.equal(tokenFromPath('/imprest'), null);
  const w = boxReportWords({ boxName: 'Bar petty cash', vendor: 'A Drinks Depot', reportedBy: 'Esi', lines: good, hasReceipt: false });
  assert.equal(w.title, 'Bar petty cash: Tonic water from A Drinks Depot');
  assert.match(w.detail, /no receipt/);
});

test('a short link: four letters of the name and two numbers, editable, never one already taken', () => {
  const rolling = (...r: number[]) => { let k = 0; return () => r[k++ % r.length]; };
  assert.equal(suggestBoxCode('Bar petty cash', new Set(), rolling(0.42)), 'barp42');
  assert.equal(suggestBoxCode('Bar petty cash', new Set(['barp42']), rolling(0.42, 0.07)), 'barp07', 'a taken one is rolled again');
  assert.equal(suggestBoxCode('Kō', new Set(), () => 0.05), 'kobo05', 'a short name is made up with "box"');
  assert.equal(boxCodeProblem('barp42'), null);
  assert.equal(boxCodeProblem('Bar-P42'), null, 'capitals and hyphens are fine');
  assert.match(boxCodeProblem('bp4') ?? '', /At least 4/);
  assert.match(boxCodeProblem('bar p42') ?? '', /letters, numbers and hyphens/);
  assert.equal(normalBoxCode(' BarP42 '), 'barp42');
  assert.equal(tokenFromPath('/box/BarP42'), 'BarP42');
  // The page hashes the code the way the server does: however it was typed.
  const pageHash = createHash('sha256').update(normalBoxCode('BarP42')).digest('hex');
  assert.equal(hashToken('BarP42'), pageHash);
  assert.equal(hashToken(' barp42'), pageHash);
});

test('a change: the page and the server agree on what can be sent', () => {
  const before = { supplierId: 's1', boughtOn: '2026-12-01', lines: good };
  const cases: [Parameters<typeof editProblem>[0], RegExp | null][] = [
    [{ reportedBy: 'Esi', supplierId: 's1', boughtOn: '2026-12-01', lines: good, reason: 'Wrong price', files: 0 }, /Nothing has changed/],
    [{ reportedBy: 'Esi', supplierId: 's1', boughtOn: '2026-12-01', lines: good, reason: 'Adding the receipt', files: 1 }, null],
    [{ reportedBy: 'Esi', supplierId: 's1', boughtOn: '2026-12-01', lines: [{ ...good[0], qty: 3, total: 300 }], reason: 'Three, not two' }, null],
    [{ reportedBy: 'Esi', supplierId: 's1', boughtOn: '2026-12-01', lines: [{ ...good[0], qty: 3, total: 300 }], reason: '' }, /what changed/],
    [{ reportedBy: 'Esi', payee: 'Makola', boughtOn: '2026-12-01', lines: good, reason: 'Another vendor' }, null],
    [{ reportedBy: 'Esi', lines: good, reason: 'No vendor' }, /vendor/],
  ];
  for (const [input, want] of cases) {
    const page = editProblem(input, before, '2026-12-08');
    if (want) assert.match(page ?? '', want); else assert.equal(page, null);
    assert.equal(serverEditProblem(input, before, '2026-12-08'), page);
  }
});

test('a change, item by item, for whoever decides it', () => {
  const lime: BoxReportLine = { ingredient_id: 'lime', name: 'Limes', unit: 'each', buy_key: 'unit', qty: 10, unit_price: 150, total: 1500 };
  const rows = editDiff([good[0], lime], [{ ...lime, qty: 8, total: 1200 }, taxi]);
  assert.deepEqual(rows.map((r) => [r.name, !!r.before, !!r.after, r.changed]), [
    ['Tonic water', true, false, true], ['Limes', true, true, true], ['Taxi', false, true, true],
  ]);
  assert.equal(readBoxEdit('{"reason":"x","lines":[],"total":"500"}')?.total, 500);
  assert.equal(readBoxEdit('not json'), null);
  const w = boxEditWords({ boxName: 'Bar petty cash', vendor: 'Mall', by: 'Esi', before: 45600, after: 50000, reason: 'Wrong total', files: 2, money: (n) => `GH₵${(n / 100).toFixed(2)}` });
  assert.equal(w.title, 'Bar petty cash: change to a spend from Mall');
  assert.match(w.detail, /from GH₵456.00 to GH₵500.00: "Wrong total". 2 documents attached./);
});
