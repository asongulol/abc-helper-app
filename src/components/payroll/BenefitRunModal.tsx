'use client';

/**
 * Benefit run picker — who goes on a bonus / 13th-month / health-allowance run,
 * and for how much (owner decisions 2026-11-30; service in
 * src/server/benefit-runs.ts).
 *
 * The server quotes the candidates with a formula pre-fill and re-prices on
 * add, so everything here is a convenience: an amount that differs from the
 * pre-fill asks for a reason (a bonus pre-fills at ₱0, so it always does). To
 * change a line already on the run, remove it and add it again.
 *
 * With `target` the lines are STACKED onto that open batch — the regular
 * payroll, the sessions batch or another benefit run — so the contractor gets
 * one transfer for everything on it (owner, 2026-12-08).
 */

import { useCallback, useEffect, useState } from 'react';
import { BenefitTagRow } from '@/components/payroll/BenefitTagRow';
import { Modal } from '@/components/ui/Modal';
import { Spinner } from '@/components/ui/Spinner';
import { useToast } from '@/components/ui/Toast';
import { fmtDate, peso } from '@/lib/format';
import type { BenefitBasis, ThirteenthPortion } from '@/lib/pay/benefit-runs';
import { OFF_CYCLE_LABEL } from '@/lib/payroll/batch-window';
import {
  addToBenefitRun,
  getBenefitRunQuote,
  removeOffCyclePayItem,
} from '@/server/actions/payroll';
import type { BenefitRunQuote } from '@/server/benefit-runs';

interface BenefitRunModalProps {
  companyId: string;
  runType: BenefitBasis;
  /** Stack onto this open batch instead of the run type's own. */
  target?: { periodId: string; label: string } | null;
  onClose: () => void;
  /** After an add or remove — `batchId` is the run's batch, to jump into. */
  onSaved: (batchId: string | null) => void;
}

type Pick = { on: boolean; amount: string; reason: string };

/** What stops a ticked row from being added, or null. Mirrors the server. */
export const benefitPickProblem = (prefillPhp: number, pick: Pick): string | null => {
  const amt = Number(pick.amount);
  if (!Number.isFinite(amt) || Math.round(amt * 100) <= 0) return 'Enter an amount above ₱0.';
  if (Math.round(amt * 100) !== Math.round(prefillPhp * 100) && !pick.reason.trim())
    return prefillPhp > 0 ? 'Give a reason for the changed amount.' : 'Add a note.';
  return null;
};

const BENEFIT_NAME: Record<BenefitBasis, string> = {
  bonus: 'Bonus',
  thirteenth: '13th month',
  ha: 'Health allowance',
};

const sectionStyle: React.CSSProperties = {
  borderTop: '1px solid var(--border)',
  paddingTop: 10,
  marginTop: 10,
};

