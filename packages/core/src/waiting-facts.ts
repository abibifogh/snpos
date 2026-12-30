import { listAll, Query } from './client';
import { pendingCleanLogs } from './cleaning-store';
import { reviewWords } from './cleaning';
import { pendingStockRequests } from './stock-requests-store';
import { requestWords } from './stock-requests';
import { pendingBarChecks, loadLocations, replacedAmong } from './stock';
import { filedCounts, countSide, liveCount } from './bar-count';
import type { FiledCheck } from './bar-count';
import { pendingCounts, pendingShelfLines } from './consignment';
import { loadOpenShifts } from './shifts';
import { tabExposure } from './tab-store';
import { waitingList } from './waiting';
import type { WaitingItem, WaitingSpend, WaitingTabShift } from './waiting';
import type { Shift } from './shifts';
import type { StaffProfile } from './types';
import { nameBook } from './staff-words';
import { loadSellingPrices } from './staff-charges-store';
import { atSellingPrice } from './waiting-lines';
import { ordersWaiting } from './purchase-orders-store';
import { loadAllSuspense } from './suspense-store';
import { suspenseTodoWords } from './suspense';
import { waitingBoxReports, waitingBoxEdits } from './box-links-store';
import { boxReportWords, readReportLines, boxEditWords, readBoxEdit } from './box-links';
import { loadFloats } from './imprest';

/**
 * Everything waiting for somebody senior, read once.
 *
 * The rules that shape the rows are in waiting.ts and import nothing; this
 * goes and gets the rows. Shared by the Approvals page and the Today
 * dashboard, so the two cannot count differently. Each queue fails soft to
 * "nothing waiting" except the shifts, which fail loud: a list that cannot
 * see the shifts must not say nothing is waiting on them.
 */
