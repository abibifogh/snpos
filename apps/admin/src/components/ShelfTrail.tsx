import { useEffect, useMemo, useState } from 'react';
import { Button, Field, Input, Modal, Notice, Spinner } from '@snpos/ui';
import { humanError } from '../lib';
import { loadShelfTrail, shelfTrail, trailWarning, dateTimeWords, loadStaffNames, nameFrom } from '@snpos/core';
import type { TrailRow } from '@snpos/core';

const DAYS = 30;
const dayInput = (d: Date): string =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const dayWords = (s: string): string =>
  new Date(`${s}T12:00:00`).toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' });

/**
 * Where a shelf figure came from: every movement between the days chosen
 * (the last month until somebody picks others), what the place held after
 * each, and the counts beside them — including the ones still waiting for
 * approval, which move nothing until somebody decides. See shelf-trail.ts.
 *
 * What a place held is worked backwards from what it holds now, so the
 * history is always read from the first day chosen up to today and only
 * shown up to the last: a window ending in October still says truly what the
 * shelf held then.
 */
export function ShelfTrailModal({ ingredient, unit, place, onClose }: {
  ingredient: { $id: string; name: string };
  unit?: string;
  /** One place only, from Where stock sits. See shelfTrail's onlyAt. */
  place?: { id: string; name: string; shiftCounts: boolean };
  onClose: () => void;
}) {
  const [rows, setRows] = useState<TrailRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [names, setNames] = useState<Map<string, string>>(new Map());
  const [from, setFrom] = useState(() => dayInput(new Date(Date.now() - DAYS * 86_400_000)));
  const [to, setTo] = useState(() => dayInput(new Date()));
  const problem = !from || !to ? 'Choose both days.' : from > to ? 'The first day is after the last.' : null;
  useEffect(() => { loadStaffNames().then(setNames).catch(() => undefined); }, []);

  useEffect(() => {
    if (problem) return;
    let live = true;
    setRows(null);
    setError(null);
    loadShelfTrail('main', ingredient.$id, new Date(`${from}T00:00:00`).getTime())
      .then((got) => { if (live) setRows(shelfTrail({
        ...got,
        onlyAt: place ? { locationId: place.id, shiftCounts: place.shiftCounts } : undefined,
      })); })
      .catch((e) => { if (live) { setError(humanError(e)); setRows([]); } });
    return () => { live = false; };
  }, [ingredient.$id, place?.id, place?.shiftCounts, from]); // eslint-disable-line react-hooks/exhaustive-deps

  // Read up to today so "then held" is true; shown up to the last day chosen.
  const until = new Date(`${to}T23:59:59.999`).toISOString();
  const shown = useMemo(() => (rows ?? []).filter((r) => r.at <= until), [rows, until]);
  const warning = rows ? trailWarning(shown) : null;
  const span = `between ${dayWords(from)} and ${dayWords(to)}`;
  const n = (v: number) => `${v > 0 ? '+' : ''}${v}${unit ? ` ${unit}` : ''}`;

  return (
    <Modal
      title={`${ingredient.name}${place ? ` in ${place.name}` : ''} · where the figure came from`}
      onClose={onClose}
      wide
      footer={<Button onClick={onClose}>Close</Button>}
    >
      <div className="row row-wrap" style={{ gap: '0.5rem', alignItems: 'flex-end', marginBottom: '0.5rem' }}>
        <Field label="From"><Input type="date" value={from} max={to} onChange={(e) => setFrom(e.target.value)} /></Field>
        <Field label="To"><Input type="date" value={to} min={from} onChange={(e) => setTo(e.target.value)} /></Field>
      </div>
      <p className="small dim" style={{ marginTop: 0 }}>
        {place
          ? `Everything that moved it in or out of ${place.name} ${span}, newest first, with what ${place.name} held straight after, and the counts taken there.`
          : `Everything that moved it ${span}, newest first, with what each place held straight after.`}
      </p>
      {problem && <Notice>{problem}</Notice>}
      {error && <Notice>{error}</Notice>}
      {warning && <Notice tone="warn">{warning}</Notice>}
      {!rows ? <Spinner /> : shown.length === 0 ? (
        <p className="dim">Nothing moved it {span}.</p>
      ) : (
        <div className="table-wrap" style={{ maxHeight: '28rem', overflowY: 'auto' }}>
          <table className="data">
            <thead><tr><th>When</th><th>What</th><th>Where</th><th className="num">Change</th><th className="num">Then held</th></tr></thead>
            <tbody>
              {shown.map((r) => (
                <tr key={r.id} style={r.waiting ? { background: 'var(--warn-soft, #fff7e0)' } : undefined}>
                  <td className="small dim" style={{ whiteSpace: 'nowrap' }}>{dateTimeWords(r.at)}</td>
                  <td>
                    <div style={{ fontWeight: 550 }}>{r.what}</div>
                    {(r.note || r.by) && (
                      <div className="small dim">{[r.note, r.by ? `by ${nameFrom(names, r.by)}` : ''].filter(Boolean).join(' · ')}</div>
                    )}
                  </td>
                  <td className="small">{r.where}</td>
                  <td className="num">{r.change === undefined ? '' : n(r.change)}</td>
                  <td className="num">{r.after === undefined ? '' : r.after}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Modal>
  );
}
