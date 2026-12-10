'use client';

/**
 * PayTogether — one Wise batch group across every locked run on the Process
 * list, so the owner funds once instead of once per run (owner, 2026-12-10).
 *
 * DRAFTS ONLY, like WisePayoutsPanel: default recipient, locked net. Each
 * payment row still gets its own transfer, so everything downstream (reconcile,
 * each run flipping to paid) is unchanged — a contractor on two runs gets two
 * transfers inside the one batch. One transfer per person = stack the benefit
 * onto one batch before locking (+ Bonus / + 13th month in Calculate).
 *
 * Before anything is created, every saved recipient is checked with Wise and a
 * contractor the API cannot draft is LEFT OUT by name with the reason. A row
 * that still fails is listed under the button and can be retried into the SAME
 * batch group. A failed row never reached Wise — there is nothing to remove.
 */

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { useToast } from '@/components/ui/Toast';
import type { ProcessPayment } from '@/db/queries/payroll';
import { peso } from '@/lib/format';
import { draftBlocker, WISE_ACCOUNT_REASON } from '@/lib/wise/draft-error';
import { getProcessPayments } from '@/server/actions/payroll';
import { wiseBatch, wiseVerifyPeriodRecipients } from '@/server/actions/wise';
import type { ReadyPeriod } from './ProcessShell';
import { toRows } from './WisePayoutsPanel';

/**
 * What one combined batch would draft, and what it leaves on each run's own pay
 * list. `blockers` = workerId → why Wise cannot draft them (the pre-check).
 */
export const planCombinedBatch = (
  payments: ProcessPayment[],
  blockers: Record<string, string> = {},
) => {
  const unpaid = payments.filter((p) => !p.paidAt);
  const waiting = toRows(unpaid).filter((r) => !r.transferId);
  // Same rule as the per-run panel's pre-ticked rows (held / no recipient are out).
  const ready = waiting.filter((r) => r.include && r.recipientId && Number(r.amount) > 0);
  const rows = ready.filter((r) => !blockers[r.workerId]);
  return {
    items: rows.map((r) => ({ paymentId: r.paymentId })),
    // Every waiting row, so a failed or left-out one can be named and retried.
    byId: Object.fromEntries(ready.map((r) => [r.paymentId, r])),
    blocked: ready.flatMap((r) => {
      const reason = blockers[r.workerId];
      return reason ? [{ paymentId: r.paymentId, name: r.name, reason }] : [];
    }),
    totalPhp: rows.reduce((s, r) => s + Number(r.amount), 0),
    leftOut: waiting.length - ready.length,
    notWise: unpaid.filter((p) => p.payoutMethod !== 'wise').length,
    onSeveralRuns: rows.length - new Set(rows.map((r) => r.workerId)).size,
  };
};

const reasonText = (error: string) =>
  error === 'wisetag_unsupported' ? WISE_ACCOUNT_REASON : error.slice(0, 200);

type Plan = ReturnType<typeof planCombinedBatch> & { runOf: Record<string, string> };

/** A row the batch could not draft. `recipientId` = the saved recipient a retry tries first. */
type Failed = {
  paymentId: string;
  workerId: string;
  name: string;
  error: string;
  runId: string | undefined;
  recipientId: number | null;
  options: { id: number; label: string }[];
};

