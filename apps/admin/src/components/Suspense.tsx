import { useEffect, useMemo, useState } from 'react';
import { Badge, Button, Card, Empty, Field, Input, Modal, Notice, Select, Spinner, Textarea, useToast } from '@snpos/ui';
import {
  loadSuspense, traceSuspense, ensureSuspense, loadParkCandidates, parkChosen, suspenseWords, traceProblem, lastMonthKey,
  loadLocations, openIn, purchaseLocation, saleLocation, dateTimeWords, loadStaffNames, nameFrom, canOpen,
} from '@snpos/core';
import type { SuspenseItem, ParkCandidate, StockLocation, Module, TraceHow } from '@snpos/core';
import { useSession, useMoney } from '../session';
import { humanError } from '../lib';

type Loaded = Awaited<ReturnType<typeof loadSuspense>>;
const plainQty = (n: number): string => {
  const v = Math.abs(n);
  return Number.isInteger(v) ? String(v) : v.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
};

/**
 * Where a surplus most likely came from: the other end of the side from the
 * place that counted it. Found on the bar, the store room; found in a store
 * room, the bar. Somebody choosing can pick any place.
 */
export function likelyFrom(places: StockLocation[], module: string, countedAt?: string): string {
  const mine = openIn(places, module);
  const counted = mine.find((p) => p.$id === countedAt);
  const store = purchaseLocation(mine, module);
  const counter = saleLocation(mine, module);
  if (counted && counted.kind === 'store') return (counter && counter.$id !== counted.$id ? counter : mine.find((p) => p.$id !== counted.$id))?.$id ?? '';
  return store?.$id ?? mine.find((p) => p.$id !== countedAt)?.$id ?? '';
}

/**
 * Stock › Suspense: every count's surplus, waiting to be traced.
 *
 * The counted place's figure is what was counted; what it found over waits
 * here as "to trace" and does not add to what the business owns until
 * somebody says where it came from. Came from another place moves it from
 * there; kept as found stock adds it, with a reason; already counted off
 * keeps it where a later count of that place took it off already. Every
 * surplus parked and every trace is in the history below. Each waiting item
 * is on To do as well. See suspense.ts.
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
  const [tracing, setTracing] = useState<{ item: SuspenseItem; how: TraceHow } | null>(null);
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
      setData({ items: [], moves: [], names: {}, waits: [] });
    }
  };
  useEffect(() => { void load(); loadStaffNames().then(setNames).catch(() => undefined); }, [module]); // eslint-disable-line react-hooks/exhaustive-deps

  const toTrace = (data?.items ?? []).filter((i) => i.level < 0);
  const overTraced = (data?.items ?? []).filter((i) => i.level > 0);
  const value = toTrace.reduce((a, i) => a + Math.round(Math.abs(i.level) * i.unitCost), 0);
  const placeName = (id?: string) => places.find((p) => p.$id === id)?.name ?? (id?.startsWith('suspense_') ? 'Suspense' : 'a place');

  return (
    <div style={{ display: 'grid', gap: '0.8rem' }}>
      <div className="spread" style={{ alignItems: 'center' }}>
        <p className="small dim" style={{ margin: 0, maxWidth: '60ch' }}>
          A count that finds more than expected, on the {module === 'kitchen' ? 'kitchen' : 'bar'} or in a store room, sets
          that place to what was counted and parks the surplus here, so it is not counted twice. Trace each one: where it
          came from, or genuinely found stock. Each one waiting is on To do too.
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
          <Empty title="Nothing waiting">A surplus on any count waits here until somebody traces it.</Empty>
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
                      {mayTrace && (
                        <Button size="sm" variant={i.level < 0 ? 'primary' : 'default'} onClick={() => setTracing({ item: i, how: i.level < 0 ? 'store' : 'back' })}>
                          {i.level < 0 ? 'Trace it' : 'Send it back'}
                        </Button>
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
                        : m.note || 'Surplus on a count';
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
          module={module}
          item={tracing.item}
          how={tracing.how}
          places={places}
          countedAt={data?.waits.find((w) => w.ingredientId === tracing.item.ingredientId)?.lastPlace}
          userId={userId}
          onClose={() => setTracing(null)}
          onDone={async (words) => { setTracing(null); toast(words); await load(); }}
        />
      )}
      {parking && <ParkMonthModal userId={userId} onClose={() => setParking(false)} onDone={async () => { setParking(false); await load(); }} />}
    </div>
  );
}

const HOW_WORDS: Record<Exclude<TraceHow, 'back'>, { label: string; help: string }> = {
  store: {
    label: 'It came from another place',
    help: 'Recorded as the move nobody wrote down: that place comes down by this much and Suspense clears. What the business owns does not change.',
  },
  counted: {
    label: 'A later count there already took it off',
    help: 'That place was counted after and came up short by these, so its figure is already right. Suspense clears and the total goes back up to what is really there.',
  },
  found: {
    label: 'Keep it as found stock',
    help: 'Stock nobody paid for in the system, such as a delivery that was never received in. What the business owns goes up by this much.',
  },
};

/**
 * Trace one item: where it came from, or found stock, or already counted off.
 * The same window from Stock › Suspense and from To do.
 */
