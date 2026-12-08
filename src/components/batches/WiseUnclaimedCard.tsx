'use client';

/**
 * "Wise payments not in the app" — paid transfers to a contractor's saved Wise
 * recipient that no payment row holds (an advance or one-off sent from the Wise
 * site). The scheduled Wise check stores what it finds, so this card opens
 * already filled; "Check Wise now" asks again on demand.
 *
 * Each finding carries the app's recommendation and the reason for it, and an
 * offer: link it to the row it paid, record it as what it looks like, open the
 * form to say something else, or ignore it (not payroll). Nothing is recorded
 * until the operator clicks.
 */

import { useId, useState } from 'react';
import { fmtDate, peso } from '@/lib/format';
import { RECORD_KIND_LABEL } from '@/lib/wise/recommend';
import {
  ignoreWiseUnrecorded,
  importWiseTransfer,
  linkWiseUnrecorded,
  wiseUnrecorded,
} from '@/server/actions/wise';
import type { UnrecordedTransfer } from '@/server/wise/unclaimed';

interface WiseUnclaimedCardProps {
  companyId: string;
  /** What the scheduled check has stored, loaded with the page. */
  initial: UnrecordedTransfer[];
  /** Why `initial` could not be loaded, if it could not. */
  initialError?: string;
  /** Transfer ids recorded through the form since — dropped without re-reading. */
  hidden: readonly string[];
  /** "Record…" — hand the transfer to the outside-payment form below. */
  onImport: (t: UnrecordedTransfer) => void;
  /** A finding was recorded or linked here; `periodId` when a row was recorded. */
  onDone: (periodId?: string) => void | Promise<void>;
}

const range = (start: string, end: string) =>
  start === end ? fmtDate(start) : `${fmtDate(start)} – ${fmtDate(end)}`;