export const BenefitRunModal = ({
  companyId,
  runType,
  target = null,
  onClose,
  onSaved,
}: BenefitRunModalProps) => {
  const periodId = target?.periodId;
  const { notify } = useToast();
  const [portion, setPortion] = useState<ThirteenthPortion>('half');
  const [quote, setQuote] = useState<BenefitRunQuote | null>(null);
  const [picks, setPicks] = useState<Record<string, Pick>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    const res = await getBenefitRunQuote({ companyId, runType, portion, periodId });
    if (!res.ok) {
      setError(res.error);
      return null;
    }
    setQuote(res.data);
    // Fresh pre-fills every load: ticked when the formula says something is owed.
    setPicks(
      Object.fromEntries(
        res.data.candidates
          .filter((c) => c.onRunPhp === null)
          .map((c) => [
            c.workerId,
            {
              on: c.prefillPhp > 0,
              amount: c.prefillPhp > 0 ? String(c.prefillPhp) : '',
              reason: '',
            },
          ]),
      ),
    );
    return res.data;
  }, [companyId, runType, portion, periodId]);

  useEffect(() => {
    load();
  }, [load]);

  const patch = (workerId: string, p: Partial<Pick>) =>
    setPicks((prev) => {
      const cur = prev[workerId];
      return cur ? { ...prev, [workerId]: { ...cur, ...p } } : prev;
    });

  const open = (quote?.candidates ?? []).filter((c) => c.onRunPhp === null);
  const chosen = open.filter((c) => picks[c.workerId]?.on);
  const problems = chosen.filter((c) => {
    const p = picks[c.workerId];
    return !p || benefitPickProblem(c.prefillPhp, p) !== null;
  });
  const total = chosen.reduce((s, c) => s + (Number(picks[c.workerId]?.amount) || 0), 0);

  const handleAdd = async () => {
    setError('');
    setBusy(true);
    try {
      const res = await addToBenefitRun({
        companyId,
        runType,
        portion,
        periodId,
        lines: chosen.map((c) => ({
          workerId: c.workerId,
          amountPhp: Number(picks[c.workerId]?.amount),
          reason: picks[c.workerId]?.reason.trim() || undefined,
        })),
      });
      if (!res.ok) {
        setError(res.error);
        return;
      }
      notify(`Added ${res.data.count} contractor(s) · ${peso(res.data.totalPhp)}.`, {
        type: 'success',
      });
      onSaved(res.data.batchId);
      onClose();
    } finally {
      setBusy(false);
    }
  };

  const handleRemove = async (itemId: string, name: string) => {
    // ponytail: window.prompt for the reason; an inline field if it grates.
    const reason =
      runType === 'bonus'
        ? undefined
        : window.prompt(`Reason for removing ${name} from this run?`)?.trim();
    if (runType !== 'bonus' && !reason) return;
    setError('');
    setBusy(true);
    try {
      const res = await removeOffCyclePayItem({ companyId, itemId, reason });
      if (!res.ok) {
        setError(res.error);
        return;
      }
      notify(`${name} removed.`, { type: 'success' });
      const q = await load();
      onSaved(q?.batchId ?? null);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title={target ? `${BENEFIT_NAME[runType]} → ${target.label}` : OFF_CYCLE_LABEL[runType]}
      onClose={onClose}
      maxWidth={760}
    >
      {quote === null ? (
        error ? null : (
          <div style={{ textAlign: 'center', padding: 24 }}>
            <Spinner />
          </div>
        )
      ) : (
        <>
          {target ? (
            <p className="muted" style={{ fontSize: 12, margin: '4px 0 0' }}>
              Added <b>on top of {target.label}</b> — each contractor gets one payment for
              everything on that batch.
            </p>
          ) : (
            <p className="muted" style={{ fontSize: 12, margin: '4px 0 0' }}>
              Run date <b>{fmtDate(quote.runDate)}</b> ·{' '}
              {quote.batchId ? 'adds to the open run' : 'the first add creates the run'}. Paid as
              its own batch — lock and pay it like any other.
            </p>
          )}

          {runType === 'thirteenth' && (
            <div style={{ display: 'flex', gap: 6, marginTop: 10, alignItems: 'center' }}>
              <span className="section-label">Pre-fill</span>
              {(['half', 'full'] as const).map((p) => (
                <button
                  key={p}
                  type="button"
                  className={`btn sm ${portion === p ? '' : 'ghost'}`}
                  aria-pressed={portion === p}
                  disabled={busy}
                  onClick={() => setPortion(p)}
                >
                  {p === 'half' ? 'Half (one tick)' : 'Full year'}
                </button>
              ))}
            </div>
          )}

          {quote.warnings.length > 0 && (
            <div className="banner" style={{ marginTop: 10, fontSize: 12 }}>
              <span>{quote.warnings.join(' ')}</span>
            </div>
          )}

          {quote.lines.length > 0 && (
            <div style={sectionStyle}>
              <span className="section-label">{target ? 'On this batch' : 'On this run'}</span>
              <table aria-label="Lines on this run" style={{ marginTop: 6 }}>
                <tbody>
                  {quote.lines.map((l) => (
                    <tr key={l.itemId}>
                      <td>
                        <b>{l.name}</b>
                        {l.note && (
                          <div className="muted" style={{ fontSize: 11 }}>
                            {l.note}
                          </div>
                        )}
                      </td>
                      <td style={{ textAlign: 'right' }}>{peso(l.amountPhp)}</td>
                      <td style={{ textAlign: 'right' }}>
                        <button
                          type="button"
                          className="btn ghost sm"
                          disabled={busy}
                          onClick={() => handleRemove(l.itemId, l.name)}
                        >
                          Remove
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <div style={sectionStyle}>
            <span className="section-label">Add contractors</span>
            {open.length === 0 ? (
              <p className="muted" style={{ fontSize: 12, margin: '6px 0 0' }}>
                {quote.candidates.length > 0
                  ? 'Everyone eligible is already on it.'
                  : 'No eligible contractors for this run.'}
              </p>
            ) : (
              <div className="table-scroll" style={{ maxHeight: 340, overflowY: 'auto' }}>
                <table aria-label="Contractors to add">
                  <thead>
                    <tr>
                      <th scope="col" />
                      <th scope="col">Contractor</th>
                      <th scope="col">Paid this year</th>
                      <th scope="col">Amount (₱)</th>
                      <th scope="col">{runType === 'bonus' ? 'Note' : 'Reason if changed'}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {open.map((c) => {
                      const p = picks[c.workerId];
                      if (!p) return null;
                      const problem = p.on ? benefitPickProblem(c.prefillPhp, p) : null;
                      return (
                        <tr key={c.workerId}>
                          <td>
                            <input
                              type="checkbox"
                              checked={p.on}
                              aria-label={`Include ${c.name}`}
                              onChange={(e) => patch(c.workerId, { on: e.target.checked })}
                            />
                          </td>
                          <td>
                            {c.name}
                            <BenefitTagRow tags={c.tags} />
                            {runType !== 'bonus' && (
                              <div className="muted" style={{ fontSize: 11 }}>
                                {c.partTime
                                  ? 'Part-time — not entitled; needs a reason'
                                  : `pre-fill ${peso(c.prefillPhp)}`}
                              </div>
                            )}
                          </td>
                          <td data-label="Paid this year">
                            {c.paidEarlyOn
                              ? `Paid early ${fmtDate(c.paidEarlyOn)}`
                              : peso(c.paidThisYearPhp)}
                          </td>
                          <td>
                            <input
                              type="number"
                              min="0"
                              step="0.01"
                              value={p.amount}
                              aria-label={`Amount for ${c.name}`}
                              onChange={(e) =>
                                patch(c.workerId, { amount: e.target.value, on: true })
                              }
                              style={{ width: 110 }}
                            />
                          </td>
                          <td>
                            <input
                              type="text"
                              maxLength={500}
                              value={p.reason}
                              aria-label={`Reason for ${c.name}`}
                              aria-invalid={problem !== null}
                              onChange={(e) => patch(c.workerId, { reason: e.target.value })}
                              style={{ width: '100%', minWidth: 140 }}
                            />
                            {problem && (
                              <div style={{ fontSize: 11, color: 'var(--bad)' }}>{problem}</div>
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
        </>
      )}

      {error && (
        <div className="banner error" style={{ marginTop: 10 }}>
          <span>{error}</span>
        </div>
      )}

      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 14 }}>
        <button type="button" className="btn ghost" onClick={onClose} disabled={busy}>
          Close
        </button>
        <button
          type="button"
          className="btn"
          disabled={busy || chosen.length === 0 || problems.length > 0}
          onClick={handleAdd}
        >
          {busy ? 'Working…' : `Add ${chosen.length} · ${peso(total)}`}
        </button>
      </div>
    </Modal>
  );
};
