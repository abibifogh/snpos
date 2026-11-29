import { useEffect, useMemo, useState } from 'react';
import { Badge, Button, Card, Empty, Field, Input, Modal, Notice, Select, Spinner, Textarea, useToast } from '@snpos/ui';
import {
  loadSuspense, traceSuspense, ensureSuspense, loadParkCandidates, parkChosen, suspenseWords, traceProblem,
  loadLocations, openIn, purchaseLocation, dateTimeWords, loadStaffNames, nameFrom, canOpen,
} from '@snpos/core';
import type { SuspenseItem, ParkCandidate, StockLocation, Module } from '@snpos/core';
import { useSession, useMoney } from '../session';
import { humanError } from '../lib';

type Loaded = Awaited<ReturnType<typeof loadSuspense>>;
const plainQty = (n: number): string => {
  const v = Math.abs(n);
  return Number.isInteger(v) ? String(v) : v.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
};

/**
 * Stock › Suspense: a bar count's surplus, waiting to be traced.
 *
 * The bar's figure is what was counted; what it found over waits here as
 * "to trace" and does not add to what the business owns until somebody says
 * where it came from. Came from the store room moves it from there; kept as
 * found stock adds it, with a reason. Every surplus parked and every trace
 * is in the history below. See suspense.ts.
 *
 * A month's surpluses from before Suspense existed can be parked after the
 * fact, from a list that leaves out anything the store room has counted
 * since.
 */