export const WiseUnclaimedCard = ({
  companyId,
  initial,
  initialError = '',
  hidden,
  onImport,
  onDone,
}: WiseUnclaimedCardProps) => {
  const id = useId();
  const [from, setFrom] = useState('');
  const [rows, setRows] = useState(initial);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState(initialError);
  const [checked, setChecked] = useState('');
  const [showIgnored, setShowIgnored] = useState(false);

  /** Run one action, then re-read the stored list (recommendations shift when a row is taken). */
  const run = async (
    key: string,
    action: () => Promise<{ ok: true } | { ok: false; error: string }>,
  ) => {
    setBusy(key);
    setError('');
    try {
      const res = await action();
      if (!res.ok) {
        setError(res.error);
        return false;
      }
      const list = await wiseUnrecorded({ companyId });
      if (list.ok) setRows(list.data.rows);
      return true;
    } finally {
      setBusy(null);
    }
  };

  const check = async () => {
    setBusy('check');
    setError('');
    setChecked('');
    try {
      const res = await wiseUnrecorded({ companyId, refresh: true, from: from || undefined });
      if (!res.ok) return setError(res.error);
      setRows(res.data.rows);
      const n = res.data.found ?? 0;
      setChecked(
        n > 0 ? `Wise has ${n} new payment${n === 1 ? '' : 's'} not in the app.` : 'Nothing new.',
      );
    } finally {
      setBusy(null);
    }
  };

  const record = async (t: UnrecordedTransfer) => {
    const rec = t.recommendation;
    if (rec.action !== 'record') return;
    let periodId: string | undefined;
    const done = await run(t.transferId, async () => {
      const res = await importWiseTransfer({
        companyId,
        workerId: t.workerId,
        transferId: t.transferId,
        periodStart: rec.periodStart,
        periodEnd: rec.periodEnd,
        // 'payroll' = undesignated base pay: no line.
        designations:
          rec.kind === 'payroll'
            ? []
            : [{ kind: rec.kind, label: rec.label, amountPhp: t.amountPhp }],
      });
      if (res.ok) periodId = res.data.periodId;
      return res;
    });
    if (done) await onDone(periodId);
  };

  const link = async (t: UnrecordedTransfer) => {
    const rec = t.recommendation;
    if (rec.action !== 'link') return;
    const done = await run(t.transferId, () =>
      linkWiseUnrecorded({ companyId, transferId: t.transferId, paymentId: rec.paymentId }),
    );
    if (done) await onDone();
  };

  const ignore = async (t: UnrecordedTransfer, on: boolean) => {
    // Native prompt: one optional line of "why", Cancel backs out.
    const reason = on
      ? window.prompt(
          `Ignore ${peso(t.amountPhp)} to ${t.name}? It stays out of payroll records. Why (optional):`,
          '',
        )
      : '';
    if (reason === null) return;
    await run(t.transferId, () =>
      ignoreWiseUnrecorded({
        companyId,
        transferId: t.transferId,
        ignore: on,
        reason: reason || undefined,
      }),
    );
  };

  const live = rows.filter((r) => !hidden.includes(r.transferId));
  const open = live.filter((r) => r.status === 'new');
  const ignored = live.filter((r) => r.status === 'ignored');
  const shown = showIgnored ? [...open, ...ignored] : open;

  return (
    <div className="card" id="wise-unrecorded">
      <h2>
        Wise payments not in the app
        {open.length > 0 && <span className="muted"> · {open.length} to review</span>}
      </h2>
      <p className="sub">
        Transfers already <b>sent</b> from Wise to a contractor’s saved recipient that no payment
        here records — an advance, a bonus or any one-off paid from the Wise site. The app checks
        Wise every 6 hours and lists what it finds, with what it thinks each one is. Nothing is
        recorded until you choose.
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
        <button type="button" className="btn" disabled={busy !== null} onClick={check}>
          {busy === 'check' ? 'Checking Wise…' : 'Check Wise now'}
        </button>
        {ignored.length > 0 && (
          <label style={{ fontSize: 12 }}>
            <input
              type="checkbox"
              checked={showIgnored}
              onChange={(e) => setShowIgnored(e.target.checked)}
            />{' '}
            Show ignored ({ignored.length})
          </label>
        )}
      </div>

      <div aria-live="polite">
        {error && (
          <div className="banner error" style={{ marginTop: 10 }}>
            <span>{error}</span>
          </div>
        )}
        {checked && !error && (
          <p className="muted" style={{ fontSize: 12, marginTop: 10 }}>
            {checked}
          </p>
        )}
      </div>

      {shown.length === 0 && !error && !checked && (
        <p className="muted" style={{ fontSize: 12, marginTop: 10 }}>
          Nothing waiting — every sent transfer the check has seen is on a payment.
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
                <th scope="col">Recommended</th>
                <th scope="col" />
              </tr>
            </thead>
            <tbody>
              {shown.map((t) => {
                const rec = t.recommendation;
                const working = busy === t.transferId;
                return (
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
                      {t.status === 'ignored' ? (
                        <span className="muted">
                          Ignored{t.ignoreReason ? ` — ${t.ignoreReason}` : ''}
                        </span>
                      ) : (
                        <>
                          <b>
                            {rec.action === 'link'
                              ? `Link to their ${range(rec.periodStart, rec.periodEnd)} payment`
                              : rec.action === 'record'
                                ? `Record as ${rec.label ?? RECORD_KIND_LABEL[rec.kind]}${
                                    rec.kind === 'payroll'
                                      ? ` for ${range(rec.periodStart, rec.periodEnd)}`
                                      : ''
                                  }`
                                : 'Needs your call'}
                          </b>
                          <div className="muted" style={{ fontSize: 11 }}>
                            {rec.why}
                          </div>
                        </>
                      )}
                    </td>
                    <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                      {t.status === 'ignored' ? (
                        <button
                          type="button"
                          className="btn ghost sm"
                          disabled={busy !== null}
                          onClick={() => ignore(t, false)}
                        >
                          Restore
                        </button>
                      ) : (
                        <>
                          {rec.action === 'link' && (
                            <button
                              type="button"
                              className="btn sm"
                              disabled={busy !== null}
                              onClick={() => link(t)}
                            >
                              {working ? 'Linking…' : 'Link'}
                            </button>
                          )}
                          {rec.action === 'record' && (
                            <button
                              type="button"
                              className="btn sm"
                              disabled={busy !== null}
                              onClick={() => record(t)}
                            >
                              {working ? 'Recording…' : 'Record'}
                            </button>
                          )}{' '}
                          <button
                            type="button"
                            className="btn ghost sm"
                            disabled={busy !== null}
                            onClick={() => onImport(t)}
                          >
                            {rec.action === 'review' ? 'Record…' : 'Change…'}
                          </button>{' '}
                          <button
                            type="button"
                            className="btn ghost sm"
                            disabled={busy !== null}
                            onClick={() => ignore(t, true)}
                          >
                            Ignore
                          </button>
                        </>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
};
