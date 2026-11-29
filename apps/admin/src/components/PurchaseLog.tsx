import { useEffect, useMemo, useState } from 'react';
import { Button, Card, Empty, Field, Input, Notice, Select, Spinner } from '@snpos/ui';
import {
  loadPurchaseLog, filterPurchases, purchaseTotals, purchasesCsv, downloadCsv, dateTimeWords,
  loadStaffNames, nameFrom, deductionPeriod, loadLocations,
} from '@snpos/core';
import type { PurchaseEntry, StockLocation, Module } from '@snpos/core';
import { useSession, useMoney } from '../session';
import { humanError } from '../lib';

type Quick = 'week' | 'lastweek' | 'month' | 'lastmonth' | 'custom';
const QUICK: { key: Exclude<Quick, 'custom'>; label: string }[] = [
  { key: 'week', label: 'This week' },
  { key: 'lastweek', label: 'Last week' },
  { key: 'month', label: 'This month' },
  { key: 'lastmonth', label: 'Last month' },
];
const dayInput = (d: Date): string =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const plainQty = (n: number): string =>
  Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');

/**
 * Stock › Purchases: every delivery put into stock on this side of the
 * business, for any days. What came in, how much, at what price, from which
 * supplier, which place it was put down in and who received it, with totals
 * per product and per supplier. Read only: deliveries are taken in with
 * Receive stock. See purchase-log.ts.
 */