export function SuspensePage({ module }: { module: Module }) {
  const { profile, settings, user } = useSession();
  const money = useMoney();
  const toast = useToast();
  const mayTrace = canOpen('locations', profile, settings);
  const [data, setData] = useState<Loaded | null>(null);
  const [places, setPlaces] = useState<StockLocation[]>([]);
  const [names, setNames] = useState<Map<string, string>>(new Map());
  const [error, setError] = useState<string | null>(null);
  const [tracing, setTracing] = useState<{ item: SuspenseItem; how: 'store' | 'found' | 'back' } | null>(null);
  const [parking, setParking] = useState(false);
  const userId = user?.$id ?? '';

  const load = async () => {
    setError(null);
    try {
      if (mayTrace) await ensureSuspense('main', module);
      const [d, p] = await Promise.all([loadSuspense(module), loadLocations('main')]);
      setData(d);
      setPlaces(p);
    } catch (e) {
      setError(humanError(e));
      setData({ items: [], moves: [], names: {} });
    }
  };
  useEffect(() => { void load(); loadStaffNames().then(setNames).catch(() => undefined); }, [module]); // eslint-disable-line react-hooks/exhaustive-deps

  const stores = useMemo(() => openIn(places, module), [places, module]);
  const toTrace = (data?.items ?? []).filter((i) => i.level < 0);
  const overTraced = (data?.items ?? []).filter((i) => i.level > 0);
  const value = toTrace.reduce((a, i) => a + Math.round(Math.abs(i.level) * i.unitCost), 0);
  const placeName = (id?: string) => places.find((p) => p.$id === id)?.name ?? (id?.startsWith('suspense_') ? 'Suspense' : 'a place');

  return (
    <div style={{ display: 'grid', gap: '0.8rem' }}>
      <div className="spread" style={{ alignItems: 'center' }}>
        <p className="small dim" style={{ margin: 0, maxWidth: '60ch' }}>
          A bar count that finds more than expected sets the bar to what was counted and parks the surplus here, so it
          is not counted twice. Trace each one: it came from the store room, or it is genuinely found stock.
        </p>
        {mayTrace && module === 'bar' && <Button onClick={() => setParking(true)}>Park an earlier month&rsquo;s surpluses</Button>}
      </div>
      {error && <Notice>{error}</Notice>}
      {data && toTrace.length > 0 && (
        <Notice tone="warn">
          {toTrace.length} item{toTrace.length === 1 ? '' : 's'} to trace, {money(value)} at cost. Until traced, they are
          left out of what the business owns.
        </Notice>
      )}

      <Card title="To trace" pad={false}>
        {!data ? <div className="card-pad"><Spinner /></div> : toTrace.length + overTraced.length === 0 ? (
          <Empty title="Nothing waiting">A surplus on a bar count waits here until somebody traces it.</Empty>
        ) : (
          <div className="table-wrap">
            <table className="data">
              <thead><tr><th>Item</th><th className="num">Waiting</th><th className="num">At cost</th><th /></tr></thead>
              <tbody>
                {[...toTrace, ...overTraced].map((i) => (
                  <tr key={i.ingredientId}>
                    <td><b>{i.name}</b></td>
                    <td className="num">
                      <Badge tone={i.level < 0 ? 'warn' : 'default'}>{suspenseWords(i.level, i.unit)}</Badge>
                    </td>
                    <td className="num dim">{money(Math.round(Math.abs(i.level) * i.unitCost))}</td>
                    <td className="num">
                      {mayTrace && i.level < 0 && (
                        <div className="row row-wrap" style={{ gap: '0.35rem', justifyContent: 'flex-end' }}>
                          <Button size="sm" variant="primary" onClick={() => setTracing({ item: i, how: 'store' })}>Came from the store room</Button>
                          <Button size="sm" onClick={() => setTracing({ item: i, how: 'found' })}>Keep as found stock</Button>
                        </div>
                      )}
                      {mayTrace && i.level > 0 && (
                        <Button size="sm" onClick={() => setTracing({ item: i, how: 'back' })}>Send back to the store room</Button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Card title="History" pad={false}>
        {!data ? <div className="card-pad"><Spinner /></div> : data.moves.length === 0 ? (
          <Empty title="Nothing yet">Every surplus parked here and every trace shows here.</Empty>
        ) : (
          <div className="table-wrap" style={{ maxHeight: '26rem', overflowY: 'auto' }}>
            <table className="data">
              <thead><tr><th>When</th><th>Item</th><th>What</th><th className="num">Change</th><th>By</th></tr></thead>
              <tbody>
                {data.moves.map((m) => {
                  const n = data.names[m.ingredient_id];
                  const what = m.type === 'transfer'
                    ? (m.qty_delta > 0 ? `Traced: came from ${placeName(m.to_location_id)}` : `Sent back to ${placeName(m.to_location_id)}`)
                    : m.type === 'adjustment' ? (m.note || 'Kept as found stock')
                      : m.ref_type === 'count_surplus_undo' ? 'The count was taken back'
                        : m.note || 'Surplus on the bar count';
                  return (
                    <tr key={m.$id}>
                      <td className="small">{dateTimeWords(m.$createdAt)}</td>
                      <td><b>{n?.name ?? 'An item'}</b></td>
                      <td className="small">{what}</td>
                      <td className="num">{m.qty_delta > 0 ? '+' : '−'}{plainQty(m.qty_delta)} <span className="dim small">{n?.unit ?? ''}</span></td>
                      <td className="small">{m.created_by ? nameFrom(names, m.created_by) : '—'}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {tracing && (
        <TraceModal
          item={tracing.item}
          how={tracing.how}
          stores={stores}
          defaultStore={purchaseLocation(stores, module)?.$id ?? ''}
          onClose={() => setTracing(null)}
          onSave={async (qty, storeId, note) => {
            await traceSuspense({
              venueId: 'main', module, ingredientId: tracing.item.ingredientId, name: tracing.item.name, unit: tracing.item.unit,
              qty, waiting: tracing.item.level, how: tracing.how, storeId, note, userId,
            });
            setTracing(null);
            toast(tracing.how === 'store'
              ? `Traced: ${plainQty(qty)} ${tracing.item.name} moved from the store room. The total did not change.`
              : tracing.how === 'found' ? `Kept ${plainQty(qty)} ${tracing.item.name} as found stock.` : 'Sent back to the store room.');
            await load();
          }}
        />
      )}
      {parking && <ParkMonthModal userId={userId} onClose={() => setParking(false)} onDone={async () => { setParking(false); await load(); }} />}
    </div>
  );
}

function TraceModal({ item, how, stores, defaultStore, onClose, onSave }: {
  item: SuspenseItem;
  how: 'store' | 'found' | 'back';
  stores: StockLocation[];
  defaultStore: string;
  onClose: () => void;
  onSave: (qty: number, storeId: string, note: string) => Promise<void>;
}) {
  const [qtyText, setQtyText] = useState(plainQty(item.level));
  const [storeId, setStoreId] = useState(defaultStore);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const qty = Number(qtyText);
  const problem = traceProblem({ qty, waiting: item.level, how, storeId, note });
  return (
    <Modal
      title={how === 'store' ? `${item.name}: came from the store room` : how === 'found' ? `${item.name}: keep as found stock` : `${item.name}: send back`}
      onClose={onClose}
      footer={(
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button
            variant="primary"
            loading={busy}
            disabled={!!problem}
            onClick={async () => {
              setBusy(true);
              setError(null);
              try { await onSave(qty, storeId, note); } catch (e) { setError(humanError(e)); } finally { setBusy(false); }
            }}
          >
            {how === 'found' ? 'Keep it' : 'Move it'}
          </Button>
        </>
      )}
    >
      <p className="small dim" style={{ marginTop: 0 }}>
        {how === 'store'
          ? 'Recorded as the move nobody wrote down: the store room comes down by this much and Suspense clears. What the business owns does not change.'
          : how === 'found'
            ? 'Kept as stock nobody paid for in the system, such as a delivery that was never received in. What the business owns goes up by this much.'
            : 'More was traced than was found. This puts the difference back on the store room.'}
      </p>
      <div className="grid-2">
        <Field label={`How much (${suspenseWords(item.level, item.unit)})`}>
          <Input inputMode="decimal" value={qtyText} onChange={(e) => setQtyText(e.target.value)} autoFocus />
        </Field>
        {how !== 'found' && (
          <Field label="Store room">
            <Select value={storeId} onChange={(e) => setStoreId(e.target.value)}>
              <option value="">Choose…</option>
              {stores.map((s) => <option key={s.$id} value={s.$id}>{s.name}</option>)}
            </Select>
          </Field>
        )}
      </div>
      <Field label={how === 'found' ? 'Why it is kept' : 'Note'} hint={how === 'found' ? 'Kept with the record.' : 'Optional.'}>
        <Textarea rows={2} value={note} onChange={(e) => setNote(e.target.value)} />
      </Field>
      {problem && (qtyText || note) && <p className="small dim">{problem}</p>}
      {error && <Notice>{error}</Notice>}
    </Modal>
  );
}

const monthWindow = (month: string) => {
  const [y, m] = month.split('-').map(Number);
  return {
    from: new Date(y, (m ?? 1) - 1, 1, 0, 0, 0).toISOString(),
    to: new Date(y, m ?? 1, 0, 23, 59, 59, 999).toISOString(),
  };
};

/**
 * Park an earlier month's surpluses after the fact. A preview first: every
 * surplus on the bar's shift counts that month not parked yet, ticked,
 * except where the store room was counted for that item afterwards (its
 * figure is already right, and parking would take the bottles off twice).
 * Safe to run twice.
 */
function ParkMonthModal({ userId, onClose, onDone }: { userId: string; onClose: () => void; onDone: () => Promise<void> }) {
  const toast = useToast();
  const [month, setMonth] = useState('2026-11');
  const [rows, setRows] = useState<ParkCandidate[] | null>(null);
  const [names, setNames] = useState<Record<string, { name: string; unit: string }>>({});
  const [codes, setCodes] = useState<Record<string, string>>({});
  const [people, setPeople] = useState<Map<string, string>>(new Map());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => { loadStaffNames().then(setPeople).catch(() => undefined); }, []);
  useEffect(() => {
    if (!/^\d{4}-\d{2}$/.test(month)) return;
    let live = true;
    setRows(null);
    setError(null);
    loadParkCandidates('main', monthWindow(month))
      .then((r) => { if (live) { setRows(r.candidates); setNames(r.names); setCodes(r.shiftCodes); } })
      .catch((e) => { if (live) { setError(humanError(e)); setRows([]); } });
    return () => { live = false; };
  }, [month]);

  const chosen = (rows ?? []).filter((r) => r.include);
  const label = /^\d{4}-\d{2}$/.test(month)
    ? new Date(`${month}-15T12:00:00`).toLocaleDateString([], { month: 'long', year: 'numeric' }) : 'that month';

  return (
    <Modal
      title="Park an earlier month's surpluses"
      onClose={onClose}
      wide
      footer={(
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button
            variant="primary"
            loading={busy}
            disabled={chosen.length === 0}
            onClick={async () => {
              setBusy(true);
              setError(null);
              try {
                const { parked, failed } = await parkChosen('main', chosen, userId);
                toast(`${parked} surplus${parked === 1 ? '' : 'es'} from ${label} parked in Suspense${failed ? `; ${failed} did not save, try again` : ''}.`);
                await onDone();
              } catch (e) {
                setError(humanError(e));
              } finally {
                setBusy(false);
              }
            }}
          >
            Park {chosen.length} in Suspense
          </Button>
        </>
      )}
    >
      <p className="small dim" style={{ marginTop: 0 }}>
        Every surplus the bar&rsquo;s shift counts found that month, not parked yet. The bar&rsquo;s figures stay as they
        were counted; the surplus comes off what the business owns until it is traced. Charges already raised do not
        change. Safe to run twice: anything already parked is left out.
      </p>
      <Field label="Month"><Input type="month" value={month} onChange={(e) => setMonth(e.target.value)} style={{ maxWidth: '12rem' }} /></Field>
      {error && <Notice>{error}</Notice>}
      {!rows ? <Spinner /> : rows.length === 0 ? (
        <p className="dim">No surpluses to park in {label}.</p>
      ) : (
        <div className="table-wrap" style={{ maxHeight: '24rem', overflowY: 'auto' }}>
          <table className="data">
            <thead><tr><th /><th>Counted</th><th>Shift</th><th>Item</th><th className="num">Over</th><th>By</th></tr></thead>
            <tbody>
              {rows.map((r, i) => (
                <tr key={r.checkId} style={r.include ? undefined : { opacity: 0.65 }}>
                  <td>
                    <input
                      type="checkbox"
                      aria-label="Park this one"
                      checked={r.include}
                      onChange={(e) => setRows((all) => (all ?? []).map((x, j) => (j === i ? { ...x, include: e.target.checked } : x)))}
                    />
                  </td>
                  <td className="small">{dateTimeWords(r.at)}<div className="dim">{r.phase === 'open' ? 'Start of shift' : 'End of shift'}</div></td>
                  <td className="small">{codes[r.shiftId] ?? 'A shift'}</td>
                  <td>
                    <b>{names[r.ingredientId]?.name ?? 'An item'}</b>
                    {r.storeCountedAt && (
                      <div className="small dim">Left out: the store room was counted for this on {dateTimeWords(r.storeCountedAt)}, so its figure is already right.</div>
                    )}
                  </td>
                  <td className="num">{plainQty(r.qty)} <span className="dim small">{names[r.ingredientId]?.unit ?? ''}</span></td>
                  <td className="small">{r.by ? nameFrom(people, r.by) : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Modal>
  );
}
