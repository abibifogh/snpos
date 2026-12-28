import { useEffect, useState } from 'react';
import { Button, Input, Notice } from '@snpos/ui';
import { makeBoxLink, clearBoxLink, boxLinkUrl, reportsForBox, dateTimeWords } from '@snpos/core';
import type { ImprestFloatDoc, BoxReportDoc } from '@snpos/core';
import { Link } from 'react-router-dom';
import { humanError } from '../lib';

/**
 * A box's link for reporting spends from a phone, the way a float holder
 * reports in Insight. Made by whoever may fund boxes; shown once, because
 * only its hash is kept. A new link replaces the old, which stops working.
 * See box-links.ts.
 */
export function BoxLinkPanel({ box, userId, names, money, onChanged }: {
  box: ImprestFloatDoc;
  userId: string;
  names: (id?: string) => string;
  money: (minor: number) => string;
  onChanged: () => Promise<void> | void;
}) {
  const [token, setToken] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reports, setReports] = useState<BoxReportDoc[]>([]);
  useEffect(() => { reportsForBox(box.$id).then(setReports).catch(() => setReports([])); }, [box.$id]);

  const url = token ? boxLinkUrl(window.location.origin + window.location.pathname, token) : '';
  const waiting = reports.filter((r) => r.status === 'waiting');
  const make = async () => {
    if (box.link_hash && !window.confirm('Make a new link? The one already sent stops working.')) return;
    setBusy(true);
    setError(null);
    try {
      setToken(await makeBoxLink(box.$id, userId));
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
      setToken(null);
      await onChanged();
    } catch (e) {
      setError(humanError(e));
    } finally {
      setBusy(false);
    }
  };
  const share = `Report what you spend from ${box.name} here: ${url}`;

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
        with how many and what one cost, and a receipt photo if they have one. Each report waits on To do for a
        manager to check and record.
      </p>
      {token && (
        <div style={{ display: 'grid', gap: '0.4rem', marginBottom: '0.5rem' }}>
          <Notice tone="info">Copy or share it now: it is only shown this once. Making another replaces it.</Notice>
          <Input readOnly value={url} onFocus={(e) => e.currentTarget.select()} aria-label="The link" />
          <div className="row row-wrap" style={{ gap: '0.4rem' }}>
            <Button size="sm" variant="primary" onClick={() => void navigator.clipboard?.writeText(url)}>Copy</Button>
            <Button size="sm" onClick={() => window.open(`https://wa.me/?text=${encodeURIComponent(share)}`, '_blank', 'noopener')}>Share on WhatsApp</Button>
          </div>
        </div>
      )}
      <div className="row row-wrap" style={{ gap: '0.4rem' }}>
        <Button size="sm" variant={box.link_hash ? 'default' : 'primary'} loading={busy} onClick={() => void make()}>
          {box.link_hash ? 'Make a new link' : 'Make a link'}
        </Button>
        {box.link_hash && <Button size="sm" variant="ghost" disabled={busy} onClick={() => void off()}>Switch it off</Button>}
      </div>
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
