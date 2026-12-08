'use client';

/**
 * "Check Wise" — paid transfers to a contractor's saved Wise recipient that no
 * payment row in the app holds (an advance or one-off sent from the Wise site).
 * Read-only: Import hands the transfer to the outside-payment form below,
 * which records it and links it in one step.
 */

import { useId, useState } from 'react';
import { fmtDate, peso } from '@/lib/format';
import { wiseUnclaimedTransfers } from '@/server/actions/wise';
import type { UnclaimedTransfer } from '@/server/wise/unclaimed';
import { OUTSIDE_DESIGNATION_LABELS } from '@/types/schemas/payroll';

interface WiseUnclaimedCardProps {
  companyId: string;
  /** Transfer ids imported since the last check — dropped without re-asking Wise. */
  hidden: readonly string[];
  onImport: (t: UnclaimedTransfer) => void;
}

export const WiseUnclaimedCard = ({ companyId, hidden, onImport }: WiseUnclaimedCardProps) => {
  const id = useId();
  const [from, setFrom] = useState('');
  const [rows, setRows] = useState<UnclaimedTransfer[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const check = async () => {
    setBusy(true);
    setError('');
    try {
      const res = await wiseUnclaimedTransfers({ companyId, from: from || undefined });
      if (res.ok) setRows(res.data);
      else setError(res.error);
    } finally {
      setBusy(false);
    }
  };

  const shown = (rows ?? []).filter((r) => !hidden.includes(r.transferId));

  return (
    <div className="card">
      <h2>Wise payments not in the app</h2>
      <p className="sub">
        Transfers already <b>sent</b> from Wise to a contractor’s saved recipient that no payment
        here records — an advance, a bonus or any one-off paid from the Wise site. Import one and
        the 13th-month and health-allowance lists count it as paid.
      </p>
      <div className="row" style={{ alignItems: 'flex-end', flexWrap: 'wrap' }}>
        <div className="field">
          <label htmlFor={`${id}-from`}>Sent since (blank = last 90 days)</label>
          <input
            id={`${id}-from`}
            type="date"
            value={from}
            onChange={(e) => setFrom(e.target.value)}
          />
        </div>
        <button type="button" className="btn" disabled={busy} onClick={check}>
          {busy ? 'Checking Wise…' : 'Check Wise'}
        </button>
      </div>

      {error && (
        <div className="banner error" style={{ marginTop: 10 }}>
          <span>{error}</span>
        </div>
      )}

      {rows !== null && shown.length === 0 && !error && (
        <p className="muted" style={{ fontSize: 12, marginTop: 10 }}>
          Nothing to import — every sent transfer to a saved recipient in that range is on a
          payment.
        </p>
      )}

      {shown.length > 0 && (
        <div className="table-scroll" style={{ marginTop: 10 }}>
          <table aria-label="Wise transfers not in the app">
            <thead>
              <tr>
                <th scope="col">Sent</th>
                <th scope="col">Contractor</th>
                <th scope="col">Amount</th>
                <th scope="col">Wise reference</th>
                <th scope="col" />
              </tr>
            </thead>
            <tbody>
              {shown.map((t) => (
                <tr key={t.transferId}>
                  <td>{fmtDate(t.paidOn)}</td>
                  <td>
                    {t.name}
                    <div className="muted" style={{ fontSize: 11 }}>
                      #{t.transferId}
                    </div>
                  </td>
                  <td>{peso(t.amountPhp)}</td>
                  <td>
                    {t.reference ?? <span className="muted">none</span>}
                    {t.suggestedKind && (
                      <div className="muted" style={{ fontSize: 11 }}>
                        looks like {OUTSIDE_DESIGNATION_LABELS[t.suggestedKind]}
                      </div>
                    )}
                    {t.likelyRow && (
                      <div style={{ fontSize: 11, color: 'var(--bad)' }}>
                        same amount as their unlinked {fmtDate(t.likelyRow.periodStart)} –{' '}
                        {fmtDate(t.likelyRow.periodEnd)} row — link it there instead
                      </div>
                    )}
                  </td>
                  <td style={{ textAlign: 'right' }}>
                    <button type="button" className="btn sm" onClick={() => onImport(t)}>
                      Import
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
};
