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
 */

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { useToast } from '@/components/ui/Toast';
import type { ProcessPayment } from '@/db/queries/payroll';
import { peso } from '@/lib/format';
import { failedDraftLines } from '@/lib/wise/draft-error';
import { getProcessPayments } from '@/server/actions/payroll';
import { wiseBatch } from '@/server/actions/wise';
import type { ReadyPeriod } from './ProcessShell';
import { toRows } from './WisePayoutsPanel';

/** What one combined batch would draft, and what it leaves on each run's own pay list. */
export const planCombinedBatch = (payments: ProcessPayment[]) => {
  const unpaid = payments.filter((p) => !p.paidAt);
  const waiting = toRows(unpaid).filter((r) => !r.transferId);
  // Same rule as the per-run panel's pre-ticked rows (held / no recipient are out).
  const rows = waiting.filter((r) => r.include && r.recipientId && Number(r.amount) > 0);
  return {
    items: rows.map((r) => ({ paymentId: r.paymentId })),
    names: Object.fromEntries(rows.map((r) => [r.paymentId, r.name])),
    totalPhp: rows.reduce((s, r) => s + Number(r.amount), 0),
    leftOut: waiting.length - rows.length,
    notWise: unpaid.filter((p) => p.payoutMethod !== 'wise').length,
    onSeveralRuns: rows.length - new Set(rows.map((r) => r.workerId)).size,
  };
};

type Plan = ReturnType<typeof planCombinedBatch>;

export function PayTogether({ periods, companyId }: { periods: ReadyPeriod[]; companyId: string }) {
  const { notify } = useToast();
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [plan, setPlan] = useState<Plan | null>(null);

  const load = async () => {
    setBusy(true);
    try {
      const all: ProcessPayment[] = [];
      for (const p of periods) {
        const r = await getProcessPayments({ periodId: p.id, companyId });
        // Never plan from a partial list — a run that failed to load would be silently left out.
        if (!r.ok) {
          notify(r.error, { type: 'error', persistent: true });
          return;
        }
        all.push(...r.data.payments);
      }
      const next = planCombinedBatch(all);
      if (next.items.length === 0) {
        notify('No Wise contractors are waiting for a draft transfer on these runs.', {
          type: 'warn',
        });
        return;
      }
      setPlan(next);
    } finally {
      setBusy(false);
    }
  };

  const create = async ({ items, names }: Plan) => {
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
      const failed = r.data.results.filter((x) => x.error != null).length;
      notify(
        `Created one Wise batch with ${drafted} draft transfer(s)${failed ? `, ${failed} failed (${failedDraftLines(r.data.results, (id) => names[id])})` : ''}. No money has moved — review, complete, and FUND the batch in Wise (group ${r.data.batchGroupId}).`,
        { type: failed ? 'error' : 'success', persistent: failed > 0 },
      );
      setPlan(null);
      router.refresh();
    } finally {
      setBusy(false);
    }
  };

  if (!plan)
    return (
      <p style={{ margin: '12px 0 0' }}>
        <button type="button" className="btn sm" disabled={busy} onClick={load}>
          {busy ? 'Checking…' : `Pay all ${periods.length} runs in one Wise batch…`}
        </button>{' '}
        <span className="muted">One batch to fund instead of {periods.length}.</span>
      </p>
    );

  return (
    <div className="banner" style={{ marginTop: 12 }}>
      <span>
        <b>
          {plan.items.length} draft transfer(s) · {peso(plan.totalPhp)}
        </b>{' '}
        across {periods.length} runs, in one Wise batch. Drafts only — you fund it in Wise.
        {plan.onSeveralRuns > 0 &&
          ` ${plan.onSeveralRuns} transfer(s) go to someone already in this batch (one per run).`}
        {plan.leftOut > 0 &&
          ` ${plan.leftOut} Wise row(s) left out (held or no recipient) — open that run to fix.`}
        {plan.notWise > 0 &&
          ` ${plan.notWise} row(s) are not paid by Wise — they stay on each run's own pay list.`}
      </span>{' '}
      <button type="button" className="btn sm" disabled={busy} onClick={() => create(plan)}>
        {busy ? 'Creating…' : `Create one Wise batch (${plan.items.length})`}
      </button>{' '}
      <button type="button" className="btn ghost sm" disabled={busy} onClick={() => setPlan(null)}>
        Cancel
      </button>
    </div>
  );
}