export function PurchaseLog({ module, item: forItem }: { module: Module; item?: string }) {
  const { settings } = useSession();
  const money = useMoney();
  // Opened on one product, the last year: its history is the point, not this month's.
  const [quick, setQuick] = useState<Quick>(forItem ? 'custom' : 'month');
  const [from, setFrom] = useState(() => dayInput(forItem
    ? new Date(new Date().getFullYear() - 1, new Date().getMonth(), new Date().getDate())
    : deductionPeriod('month').from));
  const [to, setTo] = useState(() => dayInput(forItem ? new Date() : deductionPeriod('month').to));
  const [item, setItem] = useState(forItem ?? '');
  const [supplier, setSupplier] = useState('');
  const [place, setPlace] = useState('');
  const [by, setBy] = useState('');
  const [view, setView] = useState<'lines' | 'products' | 'suppliers'>('lines');
  const [rows, setRows] = useState<PurchaseEntry[] | null>(null);
  const [places, setPlaces] = useState<StockLocation[]>([]);
  const [names, setNames] = useState<Map<string, string>>(new Map());
  const [error, setError] = useState<string | null>(null);

  const window = useMemo(() => ({
    from: new Date(`${from}T00:00:00`).toISOString(),
    to: new Date(`${to}T23:59:59.999`).toISOString(),
  }), [from, to]);
  const problem = !from || !to ? 'Choose both days.' : from > to ? 'The first day is after the last.' : null;

  useEffect(() => {
    loadStaffNames().then(setNames).catch(() => undefined);
    loadLocations('main').then((p) => setPlaces(p.filter((l) => (l.module ?? 'kitchen') === module))).catch(() => undefined);
  }, [module]);
  useEffect(() => {
    if (problem) return;
    let live = true;
    setRows(null);
    setError(null);
    loadPurchaseLog({ venueId: 'main', ...window })
      .then((r) => { if (live) setRows(r); })
      .catch((e) => { if (live) { setError(humanError(e)); setRows([]); } });
    return () => { live = false; };
  }, [window.from, window.to]); // eslint-disable-line react-hooks/exhaustive-deps

  const pick = (q: Exclude<Quick, 'custom'>) => {
    const p = deductionPeriod(q);
    setQuick(q);
    setFrom(dayInput(p.from));
    setTo(dayInput(p.to));
  };

  // This side's deliveries: put down in one of its places, or with no place
  // recorded at all (a side with no places set up).
  const mineIds = new Set(places.map((p) => p.$id));
  const sideRows = useMemo(() => (rows ?? []).filter((e) => !e.placeId || mineIds.has(e.placeId)),
    [rows, places]); // eslint-disable-line react-hooks/exhaustive-deps
  const shown = filterPurchases(sideRows, { ...window, item, supplier, place, by });
  const totals = purchaseTotals(shown);
  const itemsSeen = useMemo(() => {
    const m = new Map<string, string>();
    for (const e of sideRows) m.set(e.ingredientId, e.item);
    return [...m.entries()].sort((a, b) => a[1].localeCompare(b[1]));
  }, [sideRows]);
  const suppliersSeen = useMemo(() => [...new Set(sideRows.map((e) => e.supplier))].sort(), [sideRows]);
  const peopleSeen = useMemo(() => {
    const ids = [...new Set(sideRows.map((e) => e.by).filter((x): x is string => !!x))];
    return ids.map((id) => [id, nameFrom(names, id)] as const).sort((a, b) => a[1].localeCompare(b[1]));
  }, [sideRows, names]);
  const nameOf = (id?: string) => (id ? nameFrom(names, id) : '—');

  return (
    <div style={{ display: 'grid', gap: '0.8rem' }}>
      <div className="row row-wrap" style={{ gap: '0.5rem', alignItems: 'flex-end' }}>
        <div className="row row-wrap" style={{ gap: '0.35rem' }} role="group" aria-label="Which days">
          {QUICK.map((q) => (
            <Button key={q.key} size="sm" variant={quick === q.key ? 'primary' : 'default'} aria-pressed={quick === q.key} onClick={() => pick(q.key)}>
              {q.label}
            </Button>
          ))}
        </div>
        <Field label="From"><Input type="date" value={from} onChange={(e) => { setFrom(e.target.value); setQuick('custom'); }} /></Field>
        <Field label="To"><Input type="date" value={to} onChange={(e) => { setTo(e.target.value); setQuick('custom'); }} /></Field>
        <Field label="Item">
          <Select value={item} onChange={(e) => setItem(e.target.value)}>
            <option value="">Everything</option>
            {itemsSeen.map(([id, n]) => <option key={id} value={id}>{n}</option>)}
          </Select>
        </Field>
        <Field label="Supplier">
          <Select value={supplier} onChange={(e) => setSupplier(e.target.value)}>
            <option value="">Any supplier</option>
            {suppliersSeen.map((s) => <option key={s} value={s}>{s}</option>)}
          </Select>
        </Field>
        {places.length > 1 && (
          <Field label="Put in">
            <Select value={place} onChange={(e) => setPlace(e.target.value)}>
              <option value="">Anywhere</option>
              {places.map((p) => <option key={p.$id} value={p.$id}>{p.name}</option>)}
            </Select>
          </Field>
        )}
        <Field label="Received by">
          <Select value={by} onChange={(e) => setBy(e.target.value)}>
            <option value="">Anybody</option>
            {peopleSeen.map(([id, n]) => <option key={id} value={id}>{n}</option>)}
          </Select>
        </Field>
        <Button
          disabled={!rows || shown.length === 0}
          onClick={() => downloadCsv(`Purchases ${from} to ${to}`, purchasesCsv(shown, nameOf, settings?.currency_decimals ?? 2))}
        >
          Spreadsheet
        </Button>
      </div>

      {problem && <Notice>{problem}</Notice>}
      {error && <Notice>{error}</Notice>}
      {rows && !problem && (
        <Notice tone="info">
          {shown.length === 0
            ? 'Nothing was received in these days for what is chosen.'
            : `${totals.lines} deliver${totals.lines === 1 ? 'y line' : 'y lines'}, ${money(totals.value)} in all, `
              + `${totals.byItem.length} product${totals.byItem.length === 1 ? '' : 's'} from ${totals.bySupplier.length} supplier${totals.bySupplier.length === 1 ? '' : 's'}.`}
        </Notice>
      )}

      <div className="row row-wrap" style={{ gap: '0.35rem' }} role="group" aria-label="How to show it">
        {([['lines', 'Every delivery'], ['products', 'By product'], ['suppliers', 'By supplier']] as const).map(([k, l]) => (
          <Button key={k} size="sm" variant={view === k ? 'primary' : 'default'} aria-pressed={view === k} onClick={() => setView(k)}>{l}</Button>
        ))}
      </div>

      <Card pad={false}>
        {!rows ? <div className="card-pad"><Spinner /></div> : shown.length === 0 ? (
          <Empty title="No purchases">Deliveries taken in with Receive stock show here, with the supplier and who received them.</Empty>
        ) : view === 'products' ? (
          <div className="table-wrap">
            <table className="data">
              <thead><tr><th>Product</th><th className="num">Came in</th><th className="num">Spent</th><th className="num">Average per unit</th><th className="num">Last paid</th></tr></thead>
              <tbody>
                {totals.byItem.map((b) => (
                  <tr key={b.ingredientId}>
                    <td><b>{b.item}</b></td>
                    <td className="num">{plainQty(b.qty)} <span className="dim small">{b.unit}</span></td>
                    <td className="num">{money(b.value)}</td>
                    <td className="num">{money(b.average)}</td>
                    <td className="num dim">{money(b.last)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : view === 'suppliers' ? (
          <div className="table-wrap">
            <table className="data">
              <thead><tr><th>Supplier</th><th className="num">Delivery lines</th><th className="num">Spent</th></tr></thead>
              <tbody>
                {totals.bySupplier.map((s) => (
                  <tr key={s.supplier}><td><b>{s.supplier}</b></td><td className="num">{s.lines}</td><td className="num">{money(s.value)}</td></tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="table-wrap">
            <table className="data">
              <thead>
                <tr><th>When</th><th>Item</th><th className="num">How much</th><th className="num">Per unit</th><th className="num">Total</th><th>Supplier</th><th>Put in</th><th>Received by</th></tr>
              </thead>
              <tbody>
                {shown.map((e) => (
                  <tr key={e.id}>
                    <td className="small">{e.at ? dateTimeWords(e.at) : '—'}</td>
                    <td><b>{e.item}</b>{e.note && <div className="small dim">{e.note}</div>}</td>
                    <td className="num">{plainQty(e.qty)} <span className="dim small">{e.unit}</span></td>
                    <td className="num dim">{money(e.unitCost)}</td>
                    <td className="num">{money(e.total)}</td>
                    <td className="small">{e.supplier}</td>
                    <td className="small">{e.place}</td>
                    <td className="small">{nameOf(e.by)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}
