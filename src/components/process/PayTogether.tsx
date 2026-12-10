'use client';

/**
 * PayTogether — pay every locked run on the Process list in one go, so the
 * owner funds once instead of once per run (owner, 2026-12-10).
 *
 * DEFAULT route: ONE Wise import file for all the runs (Wise → Batch payments).
 * It keys on the recipient UUID, so it takes everyone — also the people paid to
 * a Wise account. Opening the banner makes NO call to Wise.
 *
 * The Wise API drafts are an explicit, owner-only choice ("Use Wise API drafts
 * instead…"), never the default (owner, 2026-12-10). Only then are the saved
 * recipients checked with Wise; whoever the API cannot draft is left out by name
 * with the reason, and a row that still fails can be retried into the SAME
 * batch group. Drafts only: default recipient, locked net, one transfer per
 * payment row (a contractor on two runs gets two). A failed row never reached
 * Wise — there is nothing to remove.
 */

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { useToast } from '@/components/ui/Toast';
import type { ProcessPayment } from '@/db/queries/payroll';
import { peso } from '@/lib/format';
import { downloadCsv } from '@/lib/payroll/bank-export';
import { OFF_CYCLE_LABEL } from '@/lib/payroll/batch-window';
import { buildWiseBatch } from '@/lib/payroll/wise-batch';
import { draftBlocker, WISE_ACCOUNT_REASON } from '@/lib/wise/draft-error';
import { logPayfileDownload } from '@/server/actions/audit';
import { getProcessPayments } from '@/server/actions/payroll';
import { wiseBatch, wiseCancelDrafts, wiseVerifyPeriodRecipients } from '@/server/actions/wise';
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
    // The import-file route: every Wise row still waiting, whatever the API can
    // do with it. Never a drafted or paid row (that pays twice), never a held one.
    fileRows: unpaid.filter((p) => p.payoutMethod === 'wise' && !p.wiseTransferId && !p.holdReason),
    // Already drafted through the API and not paid yet — in neither route again.
    drafted: unpaid.filter((p) => p.payoutMethod === 'wise' && p.wiseTransferId),
    totalPhp: rows.reduce((s, r) => s + Number(r.amount), 0),
    leftOut: waiting.length - ready.length,
    notWise: unpaid.filter((p) => p.payoutMethod !== 'wise').length,
    onSeveralRuns: rows.length - new Set(rows.map((r) => r.workerId)).size,
  };
};

/**
 * The combined runs read as ONE pay list: one line per contractor, their amount
 * on each run, the total, and where that money stands. Paid rows are kept — a
 * single run's pay list shows them too.
 */
export const summarizeCombined = (payments: ProcessPayment[], runOf: Record<string, string>) => {
  const rows = new Map<
    string,
    {
      workerId: string;
      name: string;
      via: string;
      byRun: Record<string, number>;
      total: number;
      states: Set<'paid' | 'held' | 'drafted' | 'waiting'>;
    }
  >();
  for (const p of payments) {
    const row = rows.get(p.workerId) ?? {
      workerId: p.workerId,
      name: p.name,
      via: p.payoutMethod ?? '—',
      byRun: {},
      total: 0,
      states: new Set(),
    };
    const run = runOf[p.paymentId] ?? '';
    row.byRun[run] = (row.byRun[run] ?? 0) + (p.netPhp ?? 0);
    row.total += p.netPhp ?? 0;
    row.states.add(
      p.paidAt ? 'paid' : p.holdReason ? 'held' : p.wiseTransferId ? 'drafted' : 'waiting',
    );
    rows.set(p.workerId, row);
  }
  return [...rows.values()]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(({ states, ...r }) => ({
      ...r,
      // One word when every payment agrees; otherwise say so — never round a
      // half-paid person up to "paid".
      status: states.size === 1 ? ([...states][0] as string) : [...states].sort().join(' + '),
    }));
};

const sumNet = (rows: readonly { netPhp: number }[]) => rows.reduce((s, r) => s + r.netPhp, 0);

const reasonText = (error: string) =>
  error === 'wisetag_unsupported' ? WISE_ACCOUNT_REASON : error.slice(0, 200);

