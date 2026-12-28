import { useEffect, useState } from 'react';
import { Button, Input, Notice } from '@snpos/ui';
import {
  makeBoxLink, clearBoxLink, boxLinkUrl, reportsForBox, dateTimeWords, takenBoxCodes, suggestBoxCode, boxCodeProblem,
  normalBoxCode,
} from '@snpos/core';
import type { ImprestFloatDoc, BoxReportDoc } from '@snpos/core';
import { Link } from 'react-router-dom';
import { humanError } from '../lib';

/**
 * A box's link for reporting spends from a phone, the way a float holder
 * reports in Insight. Made by whoever may fund boxes.
 *
 * The link ends in a short code, suggested as the first four letters of the
 * box's name and two numbers (barp42), which can be changed before it is
 * saved. Kept on the box, so it can be copied again at any time. Changing it
 * replaces the link: the old one stops working. What is sent through it is
 * recorded at once, with no approval. See box-links.ts.
 */
export function BoxLinkPanel({ box, userId, names, money, onChanged }: {
  box: ImprestFloatDoc;
  userId: string;
  names: (id?: string) => string;
  money: (minor: number) => string;
  onChanged: () => Promise<void> | void;
}) {
  const [editing, setEditing] = useState(false);
  const [codeText, setCodeText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [reports, setReports] = useState<BoxReportDoc[]>([]);
  useEffect(() => { reportsForBox(box.$id).then(setReports).catch(() => setReports([])); }, [box.$id]);

  const base = window.location.origin + window.location.pathname;
  const live = box.link_code ? boxLinkUrl(base, box.link_code) : '';
  const preview = boxLinkUrl(base, normalBoxCode(codeText) || '…');
  const problem = boxCodeProblem(codeText);
  const waiting = reports.filter((r) => r.status === 'waiting');

  const startEditing = async () => {
    setError(null);
    setEditing(true);
    setCodeText(box.link_code || suggestBoxCode(box.name, await takenBoxCodes(box.$id).catch(() => new Set<string>())));
  };
  const save = async () => {
    if (box.link_code && normalBoxCode(codeText) !== box.link_code
      && !window.confirm('Change the link? The one already sent stops working.')) return;
    setBusy(true);
    setError(null);
    try {
      await makeBoxLink(box.$id, userId, codeText);
      setEditing(false);
      await onChanged();
    } catch (e) {
      setError(humanError(e));
    } finally {
      setBusy(false);
    }
  };
  const off = async () => {
    if (!window.confirm('Switch the link off? Whoever holds it is told it no longer works.')) return;
    setBusy(true);
    try {
      await clearBoxLink(box.$id);
      await onChanged();
    } catch (e) {
      setError(humanError(e));
    } finally {
      setBusy(false);
    }
  };
  const copy = async () => {
    await navigator.clipboard?.writeText(live).catch(() => undefined);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 2000);
  };
  const share = `Report what you spend from ${box.name} here: ${live}`;

  return (
    <div style={{ border: '1px solid var(--border)', borderRadius: 10, padding: '0.7rem', margin: '0.6rem 0' }}>
      <div className="spread" style={{ alignItems: 'baseline', gap: '0.6rem', flexWrap: 'wrap' }}>
        <b>Link for reporting spends</b>
        <span className="small dim">
          {box.link_hash
            ? `Made ${box.link_made_at ? dateTimeWords(box.link_made_at) : ''}${box.link_made_by ? ` by ${names(box.link_made_by) || 'an admin'}` : ''}`
            : 'No link yet'}
        </span>
      </div>
      <p className="small dim" style={{ margin: '0.3rem 0 0.5rem' }}>
        Whoever holds the box opens it on their phone, with no login, and reports each spend: the vendor, each item
        with how many and what one cost, and a receipt photo if they have one. It is recorded at once, out of this
        box, with no approval: the money comes off the box and the items go on the shelf. Anything that cannot be
        recorded waits on To do.
      </p>

      {editing ? (
        <div style={{ display: 'grid', gap: '0.4rem' }}>
          <label className="small" htmlFor="box-code">The end of the link</label>
          <div className="row" style={{ gap: '0.4rem', alignItems: 'center' }}>
            <span className="small dim" style={{ whiteSpace: 'nowrap' }}>…/box/</span>
            <Input id="box-code" value={codeText} autoFocus maxLength={40} onChange={(e) => setCodeText(e.target.value)} style={{ maxWidth: '14rem' }} />
          </div>
          <div className="small dim" style={{ overflowWrap: 'anywhere' }}>{preview}</div>
          {problem && codeText && <div className="small dim">{problem}</div>}
          <p className="small dim" style={{ margin: 0 }}>
            Short is easy to share, and also easy to guess. Anybody holding the link records spends out of this box
            straight away, with no approval, and sees what is left in it. Make it longer and harder to guess if that
            matters, and change it if it gets passed around.
          </p>
          <div className="row row-wrap" style={{ gap: '0.4rem' }}>
            <Button size="sm" variant="primary" loading={busy} disabled={!!problem} onClick={() => void save()}>Save link</Button>
            <Button size="sm" variant="ghost" onClick={() => setEditing(false)}>Cancel</Button>
          </div>
        </div>
      ) : (
        <>
          {live && (
            <div style={{ display: 'grid', gap: '0.4rem', marginBottom: '0.5rem' }}>
              <Input readOnly value={live} onFocus={(e) => e.currentTarget.select()} aria-label="The link" />
              <div className="row row-wrap" style={{ gap: '0.4rem' }}>
                <Button size="sm" variant="primary" onClick={() => void copy()}>{copied ? 'Copied' : 'Copy'}</Button>
                <Button size="sm" onClick={() => window.open(`https://wa.me/?text=${encodeURIComponent(share)}`, '_blank', 'noopener')}>Share on WhatsApp</Button>
              </div>
            </div>
          )}
          <div className="row row-wrap" style={{ gap: '0.4rem' }}>
            <Button size="sm" variant={box.link_hash ? 'default' : 'primary'} disabled={busy} onClick={() => void startEditing()}>
              {box.link_hash ? 'Change the link' : 'Make a link'}
            </Button>
            {box.link_hash && <Button size="sm" variant="ghost" disabled={busy} onClick={() => void off()}>Switch it off</Button>}
          </div>
        </>
      )}
      {waiting.length > 0 && (
        <p className="small" style={{ margin: '0.5rem 0 0' }}>
          {waiting.length} reported and waiting, {money(waiting.reduce((s, r) => s + r.total, 0))}.{' '}
          <Link to="/todo?tab=decide">Check them on To do</Link>
        </p>
      )}
      {error && <Notice>{error}</Notice>}
    </div>
  );
}
