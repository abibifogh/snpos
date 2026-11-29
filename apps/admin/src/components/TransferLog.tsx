import { useEffect, useMemo, useState } from 'react';
import { Button, Card, Empty, Field, Input, Notice, Select, Spinner } from '@snpos/ui';
import {
  loadTransferLog, filterTransfers, transferTotals, transfersCsv, moveQtyWords, downloadCsv, dateTimeWords,
  loadStaffNames, nameFrom, deductionPeriod, loadLocations,
} from '@snpos/core';
import type { TransferEntry, StockLocation, Module } from '@snpos/core';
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

/**
 * Stock › Transfers: every time stock was carried from one place to another,
 * on this side of the business. What, how much, from where, to where, who
 * moved it and when, for any days. Read only: moving stock is on Places.
 * See transfer-log.ts.
 */
export function TransferLog({ module }: { module: Module }) {
  const { settings } = useSession();
  const money = useMoney();
  const [quick, setQuick] = useState<Quick>('week');
  const [from, setFrom] = useState(() => dayInput(deductionPeriod('week').from));
  const [to, setTo] = useState(() => dayInput(deductionPeriod('week').to));
  const [fromPlace, setFromPlace] = useState('');
  const [toPlace, setToPlace] = useState('');
  const [item, setItem] = useState('');
  const [by, setBy] = useState('');
  const [rows, setRows] = useState<TransferEntry[] | null>(null);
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
    loadTransferLog({ venueId: 'main', ...window })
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

  // This side's places only: the bar's moves on the bar's page.
  const mineIds = new Set(places.map((p) => p.$id));
  const sideRows = useMemo(() => (rows ?? []).filter((e) => mineIds.has(e.fromId) || mineIds.has(e.toId)),
    [rows, places]); // eslint-disable-line react-hooks/exhaustive-deps
  const shown = filterTransfers(sideRows, { ...window, fromPlace, toPlace, item, by });
  const totals = transferTotals(shown);
  const itemsSeen = useMemo(() => {
    const m = new Map<string, string>();
    for (const e of sideRows) m.set(e.ingredientId, e.item);
    return [...m.entries()].sort((a, b) => a[1].localeCompare(b[1]));
  }, [sideRows]);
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
        <Field label="Out of">
          <Select value={fromPlace} onChange={(e) => setFromPlace(e.target.value)}>
            <option value="">Anywhere</option>
            {places.map((p) => <option key={p.$id} value={p.$id}>{p.name}</option>)}
          </Select>
        </Field>
        <Field label="Into">
          <Select value={toPlace} onChange={(e) => setToPlace(e.target.value)}>
            <option value="">Anywhere</option>
            {places.map((p) => <option key={p.$id} value={p.$id}>{p.name}</option>)}
          </Select>
        </Field>
        <Field label="Item">
          <Select value={item} onChange={(e) => setItem(e.target.value)}>
            <option value="">Everything</option>
            {itemsSeen.map(([id, n]) => <option key={id} value={id}>{n}</option>)}
          </Select>
        </Field>
        <Field label="By">
          <Select value={by} onChange={(e) => setBy(e.target.value)}>
            <option value="">Anybody</option>
            {peopleSeen.map(([id, n]) => <option key={id} value={id}>{n}</option>)}
          </Select>
        </Field>
        <Button
          disabled={!rows || shown.length === 0}
          onClick={() => downloadCsv(`Transfers ${from} to ${to}`, transfersCsv(shown, nameOf, settings?.currency_decimals ?? 2))}
        >
          Spreadsheet
        </Button>
      </div>

      {problem && <Notice>{problem}</Notice>}
      {error && <Notice>{error}</Notice>}
      {rows && !problem && (
        <Notice tone="info">
          {shown.length === 0
            ? 'Nothing was moved in these days for what is chosen.'
            : `${totals.moves} move${totals.moves === 1 ? '' : 's'} of ${totals.items} item${totals.items === 1 ? '' : 's'}, ${money(totals.value)} at cost. `
              + totals.byItem.slice(0, 4).map((b) => `${moveQtyWords(b.qty)} × ${b.item}`).join(', ')
              + (totals.byItem.length > 4 ? ` and ${totals.byItem.length - 4} more.` : '.')}
        </Notice>
      )}

      <Card pad={false}>
        {!rows ? <div className="card-pad"><Spinner /></div> : shown.length === 0 ? (
          <Empty title="No transfers">Stock carried from one place to another shows here, with who moved it and when.</Empty>
        ) : (
          <div className="table-wrap">
            <table className="data">
              <thead>
                <tr><th>When</th><th>Item</th><th className="num">How much</th><th>From</th><th>To</th><th>By</th><th className="num">At cost</th><th>Note</th></tr>
              </thead>
              <tbody>
                {shown.map((e) => (
                  <tr key={e.id}>
                    <td className="small">{e.at ? dateTimeWords(e.at) : '—'}</td>
                    <td><b>{e.item}</b></td>
                    <td className="num">{moveQtyWords(e.qty)} <span className="dim small">{e.unit}</span></td>
                    <td>{e.from}</td>
                    <td>{e.to}</td>
                    <td className="small">{nameOf(e.by)}</td>
                    <td className="num dim">{money(e.value)}</td>
                    <td className="small dim">{e.note || ''}</td>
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