export async function loadWaiting(venueId: string, money: (minor: number) => string): Promise<{
  items: WaitingItem[];
  /** Who, by user id and by profile id. */
  names: Map<string, string>;
  /** The pending spends by id, for the words a refusal needs. */
  spends: Map<string, WaitingSpend & { source?: string }>;
  /** The open shifts with tabs on them, by id, for the release modal. */
  tabShifts: Map<string, WaitingTabShift>;
}> {
  const [checks, shopCounts, shelfLines, pendingSpends, places, staff, kitchen, bar, craft, categories] = await Promise.all([
    pendingBarChecks(),
    pendingCounts().catch(() => []),
    pendingShelfLines().catch(() => []),
    listAll<WaitingSpend & { venue_id: string; source?: string }>('shift_expenses', [Query.equal('approval_status', 'pending')])
      .catch(() => [] as (WaitingSpend & { venue_id: string; source?: string })[]),
    loadLocations(venueId).catch(() => []),
    listAll<StaffProfile>('staff_profiles').catch(() => [] as StaffProfile[]),
    loadOpenShifts(venueId, 'kitchen'),
    loadOpenShifts(venueId, 'bar'),
    loadOpenShifts(venueId, 'craft'),
    listAll<{ key: string; name: string }>('expense_categories').catch(() => []),
  ]);
  const orders = await ordersWaiting().catch(() => []);

  const names = nameBook(staff);

  // A bar count is named by the shift it was taken on, which the rows do not carry.
  // Each count says whose shelf it was, so a kitchen count is not listed as the bar's.
  // Valued at what they sell for, not what they cost. See barReviewLines.
  const selling = await loadSellingPrices(checks.map((c) => c.ingredient_id))
    .catch(() => ({} as Record<string, { price: number }>));
  // Lines a later count of the same bottle covers are set aside, not added in.
  // See replacedLines. Fails soft: approving checks again before it applies.
  const replaced = await replacedAmong(checks).catch(() => new Map<string, FiledCheck>());
  const barCounts = filedCounts(atSellingPrice(checks, selling))
    .map((c) => ({ ...liveCount(c, replaced), side: countSide(c.lines) }));
  const shiftIds = [...new Set(barCounts.map((c) => c.shiftId).filter((id) => id && !id.startsWith('store:')))];
  const shifts = shiftIds.length > 0
    ? await listAll<Shift>('shifts', [Query.equal('$id', shiftIds)]).catch(() => [] as Shift[])
    : [];

  // The shifts that cannot close: an open shift with money on tabs.
  const all = [...kitchen, ...bar, ...craft];
  const open = [...new Set(all.map((s) => s.$id))]
    .map((id) => all.find((s) => s.$id === id) as Shift)
    .filter((s) => s.status === 'open');
  const tabShifts: WaitingTabShift[] = await Promise.all(open.map(async (s) => {
    const t = await tabExposure(s.$id, s.module ?? 'kitchen', s.venue_id ?? venueId).catch(() => ({ orders: [], value: 0 }));
    return { $id: s.$id, code: s.code, module: s.module, venue_id: s.venue_id, opened_at: s.opened_at, tabOrders: t.orders.length, tabValue: t.value };
  }));

  const items = waitingList({
    barCounts,
    shopCounts,
    shelfLines: shelfLines.map((w) => ({
      countId: w.countId,
      name: w.line.variant_label ? `${w.line.name_snapshot} · ${w.line.variant_label}` : w.line.name_snapshot,
      expected: w.line.expected,
      counted: w.line.counted,
    })),
    spends: pendingSpends,
    tabShifts,
    orders,
    shiftCodes: Object.fromEntries(shifts.map((s) => [s.$id, s.code])),
    storeNames: Object.fromEntries(places.map((p) => [p.$id, p.name])),
    categoryNames: Object.fromEntries(categories.map((c) => [c.key, c.name])),
    money,
  });

  /*
    Cleaning lists started without their required checks, or with a reading
    outside the safe range: a manager marks each one seen. See cleaning.ts.
  */
  const cleans = await pendingCleanLogs().catch(() => []);
  const cleanItems: WaitingItem[] = cleans.map((l) => {
    const w = reviewWords({ side: l.side, kind: l.kind, answers: l.answers, skipReason: l.skip_reason, deep: l.deep });
    return {
      id: `clean:${l.$id}`, kind: 'clean', title: w.title, detail: w.detail,
      by: l.by_id || undefined, at: l.finished_at || l.$createdAt || '', value: 0,
      ref: { kind: 'clean', logId: l.$id },
    };
  });

  /*
    Stock the kitchen or the bar asked for: whoever orders stock turns each
    into draft orders, or sends it back. See stock-requests.ts.
  */
  const asks = await pendingStockRequests().catch(() => []);
  const askItems: WaitingItem[] = asks.map((r) => {
    const w = requestWords(r);
    return {
      id: `stock:${r.$id}`, kind: 'stock', title: w.title, detail: w.detail,
      by: r.by_id || undefined, at: r.$createdAt || '', value: 0,
      ref: { kind: 'stock', requestId: r.$id },
    };
  });

  /*
    Suspense: a count's surplus waiting to be traced, one row per item and
    side. Whoever can set up places traces it, from the row. See suspense.ts.
  */
  const suspense = await loadAllSuspense().catch(() => []);
  const parkShifts = [...new Set(suspense.flatMap((s) => s.data.waits.map((w) => w.lastShift ?? '')).filter((id) => id && !shifts.some((x) => x.$id === id)))];
  const moreShifts = parkShifts.length
    ? await listAll<Shift>('shifts', [Query.equal('$id', parkShifts.slice(0, 100))]).catch(() => [] as Shift[])
    : [];
  const codeOf = (id?: string) => [...shifts, ...moreShifts].find((x) => x.$id === id)?.code;
  const suspenseItems: WaitingItem[] = suspense.flatMap(({ module, data }) => data.items.map((i) => {
    const wait = data.waits.find((w) => w.ingredientId === i.ingredientId);
    const place = places.find((p) => p.$id === wait?.lastPlace);
    const w = suspenseTodoWords({
      name: i.name, unit: i.unit, level: i.level, side: module, parks: wait?.parks ?? 0,
      place: place?.name, shiftCode: codeOf(wait?.lastShift),
    });
    return {
      id: `suspense:${module}:${i.ingredientId}`, kind: 'suspense' as const, title: w.title, detail: w.detail,
      by: wait?.lastBy, at: wait?.since ?? '', value: Math.round(Math.abs(i.level) * i.unitCost),
      ref: {
        kind: 'suspense' as const, module, ingredientId: i.ingredientId, name: i.name, unit: i.unit,
        level: i.level, unitCost: i.unitCost, placeId: wait?.lastPlace,
      },
    };
  }));

  /*
    Spends a box holder reported from the box's link: a manager checks each
    and records it on the spend form, or refuses it. See box-links.ts.
  */
  const boxReports = await waitingBoxReports().catch(() => []);
  const boxes = boxReports.length ? await loadFloats(venueId).catch(() => []) : [];
  const boxItems: WaitingItem[] = boxReports.map((r) => {
    const box = boxes.find((b) => b.$id === r.float_id);
    const w = boxReportWords({
      boxName: box?.name, vendor: r.payee, reportedBy: r.reported_by, boughtOn: r.bought_on,
      lines: readReportLines(r.lines), hasReceipt: !!r.receipt_file_id,
    });
    return {
      id: `box:${r.$id}`, kind: 'box_report' as const, title: w.title, detail: w.detail,
      at: r.$createdAt || '', value: r.total || 0,
      ref: { kind: 'box_report' as const, reportId: r.$id, boxId: r.float_id, module: r.module || box?.module || 'kitchen' },
    };
  });

  /*
    Changes a box holder asked for to a spend already sent: an admin approves
    each, which corrects the spend, the box, the stock and the books, or
    refuses it. Nothing moves until then. See applyBoxEdit.
  */
  const boxEdits = await waitingBoxEdits().catch(() => []);
  const editBoxes = boxEdits.length && !boxes.length ? await loadFloats(venueId).catch(() => []) : boxes;
  const editItems: WaitingItem[] = boxEdits.flatMap((r) => {
    const edit = readBoxEdit(r.edit_json);
    if (!edit) return [];
    const w = boxEditWords({
      boxName: editBoxes.find((b) => b.$id === r.float_id)?.name, vendor: r.payee, by: edit.by,
      before: r.total || 0, after: edit.total, reason: edit.reason, files: edit.files.length, money,
    });
    return [{
      id: `boxedit:${r.$id}`, kind: 'box_edit' as const, title: w.title, detail: w.detail,
      at: edit.at || r.$updatedAt || '', value: Math.abs(edit.total - (r.total || 0)),
      ref: { kind: 'box_edit' as const, reportId: r.$id },
    }];
  });

  return {
    items: [...items, ...cleanItems, ...askItems, ...suspenseItems, ...boxItems, ...editItems],
    names,
    spends: new Map(pendingSpends.map((s) => [s.$id, s])),
    tabShifts: new Map(tabShifts.map((s) => [s.$id, s])),
  };
}
