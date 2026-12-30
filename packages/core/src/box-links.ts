/**
 * Reporting a petty cash spend from a link, the way a float holder does in
 * Insight.
 *
 * Each box can have one link. Whoever holds the box opens it on their phone,
 * with no login, and says what they bought: the vendor, then each item with
 * how many and what one cost, the totals adding themselves up. A receipt photo
 * if they have one. Sending records it at once, with no manager's approval:
 * the server writes the spend out of the box, the box's movement and the
 * stock, the way the till's spend form does, and the books follow from the
 * spend. A report that cannot be recorded waits on To do, where a manager
 * records it through the ordinary spend form.
 *
 * The link ends in a short code, suggested as the first four letters of the
 * box's name and two numbers (barp42) and editable before it is saved. The
 * box keeps the code, so the link can be copied again, and its SHA-256, which
 * is what the server (functions/notify/src/box-links.js) finds the box by.
 * Changing the code replaces the link; the old one stops working. The server
 * checks every report against the same rules as below; a parity test holds
 * the two together.
 *
 * Pure. Imports nothing at runtime.
 */

/** The page a link opens, in the admin app. */
export const BOX_LINK_ROUTE = '/box/';

/** The link for a token, from the admin app's own address. */
export function boxLinkUrl(appUrl: string, token: string): string {
  const base = appUrl.replace(/#.*$/, '').replace(/\/+$/, '');
  return `${base}/#${BOX_LINK_ROUTE}${token}`;
}

/**
 * A link's code: what follows /box/ in the address. Short, so it can be read
 * out or typed: letters, numbers and hyphens, 4 to 40 of them, and the same
 * however it is capitalised.
 */
export const normalBoxCode = (code: string): string => String(code ?? '').trim().toLowerCase();

/** Why a code cannot be used, or null. */
export function boxCodeProblem(code: string): string | null {
  const c = normalBoxCode(code);
  if (c.length < 4) return 'At least 4 letters or numbers.';
  if (c.length > 40) return 'At most 40 letters or numbers.';
  if (!/^[a-z0-9-]+$/.test(c)) return 'Only letters, numbers and hyphens.';
  return null;
}

/**
 * The code suggested for a box: the first four letters of its name and two
 * numbers, such as barp42 for Bar petty cash. A name with fewer than four
 * letters is made up with "box". Never one already taken.
 */
export function suggestBoxCode(name: string, taken: Set<string>, random: () => number = Math.random): string {
  const letters = (String(name ?? '').toLowerCase().normalize('NFKD').replace(/[^a-z]/g, '') + 'boxx').slice(0, 4);
  for (let i = 0; i < 200; i += 1) {
    const code = `${letters}${String(Math.floor(random() * 100)).padStart(2, '0')}`;
    if (!taken.has(code)) return code;
  }
  // Every two-number ending taken: three numbers.
  for (let n = 100; n < 1000; n += 1) if (!taken.has(`${letters}${n}`)) return `${letters}${n}`;
  return `${letters}${Date.now() % 100000}`;
}

/** The token in an address the admin app was opened on, or null. */
export function tokenFromPath(path: string): string | null {
  const code = path.startsWith(BOX_LINK_ROUTE) ? path.slice(BOX_LINK_ROUTE.length).split(/[/?]/)[0] : '';
  return code ? decodeURIComponent(code) : null;
}

/** At most this many lines on one report. */
export const REPORT_MAX_LINES = 40;

/** One line as the holder typed it. Text, so a half-typed "0." is not nought. */
export interface ReportDraftLine {
  /** A stock item, or blank for something that is not on the stock list. */
  ingredientId: string;
  /** What it was, for a line with no stock item. */
  name?: string;
  qtyText: string;
  unitPriceText: string;
  /** Counted in the item's pack (a crate of 24) or in single units. */
  buyKey?: 'pack' | 'unit';
}

/** A line as it is sent and kept. Money in minor units. */
export interface BoxReportLine {
  ingredient_id: string;
  name: string;
  unit: string;
  buy_key: 'pack' | 'unit';
  qty: number;
  unit_price: number;
  total: number;
}

/** What a line comes to: how many, times what one cost, to the nearest minor unit. */
export const reportLineTotal = (qty: number, unitPrice: number): number =>
  Number.isFinite(qty) && Number.isFinite(unitPrice) ? Math.round(qty * unitPrice) : 0;

/** Money typed as text, in minor units, or null. "12.5" is 1250 with two decimals. */
export function moneyFromText(text: string, decimals = 2): number | null {
  const t = String(text ?? '').replace(/,/g, '').trim();
  if (!/^\d+(\.\d*)?$|^\.\d+$/.test(t)) return null;
  return Math.round(Number(t) * 10 ** decimals);
}

/** A quantity typed as text, or null. */
export function qtyFromText(text: string): number | null {
  const t = String(text ?? '').replace(/,/g, '').trim();
  if (!/^\d+(\.\d*)?$|^\.\d+$/.test(t)) return null;
  return Number(t);
}

/** The lines worth sending: anything with an item or a name and a quantity. */
export function reportLines(
  draft: ReportDraftLine[],
  items: { $id: string; name: string; unit?: string }[],
  decimals = 2,
): BoxReportLine[] {
  return draft
    .filter((l) => (l.ingredientId || (l.name ?? '').trim()) && (qtyFromText(l.qtyText) ?? 0) > 0)
    .map((l) => {
      const item = items.find((i) => i.$id === l.ingredientId);
      const qty = qtyFromText(l.qtyText) ?? 0;
      const unitPrice = moneyFromText(l.unitPriceText, decimals) ?? 0;
      return {
        ingredient_id: item ? item.$id : '',
        name: item ? item.name : (l.name ?? '').trim().slice(0, 120),
        unit: item?.unit ?? '',
        buy_key: l.buyKey === 'pack' ? 'pack' : 'unit',
        qty,
        unit_price: unitPrice,
        total: reportLineTotal(qty, unitPrice),
      };
    });
}

export const reportTotal = (lines: Pick<BoxReportLine, 'total'>[]): number =>
  lines.reduce((s, l) => s + (Number(l.total) || 0), 0);

export interface ReportInput {
  reportedBy?: string;
  boughtOn?: string;
  supplierId?: string;
  payee?: string;
  lines: BoxReportLine[];
}

/**
 * Why a report cannot be sent, or null. The vendor is required; the receipt
 * is not.
 */
export function reportProblem(r: ReportInput, today: string): string | null {
  if ((r.reportedBy ?? '').trim().length < 2) return 'Say who you are.';
  if (!r.supplierId && (r.payee ?? '').trim().length < 2) return 'Choose the vendor.';
  if (r.boughtOn && (!/^\d{4}-\d{2}-\d{2}$/.test(r.boughtOn) || r.boughtOn > today)) return 'The day it was bought cannot be in the future.';
  if (r.lines.length === 0) return 'Add what you bought.';
  if (r.lines.length > REPORT_MAX_LINES) return `At most ${REPORT_MAX_LINES} items on one report.`;
  for (const l of r.lines) {
    if (!l.ingredient_id && l.name.trim().length < 2) return 'Say what each item is.';
    if (!(l.qty > 0) || l.qty > 100000) return `Check how many ${l.name || 'of an item'}.`;
    if (!Number.isInteger(l.unit_price) || l.unit_price <= 0) return `Say what one ${l.name || 'item'} cost.`;
  }
  /*
    Stock and not-stock on one report would be one spend that is partly items
    and partly a sum nobody itemised, which the spend form does not keep (the
    lines win, and the rest would be lost). So a taxi goes on its own report.
  */
  const stocked = r.lines.filter((l) => l.ingredient_id).length;
  if (stocked > 0 && stocked < r.lines.length) return 'Send things that are not on the stock list on a report of their own.';
  if (new Set(r.lines.filter((l) => l.ingredient_id).map((l) => l.ingredient_id)).size < stocked) return 'Each item once: put the quantities together.';
  if (reportTotal(r.lines) <= 0) return 'The total must be more than nothing.';
  return null;
}

export type BoxReportStatus = 'waiting' | 'recorded' | 'refused';

export const REPORT_STATUS_WORDS: Record<BoxReportStatus, string> = {
  waiting: 'Waiting for a manager',
  recorded: 'Recorded',
  refused: 'Refused',
};

/** A kept report's lines, safely. */
export function readReportLines(json?: string | null): BoxReportLine[] {
  try {
    const v = JSON.parse(json || '[]');
    return Array.isArray(v) ? v.filter((l) => l && typeof l === 'object') : [];
  } catch {
    return [];
  }
}

/**
 * How the spend form fills in from a report: one line per stock item, or,
 * for a report of things not on the stock list, the amount and what they were.
 */
export function spendFillFromReport(lines: BoxReportLine[], decimals = 2): {
  lines: { ingredientId: string; qtyText: string; totalText: string; buyKey?: 'pack' | 'unit' }[];
  /** The amount, for a report with no stock items. Blank otherwise: the lines add up. */
  amountText: string;
  /** Lines that are not stock, said in the spend's note. */
  others: string[];
} {
  const toText = (minor: number) => (minor / 10 ** decimals).toFixed(decimals);
  const stock = lines.filter((l) => l.ingredient_id);
  const others = lines.filter((l) => !l.ingredient_id);
  return {
    lines: stock.map((l) => ({
      ingredientId: l.ingredient_id,
      qtyText: String(l.qty),
      totalText: toText(l.total),
      buyKey: l.buy_key,
    })),
    amountText: stock.length ? '' : toText(reportTotal(others)),
    others: others.map((l) => `${l.qty} × ${l.name} at ${toText(l.unit_price)}`),
  };
}

/** The spend's note for a recorded report: who reported it, when, and anything not itemised. */
export function reportSpendNote(r: { reportedBy?: string; boxName?: string; boughtOn?: string; note?: string; others?: string[] }): string {
  return [
    `Reported by ${r.reportedBy || 'the holder'} from the ${r.boxName || 'petty cash'} link${r.boughtOn ? `, bought ${r.boughtOn}` : ''}`,
    r.others?.length ? r.others.join('; ') : '',
    (r.note ?? '').trim(),
  ].filter(Boolean).join(' · ').slice(0, 500);
}

/** A waiting report on To do, in words. */
export function boxReportWords(r: {
  boxName?: string; vendor?: string; reportedBy?: string; boughtOn?: string; lines: BoxReportLine[]; hasReceipt: boolean;
}): { title: string; detail: string } {
  const n = r.lines.length;
  const what = n === 0 ? 'a spend' : n === 1 ? r.lines[0].name : `${n} items`;
  return {
    title: `${r.boxName || 'Petty cash'}: ${what}${r.vendor ? ` from ${r.vendor}` : ''}`,
    detail: `Reported by ${r.reportedBy || 'the holder'} from the box's link${r.boughtOn ? `, bought ${r.boughtOn}` : ''}`
      + `${r.hasReceipt ? ', with a receipt' : ', no receipt'}. `
      + 'Check it and record it: the items go on the shelf and the money comes out of the box. Or refuse it, saying why.',
  };
}

/* ------------------------------------------------ changing a sent spend */

/**
 * A change the holder asked for from their link, after sending a spend.
 *
 * Nothing moves until an admin approves it: the spend as recorded stands, and
 * the holder's page says the change is waiting. Approving corrects the spend,
 * the box, the stock and the books together (applyBoxEdit). Refusing leaves
 * everything as it was, with a reason the holder sees. Kept on the report as
 * JSON in edit_json.
 */
export interface BoxEdit {
  supplierId?: string;
  payee?: string;
  boughtOn?: string;
  note?: string;
  /** What changed and why, in the holder's words. Required. */
  reason: string;
  lines: BoxReportLine[];
  total: number;
  /** Supporting documents sent with it: file ids in the receipts bucket. */
  files: string[];
  by?: string;
  at?: string;
}

export type BoxEditStatus = 'waiting' | 'approved' | 'refused';

export const EDIT_STATUS_WORDS: Record<BoxEditStatus, string> = {
  waiting: 'Change waiting',
  approved: 'Change approved',
  refused: 'Change refused',
};

/** At most this many supporting documents on one change. */
export const EDIT_MAX_FILES = 5;

export function readBoxEdit(json?: string | null): BoxEdit | null {
  try {
    const v = JSON.parse(json || 'null');
    if (!v || typeof v !== 'object') return null;
    return {
      ...v,
      reason: String(v.reason ?? ''),
      lines: Array.isArray(v.lines) ? v.lines : [],
      total: Number(v.total) || 0,
      files: Array.isArray(v.files) ? v.files.map(String) : [],
    };
  } catch {
    return null;
  }
}

/** A kept report's supporting documents, safely. */
export function readFiles(json?: string | null): string[] {
  try {
    const v = JSON.parse(json || '[]');
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return [];
  }
}

/**
 * Why a change cannot be sent, or null: the same rules as a report, a reason,
 * and something actually changed or a document added.
 */
export function editProblem(
  e: ReportInput & { reason?: string; files?: number },
  before: { supplierId?: string; payee?: string; boughtOn?: string; note?: string; lines: BoxReportLine[] },
  today: string,
): string | null {
  const first = reportProblem(e, today);
  if (first) return first;
  if ((e.reason ?? '').trim().length < 3) return 'Say what changed, and why.';
  const same = (e.supplierId || '') === (before.supplierId || '')
    && (e.supplierId ? true : (e.payee ?? '').trim() === (before.payee ?? '').trim())
    && (e.boughtOn || '') === (before.boughtOn || '')
    && JSON.stringify(lineKey(e.lines)) === JSON.stringify(lineKey(before.lines));
  if (same && !(e.files ?? 0)) return 'Nothing has changed. Change something, or add a document.';
  return null;
}

const lineKey = (lines: BoxReportLine[]) =>
  lines.map((l) => [l.ingredient_id || l.name, l.buy_key, l.qty, l.unit_price]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));