type Plan = ReturnType<typeof planCombinedBatch> & {
  runOf: Record<string, string>;
  payments: ProcessPayment[];
};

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

export function PayTogether({
  periods,
  companyId,
  isOwner,
}: {
  periods: ReadyPeriod[];
  companyId: string;
  /** wiseBatch is OWNER-gated; the file route is open to every admin. */
  isOwner: boolean;
}) {
  const { notify } = useToast();
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [plan, setPlan] = useState<Plan | null>(null);
  // The owner asked for the API drafts in this banner — never set by default.
  const [viaApi, setViaApi] = useState(false);
  const [failed, setFailed] = useState<{ groupId: string; rows: Failed[] } | null>(null);
  // The file's funding currency; the payout is always PHP (as on each run's own page).
  const [srcCcy, setSrcCcy] = useState('USD');
  const [fileTaken, setFileTaken] = useState(false);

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
      const next = planCombinedBatch(all);
      if (next.fileRows.length === 0 && next.drafted.length === 0) {
        notify('No Wise contractors are waiting to be paid on these runs.', { type: 'warn' });
        return;
      }
      setPlan({ ...next, runOf, payments: all });
      setViaApi(false);
      setFileTaken(false);
    } finally {
      setBusy(false);
    }
  };

  /**
   * Cancel the unfunded API drafts these runs hold, so everyone goes on ONE
   * import file. Wise is asked per draft; a funded one is refused and left alone.
   */
  const cancelDrafts = async ({ drafted }: Plan) => {
    if (
      !window.confirm(
        `Cancel ${drafted.length} unfunded draft transfer(s) in Wise?\n\nThey have never held money, so nothing moves. Any draft you already funded is left alone. Afterwards these people are in the Wise import file with everyone else.`,
      )
    )
      return;
    setBusy(true);
    try {
      const r = await wiseCancelDrafts(drafted.map((p) => p.paymentId));
      if (!r.ok) {
        notify(r.error, { type: 'error', persistent: true });
        return;
      }
      const kept = r.data.filter((x) => x.error);
      notify(
        `Cancelled ${r.data.length - kept.length} draft(s) in Wise.${
          kept.length
            ? ` ${kept.length} NOT cancelled: ${kept
                .map(
                  (x) =>
                    `${drafted.find((p) => p.paymentId === x.paymentId)?.name ?? x.paymentId} (${x.error})`,
                )
                .join('; ')}.`
            : ''
        }`,
        { type: kept.length ? 'error' : 'success', persistent: kept.length > 0 },
      );
      router.refresh();
      await load();
    } finally {
      setBusy(false);
    }
  };

  /**
   * The owner CHOSE the API route. Only now ask Wise about every saved
   * recipient, so someone the API cannot draft is left out up front instead of
   * failing in the batch.
   */
  const openApi = async (p: Plan) => {
    setBusy(true);
    try {
      const blockers: Record<string, string> = {};
      for (const run of periods) {
        const r = await wiseVerifyPeriodRecipients(run.id);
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
      setPlan({ ...p, ...planCombinedBatch(p.payments, blockers) });
      setViaApi(true);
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

  /** The Wise import file for these runs — everyone waiting, or only `only` (payment ids). */
  const fileFor = ({ fileRows }: Plan, only?: readonly string[]) =>
    buildWiseBatch(
      fileRows
        .filter((p) => !only || only.includes(p.paymentId))
        .map((p) => ({
          paymentId: p.paymentId,
          name: p.name,
          email: p.workerEmail,
          netPhp: p.netPhp ?? 0,
          payoutMethod: p.payoutMethod,
          wiseRecipientUuid: p.wiseRecipientUuid,
        })),
      {
        periodStart: periods.map((p) => p.periodStart).sort()[0] ?? '',
        periodEnd:
          periods
            .map((p) => p.periodEnd)
            .sort()
            .at(-1) ?? '',
        sourceCurrency: srcCcy,
      },
    );

  const downloadFile = (p: Plan, only?: readonly string[]) => {
    const { csv, filename, included, dropped } = fileFor(p, only);
    // ponytail: this guard only remembers this page view. Each run's own page
    // reads the download record below and warns across admins and machines.
    if (
      fileTaken &&
      !window.confirm(
        'You already downloaded a Wise file for these runs. Uploading both pays people twice. Download again?',
      )
    )
      return;
    downloadCsv(csv, filename);
    setFileTaken(true);
    // One record per run, so each run's own page shows its file was taken.
    for (const run of periods) {
      const mine = included.filter((r) => p.runOf[r.paymentId] === run.id);
      if (mine.length > 0)
        void logPayfileDownload({
          periodId: run.id,
          companyId,
          kind: 'wise',
          rows: mine.length,
          totalPhp: sumNet(mine),
        });
    }
    notify(
      `Downloaded ${included.length} row(s) · ${peso(sumNet(included))}. Upload it in Wise → Batch payments and fund it there.${
        dropped.length
          ? ` NOT in the file: ${dropped.map((d) => `${d.name} (${d.reason})`).join('; ')}.`
          : ''
      } Do not also create Wise API drafts for the same people — that pays them twice.`,
      { type: dropped.length ? 'warn' : 'success', persistent: true },
    );
    // The whole list went into the file: close the banner so API drafts for the same people are not one click away.
    if (!only) setPlan(null);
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
    <div className="banner error" style={{ marginTop: 12 }}>
      <div>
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
    </div>
  );

  if (!plan)
    return (
      <>
        <p style={{ margin: '12px 0 0' }}>
          <button type="button" className="btn sm" disabled={busy} onClick={load}>
            {busy ? 'Loading…' : `Pay all ${periods.length} runs together…`}
          </button>{' '}
          <span className="muted">
            One Wise import file to upload and fund, instead of {periods.length}.
          </span>
        </p>
        {failedList}
      </>
    );

  const blockedIds = plan.blocked.map((b) => b.paymentId);
  const fileAll = fileFor(plan);
  const fileLeftOut = fileFor(plan, blockedIds);
  const summary = summarizeCombined(plan.payments, plan.runOf);
  const grand = summary.reduce((t, r) => t + r.total, 0);
  const runLabel = (p: ReadyPeriod) =>
    p.kind === 'off_cycle'
      ? OFF_CYCLE_LABEL[p.runType ?? 'standard']
      : `${p.periodStart} → ${p.periodEnd}`;

  return (
    <>
      <div className="banner" style={{ marginTop: 12 }}>
        <div>
          <span>
            <b>
              {fileAll.included.length} Wise payment(s) · {peso(sumNet(fileAll.included))}
            </b>{' '}
            waiting across {periods.length} runs. Download one file, upload it in Wise → Batch
            payments, and fund it there.
            {fileAll.dropped.length > 0 &&
              ` NOT in the file: ${fileAll.dropped.map((d) => `${d.name} (${d.reason})`).join('; ')}.`}
            {plan.drafted.length > 0 &&
              ` ${plan.drafted.length} more already have a Wise draft transfer and are NOT in the file — fund those drafts in Wise, or cancel them to put everyone in one file.`}
            {plan.notWise > 0 &&
              ` ${plan.notWise} row(s) are not paid by Wise — they stay on each run's own pay list.`}
          </span>
          <div style={{ marginTop: 8 }}>
            <button
              type="button"
              className="btn sm"
              disabled={busy || fileAll.included.length === 0}
              onClick={() => downloadFile(plan)}
              title="Every Wise contractor still waiting on these runs, keyed by recipient UUID."
            >
              Download Wise import file ({fileAll.included.length})
            </button>{' '}
            <label className="muted" style={{ fontSize: 12 }}>
              Funded from{' '}
              <select
                value={srcCcy}
                onChange={(e) => setSrcCcy(e.target.value)}
                style={{ padding: '2px 4px', fontSize: 12 }}
              >
                <option value="USD">USD</option>
                <option value="PHP">PHP</option>
              </select>
            </label>{' '}
            <button
              type="button"
              className="btn ghost sm"
              disabled={busy}
              onClick={() => setPlan(null)}
            >
              Cancel
            </button>
          </div>
          {isOwner && plan.drafted.length > 0 && (
            <p style={{ margin: '8px 0 0', fontWeight: 400 }}>
              <button
                type="button"
                className="btn ghost sm"
                disabled={busy}
                onClick={() => cancelDrafts(plan)}
                title="Cancels each unfunded draft in Wise and frees its row, so it joins the import file. A funded draft is left alone."
              >
                {busy
                  ? 'Working…'
                  : `Cancel the ${plan.drafted.length} Wise draft(s) — put everyone in one file`}
              </button>
            </p>
          )}
          {/* The API route: owner-only, and only when asked for. */}
          {isOwner && !viaApi && plan.items.length > 0 && (
            <p style={{ margin: '8px 0 0', fontWeight: 400 }}>
              <button
                type="button"
                className="btn ghost sm"
                disabled={busy}
                onClick={() => openApi(plan)}
                title="Checks the saved recipients with Wise, then shows what would be drafted. Nothing is created until you confirm."
              >
                {busy ? 'Checking with Wise…' : 'Use Wise API drafts instead…'}
              </button>
            </p>
          )}
          {viaApi && (
            <div style={{ marginTop: 8, fontWeight: 400 }}>
              <b>
                Wise API drafts: {plan.items.length} transfer(s) · {peso(plan.totalPhp)}
              </b>{' '}
              in one Wise batch. Drafts only — you fund it in Wise.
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
                  .
                </>
              )}
              {plan.onSeveralRuns > 0 &&
                ` ${plan.onSeveralRuns} transfer(s) go to someone already in this batch (one per run).`}
              {plan.leftOut > 0 &&
                ` ${plan.leftOut} Wise row(s) left out (held or no recipient ID) — open that run to fix.`}{' '}
              <button
                type="button"
                className="btn ghost sm"
                disabled={busy || plan.items.length === 0}
                onClick={() => create(plan)}
              >
                {busy ? 'Creating…' : `Create ${plan.items.length} Wise API draft(s)`}
              </button>{' '}
              {fileLeftOut.included.length > 0 && plan.items.length > 0 && (
                <button
                  type="button"
                  className="btn ghost sm"
                  disabled={busy}
                  onClick={() => downloadFile(plan, blockedIds)}
                  title="Only the people the API cannot draft — use it alongside the API drafts for everyone else."
                >
                  File for the {fileLeftOut.included.length} left out only
                </button>
              )}
            </div>
          )}
        </div>
      </div>
      {/* The runs as ONE pay list — what a single run's own page would show. */}
      <h3 style={{ margin: '4px 0' }}>Combined pay list — {periods.length} runs</h3>
      <p className="sub" style={{ marginTop: 0 }}>
        {summary.length} contractor(s) · {plan.payments.length} payment(s) — total{' '}
        <b>{peso(grand)}</b>. Contractors are paid in PHP.
      </p>
      <div className="table-scroll">
        <table aria-label="Combined pay list">
          <thead>
            <tr>
              <th scope="col">Contractor</th>
              <th scope="col">Via</th>
              {periods.map((p) => (
                <th scope="col" key={p.id} style={{ textAlign: 'right' }}>
                  {runLabel(p)}
                </th>
              ))}
              <th scope="col" style={{ textAlign: 'right' }}>
                Total
              </th>
              <th scope="col">Status</th>
            </tr>
          </thead>
          <tbody>
            {summary.map((r) => (
              <tr key={r.workerId}>
                <td className="card-title">
                  <Link href={`/contractors/${r.workerId}`}>{r.name}</Link>
                </td>
                <td data-label="Via">{r.via}</td>
                {periods.map((p) => (
                  <td key={p.id} data-label={runLabel(p)} style={{ textAlign: 'right' }}>
                    {r.byRun[p.id] == null ? '—' : peso(r.byRun[p.id] ?? 0)}
                  </td>
                ))}
                <td data-label="Total" style={{ textAlign: 'right' }}>
                  <b>{peso(r.total)}</b>
                </td>
                <td data-label="Status">{r.status}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <th scope="row" colSpan={2}>
                Total
              </th>
              {periods.map((p) => (
                <td key={p.id} style={{ textAlign: 'right' }}>
                  <b>{peso(summary.reduce((t, r) => t + (r.byRun[p.id] ?? 0), 0))}</b>
                </td>
              ))}
              <td style={{ textAlign: 'right' }}>
                <b>{peso(grand)}</b>
              </td>
              <td />
            </tr>
          </tfoot>
        </table>
      </div>
    </>
  );
}
