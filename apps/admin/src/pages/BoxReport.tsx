import { useEffect, useMemo, useState } from 'react';
import { Functions, ExecutionMethod } from 'appwrite';
import { Badge, Button, Card, Field, Input, Notice, Select, Spinner, Textarea } from '@snpos/ui';
import {
  client, reportLines, reportTotal, reportProblem, reportLineTotal, moneyFromText, qtyFromText, REPORT_STATUS_WORDS,
  editProblem, EDIT_STATUS_WORDS, EDIT_MAX_FILES,
} from '@snpos/core';
import type { ReportDraftLine, BoxReportStatus, BoxReportLine, BoxEditStatus } from '@snpos/core';

/**
 * A petty cash box's link: the holder reports a spend from their phone.
 *
 * No login. The page asks the server for the box by the token in its
 * address, and sends the report back the same way; the server checks the
 * token every time. See functions/notify/src/box-links.js, and box-links.ts
 * for the rules both ends share.
 *
 * Itemised like the till's spend form: the vendor first (required), then each
 * item from the side's stock list with how many and what one cost, the line
 * totals and the total working themselves out. A receipt photo if there is
 * one; it is not required. Sending records it at once, out of the box: the
 * server writes the spend, the box's movement and the stock, with no
 * manager's approval. If it cannot, the report waits on To do.
 */

interface Opened {
  box: { name: string; module: string; fixed: number };
  sides: string[];
  balance: number;
  waiting: number;
  money: { symbol: string; code: string; decimals: number; before: boolean };
  business: string;
  items: { $id: string; name: string; unit: string; module: string; pack_size: number; pack_name: string }[];
  suppliers: { $id: string; name: string }[];
  recent: Sent[];
}

/** A spend already sent, with what a change to it starts from. */
interface Sent {
  id: string; at: string; total: number; status: BoxReportStatus; vendor: string; note: string;
  module: string; supplierId: string; payee: string; boughtOn: string; spendNote: string; lines: BoxReportLine[];
  files: number; editStatus: BoxEditStatus | ''; editNote: string;
}

const OTHER = '__other__';
const SIDE_WORDS: Record<string, string> = { kitchen: 'Kitchen', bar: 'Bar', craft: 'Shop' };
const blankLine = (): ReportDraftLine => ({ ingredientId: '', qtyText: '', unitPriceText: '', buyKey: 'unit' });
const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

/** One call to the server's box paths, as a guest. */
async function call<T>(path: '/box/open' | '/box/report' | '/box/edit', body: Record<string, unknown>): Promise<T> {
  const run = await new Functions(client).createExecution('notify', JSON.stringify(body), false, path, ExecutionMethod.POST, {
    'content-type': 'application/json',
  });
  let out: { ok?: boolean; error?: string } & Record<string, unknown> = {};
  try { out = JSON.parse(run.responseBody || '{}'); } catch { /* answered below */ }
  if (!out.ok) throw new Error(out.error || 'That did not go through. Check your signal and try again.');
  return out as T;
}