export interface EditDiffRow {
  key: string;
  name: string;
  before?: { qty: number; buyKey: string; unitPrice: number; total: number };
  after?: { qty: number; buyKey: string; unitPrice: number; total: number };
  changed: boolean;
}

/** Item by item, what the change does: for the admin deciding it. */
export function editDiff(before: BoxReportLine[], after: BoxReportLine[]): EditDiffRow[] {
  const key = (l: BoxReportLine) => l.ingredient_id || `name:${l.name.trim().toLowerCase()}`;
  const keys = [...new Set([...before.map(key), ...after.map(key)])];
  return keys.map((k) => {
    const b = before.find((l) => key(l) === k);
    const a = after.find((l) => key(l) === k);
    const pick = (l?: BoxReportLine) => (l ? { qty: l.qty, buyKey: l.buy_key, unitPrice: l.unit_price, total: l.total } : undefined);
    const bb = pick(b);
    const aa = pick(a);
    return { key: k, name: (a ?? b)?.name ?? '', before: bb, after: aa, changed: JSON.stringify(bb) !== JSON.stringify(aa) };
  });
}

/** A waiting change on To do, in words. */
export function boxEditWords(r: {
  boxName?: string; vendor?: string; by?: string; before: number; after: number; reason: string; files: number;
  money: (minor: number) => string;
}): { title: string; detail: string } {
  return {
    title: `${r.boxName || 'Petty cash'}: change to a spend${r.vendor ? ` from ${r.vendor}` : ''}`,
    detail: `${r.by || 'The holder'} asks to change it from ${r.money(r.before)} to ${r.money(r.after)}: "${r.reason}".`
      + `${r.files ? ` ${r.files} document${r.files === 1 ? '' : 's'} attached.` : ''}`
      + ' Approving corrects the spend, the box, the stock and the books; refusing leaves it as recorded.',
  };
}
