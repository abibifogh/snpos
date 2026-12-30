import { useEffect, useState } from 'react';
import { Badge, Button, Field, Modal, Notice, Spinner, Textarea } from '@snpos/ui';
import {
  loadBoxReport, readBoxEdit, readReportLines, readFiles, editDiff, applyBoxEdit, refuseBoxEdit, downloadUrl, dateTimeWords,
  loadFloats,
} from '@snpos/core';
import type { BoxReportDoc, Settings } from '@snpos/core';
import { humanError } from '../lib';

/**
 * A change a box holder asked for to a spend already sent, for an admin to
 * decide: what it was and what it would be, item by item, why, and the
 * documents sent with it. Approving corrects the spend, the box, the stock
 * and the books together (applyBoxEdit); refusing leaves it as recorded, with
 * a reason the holder sees. See box-links.ts.
 */
export function BoxEditReview({ reportId, boxName, settings, userId, money, onClose, onDone }: {
  reportId: string;
  boxName?: string;
  settings: Settings | null;
  userId: string;
  money: (minor: number) => string;
  onClose: () => void;
  onDone: (words: string) => void;
}) {
  const [report, setReport] = useState<BoxReportDoc | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [refusing, setRefusing] = useState(false);
  const [why, setWhy] = useState('');
  const [name, setName] = useState(boxName);
  useEffect(() => { loadBoxReport(reportId).then(setReport).catch((e) => setError(humanError(e))); }, [reportId]);
  useEffect(() => {
    if (boxName || !report) return;
    loadFloats(report.venue_id || 'main').then((b) => setName(b.find((x) => x.$id === report.float_id)?.name)).catch(() => undefined);
  }, [boxName, report]);

  const edit = report ? readBoxEdit(report.edit_json) : null;
  const before = report ? readReportLines(report.lines) : [];
  const rows = edit ? editDiff(before, edit.lines) : [];
  const docs = [...(edit?.files ?? [])];
  const earlier = report ? readFiles(report.files) : [];
  const qtyWords = (r?: { qty: number; buyKey: string; unitPrice: number; total: number }) =>
    (r ? `${r.qty}${r.buyKey === 'pack' ? ' packs' : ''} × ${money(r.unitPrice)} = ${money(r.total)}` : '—');

  const approve = async () => {
    setBusy(true);
    setError(null);
    try {
      const { moved } = await applyBoxEdit(reportId, userId);
      onDone(`Change approved. The spend, the box and the books are corrected${moved ? `, and ${moved} item${moved === 1 ? '' : 's'} on the shelf` : ''}.`);
    } catch (e) {
      setError(humanError(e));
    } finally {
      setBusy(false);
    }
  };
  const refuse = async () => {
    setBusy(true);
    setError(null);
    try {
      await refuseBoxEdit(reportId, userId, why);
      onDone('Change refused. The spend stays as recorded, and the holder can see why.');
    } catch (e) {
      setError(humanError(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title={`${name || 'Petty cash'}: a change to a spend`}
      wide
      onClose={onClose}
      footer={refusing ? (
        <>
          <Button variant="ghost" onClick={() => setRefusing(false)}>Back</Button>
          <Button variant="danger" loading={busy} disabled={why.trim().length < 3} onClick={() => void refuse()}>Refuse the change</Button>
        </>
      ) : (
        <>
          <Button variant="ghost" onClick={onClose}>Close</Button>
          <Button variant="ghost" disabled={!edit || busy} onClick={() => setRefusing(true)}>Refuse</Button>
          <Button variant="primary" loading={busy} disabled={!edit} onClick={() => void approve()}>Approve and correct</Button>
        </>
      )}
    >
      {error && <Notice>{error}</Notice>}
      {!report ? <Spinner /> : !edit ? <Notice>That change could not be read.</Notice> : (
        <div style={{ display: 'grid', gap: '0.8rem' }}>
          <p style={{ margin: 0 }}>
            <b>{edit.by || report.reported_by || 'The holder'}</b> asks to change a spend
            {report.payee ? ` from ${report.payee}` : ''}{report.bought_on ? `, bought ${report.bought_on}` : ''}
            {edit.at ? <span className="small dim"> · asked {dateTimeWords(edit.at)}</span> : null}
          </p>
          <Notice tone="info">&ldquo;{edit.reason}&rdquo;</Notice>
          {report.status !== 'recorded' && (
            <p className="small dim" style={{ margin: 0 }}>Not recorded yet: approving only changes the figures it will be recorded with.</p>
          )}

          <div className="table-wrap">
            <table className="data">
              <thead><tr><th>Item</th><th>Was</th><th>Would be</th></tr></thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.key} style={r.changed ? undefined : { opacity: 0.6 }}>
                    <td><b>{r.name}</b>{r.changed && <> <Badge tone="warn">{!r.before ? 'Added' : !r.after ? 'Taken off' : 'Changed'}</Badge></>}</td>
                    <td className="small">{qtyWords(r.before)}</td>
                    <td className="small">{qtyWords(r.after)}</td>
                  </tr>
                ))}
                <tr>
                  <td><b>Total</b></td>
                  <td><b>{money(report.total || 0)}</b></td>
                  <td><b>{money(edit.total)}</b></td>
                </tr>
                {(edit.payee || '') !== (report.payee || '') && (
                  <tr><td>Vendor</td><td className="small">{report.payee || '—'}</td><td className="small">{edit.payee || '—'}</td></tr>
                )}
                {(edit.boughtOn || '') !== (report.bought_on || '') && (
                  <tr><td>Day bought</td><td className="small">{report.bought_on || '—'}</td><td className="small">{edit.boughtOn || '—'}</td></tr>
                )}
                {(edit.note || '') !== (report.note || '') && (
                  <tr><td>Note</td><td className="small">{report.note || '—'}</td><td className="small">{edit.note || '—'}</td></tr>
                )}
              </tbody>
            </table>
          </div>

          <div>
            <div className="small" style={{ fontWeight: 600 }}>Supporting documents</div>
            {docs.length === 0 ? <p className="small dim" style={{ margin: '0.2rem 0 0' }}>None sent with this change.</p> : (
              <ul className="small" style={{ margin: '0.2rem 0 0', paddingLeft: '1.1rem' }}>
                {docs.map((f, i) => (
                  <li key={f}><a href={downloadUrl(f, 'receipt', settings)} target="_blank" rel="noreferrer">Document {i + 1}</a></li>
                ))}
              </ul>
            )}
            {earlier.length > 0 && <p className="small dim" style={{ margin: '0.2rem 0 0' }}>{earlier.length} more from earlier changes are kept with the spend.</p>}
          </div>

          <p className="small dim" style={{ margin: 0 }}>
            Approving corrects the recorded spend to the right-hand column: its items and amount, the box by the
            difference, the shelf in the store room by the difference, and the books. Refusing leaves everything as it
            was recorded.
          </p>

          {refusing && (
            <Field label="Why it is refused" hint="Whoever sent it sees this on their link.">
              <Textarea rows={2} value={why} autoFocus onChange={(e) => setWhy(e.target.value)} />
            </Field>
          )}
        </div>
      )}
    </Modal>
  );
}