export function TraceModal({ module, item, how: start, places, countedAt, userId, onClose, onDone }: {
  module: string;
  item: SuspenseItem;
  how: TraceHow;
  places: StockLocation[];
  /** The place whose count found it, to suggest where it came from. */
  countedAt?: string;
  userId: string;
  onClose: () => void;
  onDone: (words: string) => Promise<void> | void;
}) {
  const [how, setHow] = useState<TraceHow>(start);
  const [qtyText, setQtyText] = useState(plainQty(item.level));
  const choices = useMemo(() => openIn(places, module), [places, module]);
  const [storeId, setStoreId] = useState(() => (start === 'back'
    ? purchaseLocation(choices, module)?.$id ?? '' : likelyFrom(places, module, countedAt)));
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const qty = Number(qtyText);
  const problem = traceProblem({ qty, waiting: item.level, how, storeId, note });
  const placeName = choices.find((p) => p.$id === storeId)?.name ?? 'that place';
  const counted = places.find((p) => p.$id === countedAt)?.name;
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await traceSuspense({
        venueId: 'main', module, ingredientId: item.ingredientId, name: item.name, unit: item.unit,
        qty, waiting: item.level, how, storeId, storeName: placeName, note, userId,
      });
      await onDone(how === 'store'
        ? `Traced: ${plainQty(qty)} ${item.name} moved from ${placeName}. The total did not change.`
        : how === 'counted' ? `Traced: ${plainQty(qty)} ${item.name} was already counted off ${placeName}.`
          : how === 'found' ? `Kept ${plainQty(qty)} ${item.name} as found stock.` : `Sent back to ${placeName}.`);
    } catch (e) {
      setError(humanError(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      title={how === 'back' ? `${item.name}: send back` : `Trace ${item.name}`}
      onClose={onClose}
      footer={(
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" loading={busy} disabled={!!problem} onClick={() => void save()}>
            {how === 'found' || how === 'counted' ? 'Record it' : 'Move it'}
          </Button>
        </>
      )}
    >
      {how === 'back' ? (
        <p className="small dim" style={{ marginTop: 0 }}>More was traced than was found. This puts the difference back where it came from.</p>
      ) : (
        <>
          <p className="small dim" style={{ marginTop: 0 }}>
            {suspenseWords(item.level, item.unit)}{counted ? `, found over on the ${counted} count` : ''}. Where did it come from?
          </p>
          <div role="radiogroup" style={{ display: 'grid', gap: '0.35rem', marginBottom: '0.6rem' }}>
            {(Object.keys(HOW_WORDS) as Exclude<TraceHow, 'back'>[]).map((k) => (
              <label key={k} className="row" style={{ gap: '0.5rem', alignItems: 'flex-start', cursor: 'pointer' }}>
                <input type="radio" name="how" checked={how === k} onChange={() => setHow(k)} style={{ marginTop: '0.2rem' }} />
                <span>
                  <b>{HOW_WORDS[k].label}</b>
                  {how === k && <span className="small dim" style={{ display: 'block' }}>{HOW_WORDS[k].help}</span>}
                </span>
              </label>
            ))}
          </div>
        </>
      )}
      <div className="grid-2">
        <Field label={`How much (${suspenseWords(item.level, item.unit)})`}>
          <Input inputMode="decimal" value={qtyText} onChange={(e) => setQtyText(e.target.value)} autoFocus />
        </Field>
        {how !== 'found' && (
          <Field label={how === 'back' ? 'Back to' : how === 'counted' ? 'Counted at' : 'From'}>
            <Select value={storeId} onChange={(e) => setStoreId(e.target.value)}>
              <option value="">Choose…</option>
              {choices.map((s) => <option key={s.$id} value={s.$id}>{s.name}</option>)}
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
  const [month, setMonth] = useState(() => lastMonthKey());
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