export function PayTogether({ periods, companyId }: { periods: ReadyPeriod[]; companyId: string }) {
  const { notify } = useToast();
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [plan, setPlan] = useState<Plan | null>(null);
  const [failed, setFailed] = useState<{ groupId: string; rows: Failed[] } | null>(null);

  const load = async () => {
    setBusy(true);
    try {
      const all: ProcessPayment[] = [];
      const runOf: Record<string, string> = {};
      for (const p of periods) {
        const r = await getProcessPayments({ periodId: p.id, companyId });
        // Never plan from a partial list — a run that failed to load would be silently left out.
        if (!r.ok) {
          notify(r.error, { type: 'error', persistent: true });
          return;
        }
        all.push(...r.data.payments);
        for (const pay of r.data.payments) runOf[pay.paymentId] = p.id;
      }
      if (planCombinedBatch(all).items.length === 0) {
        notify('No Wise contractors are waiting for a draft transfer on these runs.', {
          type: 'warn',
        });
        return;
      }
      // Ask Wise about every saved recipient BEFORE creating anything, so someone
      // the API cannot draft is left out up front instead of failing in the batch.
      const blockers: Record<string, string> = {};
      for (const p of periods) {
        const r = await wiseVerifyPeriodRecipients(p.id);
        if (!r.ok) {
          notify(`Could not check recipients with Wise: ${r.error}`, {
            type: 'error',
            persistent: true,
          });
          return;
        }
        for (const w of r.data) {
          const why = draftBlocker(w.checks);
          if (why) blockers[w.workerId] = why;
        }
      }
      setPlan({ ...planCombinedBatch(all, blockers), runOf });
    } finally {
      setBusy(false);
    }
  };

  const create = async ({ items, byId, runOf }: Plan) => {
    setBusy(true);
    try {
      const latest = periods
        .map((p) => p.periodEnd)
        .sort()
        .at(-1);
      const r = await wiseBatch(items, `Payroll ${latest}`);
      if (!r.ok) {
        notify(r.error, { type: 'error', persistent: true });
        return;
      }
      const drafted = r.data.results.filter((x) => x.transferId != null).length;
      const rows = r.data.results.flatMap((x): Failed[] => {
        const row = byId[x.paymentId];
        if (x.error == null || !row) return [];
        return [
          {
            paymentId: x.paymentId,
            workerId: row.workerId,
            name: row.name,
            error: x.error,
            runId: runOf[x.paymentId],
            recipientId: row.recipientId,
            options: row.recipients.flatMap((rec) =>
              rec.id == null ? [] : [{ id: rec.id, label: rec.label }],
            ),
          },
        ];
      });
      notify(
        `Created one Wise batch with ${drafted} draft transfer(s)${rows.length ? `, ${rows.length} failed — listed under the button` : ''}. No money has moved — review, complete, and FUND the batch in Wise (group ${r.data.batchGroupId}).`,
        { type: rows.length ? 'error' : 'success', persistent: rows.length > 0 },
      );
      setFailed(rows.length ? { groupId: r.data.batchGroupId, rows } : null);
      setPlan(null);
      router.refresh();
    } finally {
      setBusy(false);
    }
  };

  /** Draft one failed row again, into the batch group the rest already sit in. */
  const retry = async (groupId: string, f: Failed) => {
    setBusy(true);
    try {
      const r = await wiseBatch(
        [{ paymentId: f.paymentId, ...(f.recipientId ? { recipientId: f.recipientId } : {}) }],
        undefined,
        groupId,
      );
      const res = r.ok ? r.data.results[0] : undefined;
      if (res?.transferId != null) {
        notify(`${f.name} added to the same Wise batch as a draft transfer.`, { type: 'success' });
        setFailed((cur) => {
          const rows = cur?.rows.filter((x) => x.paymentId !== f.paymentId) ?? [];
          return cur && rows.length ? { ...cur, rows } : null;
        });
        router.refresh();
        return;
      }
      const error = r.ok ? (res?.error ?? 'not drafted') : r.error;
      notify(`${f.name} still failed: ${reasonText(error)}`, { type: 'error', persistent: true });
      setFailed(
        (cur) =>
          cur && {
            ...cur,
            rows: cur.rows.map((x) => (x.paymentId === f.paymentId ? { ...x, error } : x)),
          },
      );
    } finally {
      setBusy(false);
    }
  };

  const failedList = failed && (
    <div className="banner error" style={{ marginTop: 12, display: 'block' }}>
      <b>{failed.rows.length} row(s) were not drafted.</b> They never reached Wise, so there is
      nothing to remove from the batch — the rest is ready to fund. Retry adds the row to the same
      batch; or open the run to pay it another way and mark it paid.
      <ul style={{ margin: '8px 0', paddingLeft: 18 }}>
        {failed.rows.map((f) => (
          <li key={f.paymentId} style={{ marginBottom: 4 }}>
            <Link href={`/contractors/${f.workerId}`}>{f.name}</Link> — {reasonText(f.error)}{' '}
            {f.options.length > 1 && (
              <select
                aria-label={`Wise recipient for ${f.name}`}
                value={f.recipientId ?? ''}
                disabled={busy}
                onChange={(e) =>
                  setFailed(
                    (cur) =>
                      cur && {
                        ...cur,
                        rows: cur.rows.map((x) =>
                          x.paymentId === f.paymentId
                            ? { ...x, recipientId: Number(e.target.value) }
                            : x,
                        ),
                      },
                  )
                }
                style={{ padding: '3px 6px', fontSize: 13 }}
              >
                {f.options.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.label} (#{o.id})
                  </option>
                ))}
              </select>
            )}{' '}
            <button
              type="button"
              className="btn sm"
              disabled={busy}
              onClick={() => retry(failed.groupId, f)}
              title="Uses the recipients saved on the profile now — fix the profile first if that is what failed."
            >
              Retry into the same batch
            </button>{' '}
            {f.runId && (
              <Link className="btn ghost sm" href={`/process?period=${f.runId}`}>
                Open run
              </Link>
            )}
          </li>
        ))}
      </ul>
      <button type="button" className="btn ghost sm" onClick={() => setFailed(null)}>
        Dismiss
      </button>
    </div>
  );

  if (!plan)
    return (
      <>
        <p style={{ margin: '12px 0 0' }}>
          <button type="button" className="btn sm" disabled={busy} onClick={load}>
            {busy ? 'Checking with Wise…' : `Pay all ${periods.length} runs in one Wise batch…`}
          </button>{' '}
          <span className="muted">One batch to fund instead of {periods.length}.</span>
        </p>
        {failedList}
      </>
    );

  return (
    <div className="banner" style={{ marginTop: 12 }}>
      <span>
        <b>
          {plan.items.length} draft transfer(s) · {peso(plan.totalPhp)}
        </b>{' '}
        across {periods.length} runs, in one Wise batch. Drafts only — you fund it in Wise.
        {plan.blocked.length > 0 && (
          <>
            {' '}
            <b>{plan.blocked.length} left out — Wise cannot draft them:</b>{' '}
            {plan.blocked.map((b, i) => (
              <span key={b.paymentId}>
                {i > 0 && '; '}
                <Link href={`/process?period=${plan.runOf[b.paymentId]}`}>{b.name}</Link>{' '}
                {b.reason.replace(/\.$/, '')}
              </span>
            ))}
            . They stay on their run&apos;s own pay list.
          </>
        )}
        {plan.onSeveralRuns > 0 &&
          ` ${plan.onSeveralRuns} transfer(s) go to someone already in this batch (one per run).`}
        {plan.leftOut > 0 &&
          ` ${plan.leftOut} Wise row(s) left out (held or no recipient) — open that run to fix.`}
        {plan.notWise > 0 &&
          ` ${plan.notWise} row(s) are not paid by Wise — they stay on each run's own pay list.`}
      </span>{' '}
      <button
        type="button"
        className="btn sm"
        disabled={busy || plan.items.length === 0}
        onClick={() => create(plan)}
      >
        {busy ? 'Creating…' : `Create one Wise batch (${plan.items.length})`}
      </button>{' '}
      <button type="button" className="btn ghost sm" disabled={busy} onClick={() => setPlan(null)}>
        Cancel
      </button>
    </div>
  );
}
