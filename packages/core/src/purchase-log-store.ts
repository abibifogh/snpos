import { Query, listAll, listByIds } from './client';
import { purchaseEntries } from './purchase-log';
import type { PurchaseMove, PurchaseSpend, PurchaseEntry } from './purchase-log';

/**
 * Every delivery put into stock between two dates, named. The rules are in
 * purchase-log.ts.
 *
 * No limit on how far back: every delivery was written down as it arrived,
 * and choosing older dates reads older ones.
 */
export async function loadPurchaseLog(opts: { venueId: string; from: string; to: string }): Promise<PurchaseEntry[]> {
  const moves = await listAll<PurchaseMove>('stock_movements', [
    Query.equal('venue_id', opts.venueId),
    Query.equal('type', 'purchase'),
    Query.greaterThanEqual('$createdAt', opts.from),
    Query.lessThanEqual('$createdAt', opts.to),
  ]);
  const itemIds = [...new Set(moves.map((m) => m.ingredient_id))];
  const spendIds = [...new Set(moves.filter((m) => m.ref_type === 'expense' && m.ref_id).map((m) => m.ref_id as string))];
  type Named = { $id: string; name?: string; unit?: string };
  const [items, places, spends, suppliers] = await Promise.all([
    itemIds.length ? listByIds<Named>('ingredients', '$id', itemIds).catch(() => [] as Named[]) : Promise.resolve([] as Named[]),
    listAll<Named>('stock_locations', [Query.equal('venue_id', opts.venueId)]).catch(() => [] as Named[]),
    // A spend that cannot be read leaves the supplier to the note, not the delivery out.
    spendIds.length ? listByIds<PurchaseSpend>('shift_expenses', '$id', spendIds).catch(() => [] as PurchaseSpend[]) : Promise.resolve([] as PurchaseSpend[]),
    listAll<Named>('suppliers').catch(() => [] as Named[]),
  ]);
  return purchaseEntries(moves, spends, {
    item: (id) => {
      const i = items.find((x) => x.$id === id);
      return { name: i?.name || 'An item no longer on the list', unit: i?.unit || '' };
    },
    place: (id) => places.find((p) => p.$id === id)?.name || (id.startsWith('suspense_') ? 'Suspense' : id ? 'A place no longer listed' : 'Nowhere recorded'),
    supplier: (id) => suppliers.find((s) => s.$id === id)?.name,
  });
}
