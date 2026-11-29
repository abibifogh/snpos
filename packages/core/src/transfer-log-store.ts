import { Query, listAll, listByIds } from './client';
import { transferEntries } from './transfer-log';
import type { TransferMove, TransferEntry } from './transfer-log';

/**
 * Every transfer between two dates, named. The rules are in transfer-log.ts.
 *
 * Read for the dates asked for, with no limit on how far back: every transfer
 * ever made was written down as it happened, and choosing older dates reads
 * older ones.
 */
export async function loadTransferLog(opts: { venueId: string; from: string; to: string }): Promise<TransferEntry[]> {
  const moves = await listAll<TransferMove>('stock_movements', [
    Query.equal('venue_id', opts.venueId),
    Query.equal('type', 'transfer'),
    Query.greaterThanEqual('$createdAt', opts.from),
    Query.lessThanEqual('$createdAt', opts.to),
  ]);
  const ids = [...new Set(moves.map((m) => m.ingredient_id))];
  type Named = { $id: string; name?: string; unit?: string };
  const [items, places] = await Promise.all([
    ids.length ? listByIds<Named>('ingredients', '$id', ids).catch(() => [] as Named[]) : Promise.resolve([] as Named[]),
    listAll<Named>('stock_locations', [Query.equal('venue_id', opts.venueId)]).catch(() => [] as Named[]),
  ]);
  return transferEntries(moves, {
    item: (id) => {
      const i = items.find((x) => x.$id === id);
      return { name: i?.name || 'An item no longer on the list', unit: i?.unit || '' };
    },
    place: (id) => places.find((p) => p.$id === id)?.name || (id.startsWith('suspense_') ? 'Suspense' : id ? 'A place no longer listed' : 'Nowhere recorded'),
  });
}