/** A photo made small enough to send over a phone signal: at most 1600 pixels, as JPEG. */
async function receiptData(file: File): Promise<{ mime: string; data: string } | null> {
  const toBase64 = (blob: Blob) => new Promise<string>((ok, no) => {
    const r = new FileReader();
    r.onload = () => ok(String(r.result).split(',')[1] ?? '');
    r.onerror = () => no(r.error);
    r.readAsDataURL(blob);
  });
  if (file.type === 'application/pdf') return file.size < 3_500_000 ? { mime: 'application/pdf', data: await toBase64(file) } : null;
  if (!file.type.startsWith('image/')) return null;
  const img = await createImageBitmap(file).catch(() => null);
  if (!img) return file.size < 3_500_000 ? { mime: file.type, data: await toBase64(file) } : null;
  const scale = Math.min(1, 1600 / Math.max(img.width, img.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(img.width * scale);
  canvas.height = Math.round(img.height * scale);
  canvas.getContext('2d')?.drawImage(img, 0, 0, canvas.width, canvas.height);
  const blob = await new Promise<Blob | null>((ok) => canvas.toBlob(ok, 'image/jpeg', 0.75));
  return blob ? { mime: 'image/jpeg', data: await toBase64(blob) } : null;
}

export function BoxReportPage({ token }: { token: string }) {
  const nameKey = `box-link-name:${token.slice(0, 12)}`;
  const [opened, setOpened] = useState<Opened | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reportedBy, setReportedBy] = useState(() => { try { return localStorage.getItem(nameKey) ?? ''; } catch { return ''; } });
  const [side, setSide] = useState('');
  const [vendor, setVendor] = useState('');
  const [payee, setPayee] = useState('');
  const [boughtOn, setBoughtOn] = useState(today());
  const [lines, setLines] = useState<ReportDraftLine[]>([blankLine()]);
  const [note, setNote] = useState('');
  /** The receipt first, then anything else that backs it up. Up to EDIT_MAX_FILES. */
  const [receipts, setReceipts] = useState<File[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState<{ total: number; recorded: boolean; edit?: boolean } | null>(null);
  /** The spend being changed, when the form is changing one rather than reporting a new one. */
  const [editing, setEditing] = useState<Sent | null>(null);
  const [reason, setReason] = useState('');
  const [docs, setDocs] = useState<File[]>([]);

  const load = async () => {
    setLoadError(null);
    try {
      const o = await call<Opened>('/box/open', { token });
      setOpened(o);
      setSide((s) => s || (o.box.module || (o.sides.length === 1 ? o.sides[0] : '')));
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : String(e));
    }
  };
  useEffect(() => { void load(); }, [token]); // eslint-disable-line react-hooks/exhaustive-deps

  const decimals = opened?.money.decimals ?? 2;
  const money = (minor: number) => {
    if (!opened) return String(minor);
    const n = (minor / 10 ** decimals).toLocaleString(undefined, { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
    const sym = opened.money.symbol || opened.money.code;
    return opened.money.before ? `${sym}${n}` : `${n} ${sym}`;
  };
  const items = useMemo(() => (opened?.items ?? []).filter((i) => !side || i.module === side), [opened, side]);
  const sent_ = reportLines(lines, items, decimals);
  const total = reportTotal(sent_);
  const asSent = {
    reportedBy, boughtOn, supplierId: vendor && vendor !== OTHER ? vendor : '', payee: vendor === OTHER ? payee : '', lines: sent_,
  };
  const problem = (editing
    ? editProblem({ ...asSent, reason, files: docs.length }, {
      supplierId: editing.supplierId, payee: editing.payee, boughtOn: editing.boughtOn, lines: editing.lines,
    }, today())
    : reportProblem(asSent, today())) ?? (!side ? 'Choose which side it was for.' : null);

  const clearForm = () => {
    setVendor(''); setPayee(''); setLines([blankLine()]); setNote(''); setReceipts([]); setBoughtOn(today());
    setReason(''); setDocs([]); setEditing(null);
  };

  /** Change a spend already sent: the form fills in with it, and sending asks an admin. */
  const startEditing = (r: Sent) => {
    setEditing(r);
    setSent(null);
    setError(null);
    if (r.module) setSide(r.module);
    setVendor(r.supplierId || (r.payee ? OTHER : ''));
    setPayee(r.supplierId ? '' : r.payee);
    setBoughtOn(r.boughtOn || today());
    setNote(r.spendNote || '');
    setReason('');
    setDocs([]);
    setLines([
      ...r.lines.map((l) => ({
        ingredientId: l.ingredient_id,
        name: l.ingredient_id ? undefined : l.name,
        qtyText: String(l.qty),
        unitPriceText: (l.unit_price / 10 ** decimals).toFixed(decimals),
        buyKey: l.buy_key,
      })),
      blankLine(),
    ]);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const setLine = (i: number, patch: Partial<ReportDraftLine>) =>
    setLines((all) => {
      const next = all.map((l, j) => (j === i ? { ...l, ...patch } : l));
      // Always one blank row at the end, so adding another is just carrying on.
      const last = next[next.length - 1];
      return last && (last.ingredientId || last.name) ? [...next, blankLine()] : next;
    });

  const send = async () => {
    if (problem) { setError(problem); return; }
    setBusy(true);
    setError(null);
    try {
      try { localStorage.setItem(nameKey, reportedBy.trim()); } catch { /* a convenience only */ }
      if (editing) {
        const files = (await Promise.all(docs.map((f) => receiptData(f).catch(() => null))))
          .filter((f): f is { mime: string; data: string } => !!f);
        const out = await call<{ total: number }>('/box/edit', {
          token,
          reportId: editing.id,
          reportedBy: reportedBy.trim(),
          boughtOn,
          supplierId: vendor !== OTHER ? vendor : '',
          payee: vendor === OTHER ? payee.trim() : '',
          lines: sent_,
          note: note.trim(),
          reason: reason.trim(),
          files,
        });
        setSent({ total: out.total, recorded: false, edit: true });
        clearForm();
        window.scrollTo({ top: 0, behavior: 'smooth' });
        await load();
        return;
      }
      const photos = (await Promise.all(receipts.map((f) => receiptData(f).catch(() => null))))
        .filter((f): f is { mime: string; data: string } => !!f);
      const out = await call<{ total: number; recorded?: boolean }>('/box/report', {
        token,
        reportedBy: reportedBy.trim(),
        module: side,
        boughtOn,
        supplierId: vendor !== OTHER ? vendor : '',
        payee: vendor === OTHER ? payee.trim() : '',
        lines: sent_,
        note: note.trim(),
        ...(photos.length ? { receipts: photos } : {}),
      });
      setSent({ total: out.total, recorded: out.recorded !== false });
      clearForm();
      window.scrollTo({ top: 0, behavior: 'smooth' });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  if (loadError) {
    return (
      <div className="box-link">
        <Card title="Petty cash"><Notice>{loadError}</Notice></Card>
      </div>
    );
  }
  if (!opened) return <div className="box-link"><Spinner /></div>;

  return (
    <div className="box-link">
      <header style={{ marginBottom: '0.8rem' }}>
        <div className="small dim">{opened.business}</div>
        <h1 style={{ margin: '0.1rem 0' }}>{opened.box.name}</h1>
        <div className="small" style={{ overflowWrap: 'anywhere' }}>
          In the box: <b>{money(opened.balance - opened.waiting)}</b>
          {opened.waiting > 0 && <span className="dim"> after {money(opened.waiting)} reported and waiting</span>}
        </div>
      </header>

      {sent !== null && (
        <Notice tone="ok">
          {sent.edit
            ? `Change sent: ${money(sent.total)}. Nothing changes until an admin approves it; you can see where it has got to below.`
            : sent.recorded
            ? `Recorded: ${money(sent.total)} came out of the box, and what you bought is in stock.`
            : `Sent: ${money(sent.total)}. It could not be recorded just now, so a manager will record it. You can see where it has got to below.`}
        </Notice>
      )}

      <Card title={editing ? 'Change a spend you sent' : 'Report a spend'}>
        <div style={{ display: 'grid', gap: '0.7rem' }}>
          {editing && (
            <Notice tone="info">
              Changing the spend from {editing.vendor || 'a vendor'} on {new Date(editing.at).toLocaleDateString([], { day: 'numeric', month: 'short' })},
              {' '}{money(editing.total)}. Nothing changes until an admin approves it.{' '}
              <Button size="sm" variant="ghost" onClick={clearForm}>Cancel the change</Button>
            </Notice>
          )}
          <Field label="Your name">
            <Input aria-label="Your name" value={reportedBy} onChange={(e) => setReportedBy(e.target.value)} autoComplete="name" />
          </Field>
          {!editing && !opened.box.module && opened.sides.length > 1 && (
            <Field label="For">
              <Select value={side} onChange={(e) => { setSide(e.target.value); setLines([blankLine()]); }}>
                <option value="">Choose…</option>
                {opened.sides.map((s) => <option key={s} value={s}>{SIDE_WORDS[s] ?? s}</option>)}
              </Select>
            </Field>
          )}
          <div className="grid-2">
            <Field label="Vendor">
              <Select aria-label="Vendor" value={vendor} onChange={(e) => setVendor(e.target.value)}>
                <option value="">Choose the vendor…</option>
                {opened.suppliers.map((s) => <option key={s.$id} value={s.$id}>{s.name}</option>)}
                <option value={OTHER}>Not on the list…</option>
              </Select>
            </Field>
            <Field label="Day bought">
              <Input aria-label="Day bought" type="date" value={boughtOn} max={today()} onChange={(e) => setBoughtOn(e.target.value)} />
            </Field>
          </div>
          {vendor === OTHER && (
            <Field label="Vendor's name">
              <Input aria-label="Vendor's name" value={payee} onChange={(e) => setPayee(e.target.value)} placeholder="Who was paid" />
            </Field>
          )}

          <div>
            <div className="small" style={{ fontWeight: 600, marginBottom: '0.3rem' }}>What you bought</div>
            <div style={{ display: 'grid', gap: '0.6rem' }}>
              {lines.map((l, i) => {
                const item = items.find((x) => x.$id === l.ingredientId);
                const other = l.ingredientId === '' && l.name !== undefined;
                const qty = qtyFromText(l.qtyText) ?? 0;
                const each = moneyFromText(l.unitPriceText, decimals) ?? 0;
                const packed = item && item.pack_size > 1;
                const blank = !l.ingredientId && l.name === undefined;
                return (
                  <div key={i} className="box-link-line">
                    <div className="row" style={{ gap: '0.4rem' }}>
                      <Select
                        aria-label="Item"
                        value={other ? OTHER : l.ingredientId}
                        onChange={(e) => (e.target.value === OTHER
                          ? setLine(i, { ingredientId: '', name: '', buyKey: 'unit' })
                          : setLine(i, { ingredientId: e.target.value, name: undefined, buyKey: 'unit' }))}
                      >
                        <option value="">{i === 0 ? 'Choose an item…' : 'Add another item…'}</option>
                        {items.map((x) => <option key={x.$id} value={x.$id}>{x.name}</option>)}
                        <option value={OTHER}>Not on the stock list (a taxi, a repair…)</option>
                      </Select>
                      {!blank && lines.length > 1 && (
                        <Button size="sm" variant="ghost" aria-label="Remove" onClick={() => setLines((all) => all.filter((_, j) => j !== i))}>✕</Button>
                      )}
                    </div>
                    {other && (
                      <Input style={{ marginTop: '0.35rem' }} placeholder="What it was" value={l.name ?? ''} onChange={(e) => setLine(i, { name: e.target.value })} />
                    )}
                    {!blank && (
                      <div className="box-link-figures">
                        <Field label={packed ? 'How many' : `How many${item?.unit ? ` (${item.unit})` : ''}`}>
                          <Input aria-label="How many" inputMode="decimal" value={l.qtyText} onChange={(e) => setLine(i, { qtyText: e.target.value })} />
                        </Field>
                        {packed && (
                          <Field label="In">
                            <Select aria-label="Counted in" value={l.buyKey ?? 'unit'} onChange={(e) => setLine(i, { buyKey: e.target.value as 'pack' | 'unit' })}>
                              <option value="unit">{item.unit || 'single'}</option>
                              <option value="pack">{item.pack_name || 'pack'} of {item.pack_size}</option>
                            </Select>
                          </Field>
                        )}
                        <Field label={`Price of one${packed && l.buyKey === 'pack' ? ` ${item.pack_name || 'pack'}` : ''}`}>
                          <Input aria-label="Price of one" inputMode="decimal" value={l.unitPriceText} onChange={(e) => setLine(i, { unitPriceText: e.target.value })} />
                        </Field>
                        <div className="box-link-sum">
                          <span className="small dim">Total</span>
                          <b>{money(reportLineTotal(qty, each))}</b>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          <div className="spread" style={{ alignItems: 'baseline', borderTop: '1px solid var(--border)', paddingTop: '0.5rem' }}>
            <span>Total</span>
            <b style={{ fontSize: '1.3rem' }}>{money(total)}</b>
          </div>

          <Field label="Note (optional)">
            <Textarea aria-label="Note" rows={2} value={note} onChange={(e) => setNote(e.target.value)} />
          </Field>
          {editing ? (
            <>
              <Field label="What changed, and why">
                <Textarea aria-label="What changed, and why" rows={2} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="For example: the receipt said 10 limes, not 12" />
              </Field>
              <Field label={`Supporting documents (up to ${EDIT_MAX_FILES})`}>
                <input
                  aria-label="Supporting documents"
                  type="file"
                  multiple
                  accept="image/*,application/pdf"
                  onChange={(e) => setDocs([...(e.target.files ?? [])].slice(0, EDIT_MAX_FILES))}
                />
                {docs.length > 0 && <div className="small dim">{docs.length} chosen: {docs.map((d) => d.name).join(', ')}</div>}
              </Field>
            </>
          ) : (
            <Field label={`Receipt and other files (optional, up to ${EDIT_MAX_FILES})`}>
              <input
                aria-label="Receipt"
                type="file"
                multiple
                accept="image/*,application/pdf"
                key={receipts.length}
                onChange={(e) => setReceipts((all) => [...all, ...(e.target.files ?? [])].slice(0, EDIT_MAX_FILES))}
              />
              {receipts.length > 0 && (
                <div style={{ display: 'grid', gap: '0.2rem', marginTop: '0.3rem' }}>
                  {receipts.map((f, i) => (
                    <div key={`${f.name}-${i}`} className="row" style={{ justifyContent: 'space-between' }}>
                      <span className="small">{i === 0 ? 'Receipt: ' : ''}{f.name}</span>
                      <Button size="sm" variant="ghost" onClick={() => setReceipts((all) => all.filter((_, j) => j !== i))}>Remove</Button>
                    </div>
                  ))}
                </div>
              )}
            </Field>
          )}

          {error && <Notice>{error}</Notice>}
          <Button variant="primary" loading={busy} disabled={!!problem} onClick={() => void send()}>
            {editing ? 'Send the change for approval' : `Send ${total > 0 ? money(total) : ''}`}
          </Button>
          {problem && (editing || vendor || lines.some((l) => l.ingredientId || l.name)) && <p className="small dim" style={{ margin: 0 }}>{problem}</p>}
        </div>
      </Card>

      {opened.recent.length > 0 && (
        <Card title="Sent from this box" pad={false}>
          <div className="table-wrap">
            <table className="data">
              <tbody>
                {opened.recent.map((r) => (
                  <tr key={r.id}>
                    <td className="small">
                      {new Date(r.at).toLocaleDateString([], { day: 'numeric', month: 'short' })}
                      <div className="dim">{r.vendor}</div>
                    </td>
                    <td className="num">{money(r.total)}</td>
                    <td>
                      <Badge tone={r.status === 'refused' ? 'warn' : r.status === 'recorded' ? 'ok' : 'default'}>{REPORT_STATUS_WORDS[r.status]}</Badge>
                      {r.status === 'refused' && r.note && <div className="small dim">{r.note}</div>}
                      {r.editStatus && (
                        <div style={{ marginTop: '0.25rem' }}>
                          <Badge tone={r.editStatus === 'refused' ? 'warn' : r.editStatus === 'approved' ? 'ok' : 'default'}>{EDIT_STATUS_WORDS[r.editStatus]}</Badge>
                          {r.editStatus === 'refused' && r.editNote && <div className="small dim">{r.editNote}</div>}
                        </div>
                      )}
                      {r.status !== 'refused' && r.editStatus !== 'waiting' && editing?.id !== r.id && (
                        <div style={{ marginTop: '0.25rem' }}>
                          <Button size="sm" variant="ghost" onClick={() => startEditing(r)}>Edit</Button>
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}
    </div>
  );
}
