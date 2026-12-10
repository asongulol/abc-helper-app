'use client';

/**
 * ProcessPay — the per-period pay-execution panel (legacy ProcessPayroll detail,
 * index.html ~9098). Opened from the Process & Pay list via "Open & pay".
 *
 * Wires the existing-but-uncalled pay actions into one screen so a locked batch
 * is actually payable from the app:
 *   - Pay list: channel pills (Wise/BPI/All), name-A→Z order, Print filtered view
 *   - Check Wise status  → wiseStatus
 *   - 1 · Manual Wise batch file → buildWiseBatch (Wise-only, double-pay guard)
 *   - 2 · Individual payment files → buildIndividualPayments (all methods)
 *   - Pay via Wise API   → wiseBatch (OWNER, drafts only), behind a confirm
 *   - 3 · Wise API drafts → WisePayoutsPanel, collapsed
 *     Both API routes are an explicit choice, never the default and never one
 *     click (owner, 2026-12-10); the batch file is the default.
 *   - Mark all paid / unpaid → markPaid / markAllUnpaid
 */

import Link from 'next/link';
import { Fragment, useMemo, useState, useTransition } from 'react';
import { Badge, EmptyState } from '@/components/ui';
import { ConfirmDangerModal } from '@/components/ui/ConfirmDangerModal';
import { useToast } from '@/components/ui/Toast';
import type { PayfileDownload } from '@/db/queries/audit';
import type { ProcessPayment } from '@/db/queries/payroll';
import { peso } from '@/lib/format';
import { downloadCsv } from '@/lib/payroll/bank-export';
import { OFF_CYCLE_LABEL } from '@/lib/payroll/batch-window';
import { buildIndividualPayments } from '@/lib/payroll/individual-payments';
import {
  isUnfundedWiseDraft,
  isUnpaidStatus,
  paymentStatusLabel,
  paymentStatusTone,
  payoutMethodLabel,
} from '@/lib/payroll/status-pills';
import { buildWiseBatch } from '@/lib/payroll/wise-batch';
import { logPayfileDownload } from '@/server/actions/audit';
import {
  getProcessPayments,
  markAllUnpaid,
  markPaid,
  setPaymentVia,
} from '@/server/actions/payroll';
import {
  type PeriodRecipientCheck,
  wiseBatch,
  wiseCancelDrafts,
  wiseStatus,
  wiseVerifyPeriodRecipients,
} from '@/server/actions/wise';
import { WisePayoutsPanel } from './WisePayoutsPanel';

type Channel = 'wise' | 'bpi' | 'other';

interface Props {
  period: {
    id: string;
    periodStart: string;
    periodEnd: string;
    payDate: string | null;
    state: string;
    kind?: 'regular' | 'off_cycle';
    runType?: string;
  };
  companyId: string;
  initialPayments: ProcessPayment[];
  /** wiseBatch is OWNER-gated; hide the API control for non-owners. */
  isOwner: boolean;
  /** Newest payment-file download per kind, from audit_log; null = read failed. */
  downloads: PayfileDownload[] | null;
  /**
   * Several locked runs paid TOGETHER on this one screen (owner, 2026-12-10:
   * "exactly the same as a regular payroll batch"). One line per payment, so
   * someone on two runs has two lines. `period` then carries the combined span.
   */
  runs?: { id: string; label: string }[];
}

const channelOf = (m: string | null): Channel =>
  m === 'wise' ? 'wise' : m === 'bpi' ? 'bpi' : 'other';
const sumPhp = (rows: readonly { netPhp: number | null }[]): number =>
  rows.reduce((s, p) => s + (p.netPhp != null ? Math.round(p.netPhp * 100) : 0), 0) / 100;
/** Local calendar day (not UTC) — the default for "when did you send it". */
const todayLocal = (): string => new Date().toLocaleDateString('en-CA');

export function ProcessPay({
  period,
  companyId,
  initialPayments,
  isOwner,
  downloads,
  runs,
}: Props) {
  // Every per-run call below (reload, download record, recipient check, mark
  // unpaid) goes run by run, so each run's own page and audit trail stay true.
  const runIds = runs ? runs.map((r) => r.id) : [period.id];
  const runKey = runIds.join('+');
  const { notify } = useToast();
  const [payments, setPayments] = useState(initialPayments);
  const [tab, setTab] = useState<Channel | 'all'>('all');
  const [busy, startBusy] = useTransition();
  const [confirm, setConfirm] = useState<null | 'paid' | 'unpaid'>(null);
  // Manual Wise batch file source currency (the funding balance). The TARGET is
  // always PHP — the file's amounts are pesos, so any other target overpays by
  // the FX rate; buildWiseBatch throws on one.
  const [srcCcy, setSrcCcy] = useState('USD');
  // Download records from audit_log (every admin, every machine). Prepended to
  // optimistically after each export so the stamp re-renders immediately.
  const [downloadLog, setDownloadLog] = useState(downloads);
  // Per-row mark-paid date entry: {paymentId, YYYY-MM-DD} while the row is open.
  const [dateFor, setDateFor] = useState<{ id: string; date: string } | null>(null);
  // Pre-flight: every Wise contractor's saved recipients checked against Wise.
  const [recipientChecks, setRecipientChecks] = useState<PeriodRecipientCheck[] | null>(null);
  const [verifying, setVerifying] = useState(false);
  // Row selection (payment ids). Empty = no narrowing: bulk actions and the
  // batch files cover the whole batch, as before.
  const [selected, setSelected] = useState<Set<string>>(new Set());

  const refresh = async () => {
    const all: ProcessPayment[] = [];
    let r = await getProcessPayments({ periodId: runIds[0] ?? period.id, companyId });
    for (const id of runIds.slice(1)) {
      if (!r.ok) break;
      all.push(...r.data.payments);
      r = await getProcessPayments({ periodId: id, companyId });
    }
    if (r.ok) {
      setPayments([...all, ...r.data.payments]);
      return;
    }
    // A silently failed refresh leaves the table showing pre-action state — say
    // so, otherwise a paid row still reads "unpaid" and gets paid again (RP-19).
    notify(`${r.error} The list below is out of date — reload the page.`, {
      type: 'error',
      persistent: true,
    });
  };

  const inChannel = (c: Channel) => payments.filter((p) => channelOf(p.payoutMethod) === c);
  // The rows on screen (channel tab). Bulk actions act on what you can see.
  const shown = useMemo(
    () => (tab === 'all' ? payments : payments.filter((p) => channelOf(p.payoutMethod) === tab)),
    [payments, tab],
  );
  // What Mark all paid and both batch files act on: the
  // visible rows, narrowed further by any row selection.
  const scoped = useMemo(
    () => (selected.size ? shown.filter((p) => selected.has(p.paymentId)) : shown),
    [shown, selected],
  );
  const wiseRows = scoped.filter((p) => channelOf(p.payoutMethod) === 'wise');
  const wiseMissingUuid = wiseRows.filter((p) => !p.wiseRecipientUuid);
  const toggleRow = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  // Build the batch file up front, not just on click: its `included` rows are
  // the only ones written, so its sum — NOT the sum of all Wise rows — is what
  // Wise shows after upload and what the owner funds against (RP-65).
  const wiseFile = useMemo(
    () =>
      buildWiseBatch(
        // Wizard decision 9: a held row never goes on the Wise batch.
        scoped
          .filter((p) => !p.holdReason)
          .map((p) => ({
            payPeriodId: p.payPeriodId,
            name: p.name,
            email: p.workerEmail,
            netPhp: p.netPhp ?? 0,
            payoutMethod: p.payoutMethod,
            wiseRecipientUuid: p.wiseRecipientUuid,
          })),
        {
          periodStart: period.periodStart,
          periodEnd: period.periodEnd,
          sourceCurrency: srcCcy,
        },
      ),
    [scoped, period.periodStart, period.periodEnd, srcCcy],
  );
  // The button's count must be the file's own count — the builder also drops
  // zero-net rows (RP-60), so a UUID tally would promise more than it writes.
  const wiseReady = wiseFile.included.length;
  const wiseFileTotal = sumPhp(wiseFile.included);
  const wiseDroppedTotal = sumPhp(wiseFile.dropped);
  // Default table order: contractor name A→Z.
  const shownSorted = [...shown].sort((a, b) => a.name.localeCompare(b.name));
  const someShownSelected = shown.some((p) => selected.has(p.paymentId));
  const allShownSelected = shown.length > 0 && shown.every((p) => selected.has(p.paymentId));
  const toggleAllShown = () =>
    setSelected((prev) => {
      const next = new Set(prev);
      for (const p of shown) {
        if (allShownSelected) next.delete(p.paymentId);
        else next.add(p.paymentId);
      }
      return next;
    });
  // Only draft/queued/failed rows are payable. `sent` and `reconciled` already
  // moved money — re-marking them overwrites their true send date (RP-08).
  const unpaid = scoped.filter((p) => isUnpaidStatus(p.status) && !p.holdReason);
  const unpaidIds = unpaid.map((p) => p.paymentId);
  // Of those, the ones whose Wise draft is still sitting unfunded (RP-58).
  const unfundedDrafts = unpaid.filter(isUnfundedWiseDraft).length;

  // Export stamp, two sources: the legacy per-browser localStorage key (survives
  // a failed audit write) and the audit_log record (survives a different admin,
  // machine or cleared profile — RP-59). Newest of the two wins.
  const stampKey = (kind: 'wise' | 'individual') => `payfile:${kind}:${runKey}`;
  const localStamp = (kind: 'wise' | 'individual'): string | null => {
    try {
      return window.localStorage.getItem(stampKey(kind));
    } catch {
      return null;
    }
  };
  const lastDownload = (kind: 'wise' | 'individual'): PayfileDownload | null => {
    const logged = downloadLog?.find((d) => d.kind === kind) ?? null;
    const local = localStamp(kind);
    if (local && (!logged || local > logged.at)) {
      return { kind, at: local, actor: null, byOther: false };
    }
    return logged;
  };
  /** "You downloaded" / "alice@x downloaded" — the guard must name who and when. */
  const who = (d: PayfileDownload) =>
    d.byOther ? (d.actor ?? 'Another admin') : d.actor ? 'You' : 'You (this browser)';

  const noteDownload = (
    kind: 'wise' | 'individual',
    rows: readonly { payPeriodId: string; netPhp: number | null }[],
  ) => {
    try {
      window.localStorage.setItem(stampKey(kind), new Date().toISOString());
    } catch {
      /* storage unavailable */
    }
    setDownloadLog((prev) => [
      { kind, at: new Date().toISOString(), actor: null, byOther: false },
      ...(prev ?? []).filter((d) => d.kind !== kind),
    ]);
    // Best-effort, like every other logEvent call — never block the download.
    for (const id of runIds) {
      const mine = rows.filter((r) => r.payPeriodId === id);
      if (mine.length > 0)
        void logPayfileDownload({
          periodId: id,
          companyId,
          kind,
          rows: mine.length,
          totalPhp: sumPhp(mine),
        });
    }
  };

  const downloadNote = (kind: 'wise' | 'individual') => {
    const d = lastDownload(kind);
    return (
      <>
        {d && (
          <span className="pill warn" style={{ marginLeft: 8 }}>
            {who(d)} downloaded this {new Date(d.at).toLocaleDateString()}
          </span>
        )}
        {/* Say when the guard is blind rather than implying "never downloaded". */}
        {downloadLog === null && (
          <span className="muted" style={{ marginLeft: 8, fontSize: 12 }}>
            Couldn&apos;t check whether another admin already downloaded this.
          </span>
        )}
      </>
    );
  };

  const title = runs
    ? `${runs.length} runs together (${runs.map((r) => r.label).join(' + ')})`
    : period.kind === 'off_cycle'
      ? OFF_CYCLE_LABEL[period.runType ?? 'standard']
      : `${period.periodStart} → ${period.periodEnd}`;
  const runLabel = (id: string) => runs?.find((r) => r.id === id)?.label ?? '';

  // ── Via: change the channel on a row, before or after it's sent ──
  // ponytail: window.prompt for the "other" text; an inline input if it grates.
  const changeVia = (p: ProcessPayment, via: 'wise' | 'bpi' | 'other') => {
    let other: string | undefined;
    if (via === 'other') {
      const t = window.prompt('How was this paid? (e.g. cash, GCash)', p.payoutMethodOther ?? '');
      if (t == null || !t.trim()) return;
      other = t.trim();
    }
    startBusy(async () => {
      const r = await setPaymentVia({
        companyId,
        paymentId: p.paymentId,
        payoutMethod: via,
        other,
      });
      if (!r.ok) {
        notify(r.error, { type: 'error', persistent: true });
        return;
      }
      await refresh();
    });
  };

  // ── Pay via Wise API (OWNER, opt-in): draft transfers for Wise rows w/o one ──
  const payViaWise = () => {
    const ids = wiseRows.filter((p) => !p.wiseTransferId).map((p) => p.paymentId);
    if (ids.length === 0) {
      notify('No Wise contractors are waiting for a draft transfer.', { type: 'warn' });
      return;
    }
    // Never one click (owner, 2026-12-10): the file is the default route, so
    // drafting through the API is confirmed every time.
    if (
      !window.confirm(
        `Create ${ids.length} Wise API draft transfer(s)?\n\nThe Wise batch file (section 1) is the usual route. The API cannot draft someone paid to a Wise account. Drafts only — nothing is paid until you fund them in Wise.`,
      )
    )
      return;
    startBusy(async () => {
      const r = await wiseBatch(ids.map((id) => ({ paymentId: id })));
      if (!r.ok) {
        notify(r.error, { type: 'error', persistent: true });
        return;
      }
      const drafted = r.data.results.filter((x) => x.transferId != null).length;
      const failed = r.data.results.filter((x) => x.error != null).length;
      notify(
        `Created ${drafted} Wise draft(s)${failed ? `, ${failed} failed` : ''}. Review and fund them in Wise — this app never funds.`,
        { type: failed ? 'error' : 'success', persistent: failed > 0 },
      );
      await refresh();
    });
  };

  // ── Cancel unfunded API drafts (OWNER), so those rows can go on the file ──
  const draftedUnpaid = scoped.filter(
    (p) => p.payoutMethod === 'wise' && p.wiseTransferId && !p.paidAt,
  );
  const cancelDrafts = () => {
    if (
      !window.confirm(
        `Cancel ${draftedUnpaid.length} unfunded draft transfer(s) in Wise?\n\nThey have never held money, so nothing moves. Any draft you already funded is left alone. Afterwards these people are back on the Wise batch file.`,
      )
    )
      return;
    startBusy(async () => {
      const r = await wiseCancelDrafts(draftedUnpaid.map((p) => p.paymentId));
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
                    `${draftedUnpaid.find((p) => p.paymentId === x.paymentId)?.name ?? x.paymentId} (${x.error})`,
                )
                .join('; ')}.`
            : ''
        }`,
        { type: kept.length ? 'error' : 'success', persistent: kept.length > 0 },
      );
      await refresh();
    });
  };

  // ── Verify recipients with Wise BEFORE either batch route ──
  const verifyRecipients = () => {
    setVerifying(true);
    void (async () => {
      // One answer per contractor, even when they are on several of the runs.
      const byWorker = new Map<string, PeriodRecipientCheck>();
      for (const id of runIds) {
        const one = await wiseVerifyPeriodRecipients(id);
        if (!one.ok) return one;
        for (const w of one.data) byWorker.set(w.workerId, w);
      }
      const data = [...byWorker.values()].sort((a, b) => a.name.localeCompare(b.name));
      return { ok: true as const, data };
    })().then((r) => {
      setVerifying(false);
      if (!r.ok) {
        notify(r.error, { type: 'error' });
        return;
      }
      setRecipientChecks(r.data);
      const flagged = r.data.filter((w) => w.checks.some((c) => c.status !== 'ok'));
      notify(
        flagged.length
          ? `${flagged.length} Wise contractor(s) have a recipient Wise can't confirm — see the list.`
          : `All ${r.data.length} Wise contractor(s) verified with Wise.`,
        { type: flagged.length ? 'warn' : 'success' },
      );
    });
  };

  // ── Check Wise status for drafted transfers ──
  const checkStatus = () => {
    const ids = wiseRows.filter((p) => p.wiseTransferId).map((p) => p.paymentId);
    if (ids.length === 0) {
      notify('No Wise transfers to check yet.', { type: 'warn' });
      return;
    }
    startBusy(async () => {
      const r = await wiseStatus(ids);
      if (!r.ok) {
        notify(r.error, { type: 'error' });
        return;
      }
      const seen = [...new Set(r.data.map((s) => s.wiseStatus).filter(Boolean))];
      notify(
        `Checked ${r.data.length} transfer(s).${seen.length ? ` Wise: ${seen.join(', ')}.` : ''}`,
        { type: 'info' },
      );
    });
  };

  // ── 1 · Manual Wise batch file (Wise recipients only; double-pay guard) ──
  const downloadFile = () => {
    const { csv, filename, included, dropped } = wiseFile;
    if (included.length === 0) {
      notify(
        dropped.length > 0
          ? `Nothing to export — all ${dropped.length} Wise contractor(s) would be rejected: ${[
              ...new Set(dropped.map((d) => d.reason)),
            ].join(', ')}.`
          : 'No Wise contractors in this batch to export.',
        { type: 'warn' },
      );
      return;
    }
    // Double-download guard. The record comes from audit_log, so it fires for a
    // second admin / another machine too — the multi-actor case this guard is
    // for (RP-59).
    // ponytail: the DB record is read once at page load; two admins downloading
    // within the same page view can still both pass. Re-read (or subscribe) here
    // if that ever actually happens.
    const last = lastDownload('wise');
    if (
      last &&
      !window.confirm(
        `${who(last)} already downloaded this Wise file for this period on ${new Date(last.at).toLocaleString()}. Downloading again risks paying the batch twice. Download anyway?`,
      )
    ) {
      return;
    }
    // Surface Wise rows that will be dropped — Wise rejects them, and a zero
    // amount can take the whole upload down with it (RP-60).
    if (
      dropped.length > 0 &&
      !window.confirm(
        `${dropped.length} Wise contractor(s) will be DROPPED from the file — Wise would reject them:\n\n${dropped
          .slice(0, 15)
          .map((d) => `• ${d.name} — ${d.reason}`)
          .join(
            '\n',
          )}${dropped.length > 15 ? `\n…and ${dropped.length - 15} more` : ''}\n\nExport the other ${included.length} contractor(s) anyway?`,
      )
    ) {
      return;
    }
    downloadCsv(csv, filename);
    noteDownload('wise', included);
  };

  // ── 2 · Individual payment files (per-contractor breakdown, every method) ──
  const downloadIndividual = () => {
    const { csv, filename } = buildIndividualPayments(
      scoped.map((p) => ({
        name: p.name,
        payoutMethod: p.payoutMethod,
        wiseRecipientId: p.wiseRecipientId,
        email: p.workerEmail,
        netPhp: p.netPhp ?? 0,
      })),
      { payDate: period.payDate, periodStart: period.periodStart, periodEnd: period.periodEnd },
    );
    const last = lastDownload('individual');
    if (
      last &&
      !window.confirm(
        `${who(last)} already downloaded this payments file for this period on ${new Date(last.at).toLocaleString()}. Download again?`,
      )
    ) {
      return;
    }
    downloadCsv(csv, filename);
    noteDownload('individual', scoped);
  };

  // ── Mark all paid / unpaid ──
  const doMarkPaid = () =>
    startBusy(async () => {
      const r = await markPaid({ companyId, paymentIds: unpaidIds });
      setConfirm(null);
      if (!r.ok) {
        notify(r.error, { type: 'error', persistent: true });
        return;
      }
      notify(`Marked ${r.data.markedCount} contractor(s) paid.`, { type: 'success' });
      await refresh();
    });

  const doMarkUnpaid = () =>
    startBusy(async () => {
      setConfirm(null);
      let marked = 0;
      for (const id of runIds) {
        const r = await markAllUnpaid({ companyId, periodId: id });
        if (!r.ok) {
          notify(r.error, { type: 'error', persistent: true });
          await refresh();
          return;
        }
        marked += r.data.markedCount;
      }
      notify(`Marked ${marked} contractor(s) unpaid.`, { type: 'success' });
      await refresh();
    });

  // ── Per-row mark paid. Wise uses now (its sent date is approximate anyway);
  //    BPI / other pick the date the transfer actually happened, in an inline
  //    <input type="date"> (RP-64 — the old window.prompt made a fat-fingered
  //    month easy). Deliberately unbounded: payment may legally land on ANY day
  //    of the arrears window, so no min/max. ──
  const submitRowPaid = (p: ProcessPayment, day?: string) =>
    startBusy(async () => {
      const r = await markPaid({
        companyId,
        paymentIds: [p.paymentId],
        ...(day ? { paidAt: `${day}T00:00:00.000Z` } : {}),
      });
      setDateFor(null);
      if (!r.ok) {
        notify(r.error, { type: 'error', persistent: true });
        return;
      }
      notify(`Marked ${p.name} paid.`, { type: 'success' });
      await refresh();
    });

  const markRowPaid = (p: ProcessPayment) => {
    if (p.payoutMethod === 'wise') {
      submitRowPaid(p);
      return;
    }
    // Today, not period.payDate: we're asking when the transfer actually
    // happened, and pay_date is the deadline — always today or later (RP-05).
    setDateFor({ id: p.paymentId, date: todayLocal() });
  };

  const pill = (c: Channel | 'all', label: string) => {
    const rows = c === 'all' ? payments : inChannel(c);
    const active = tab === c;
    return (
      <button
        key={c}
        type="button"
        className={`btn sm ${active ? '' : 'ghost'}`}
        style={{ borderRadius: 999, fontWeight: active ? 600 : 500 }}
        aria-pressed={active}
        onClick={() => setTab(c)}
      >
        {label} · {rows.length} · {peso(sumPhp(rows))}
      </button>
    );
  };

  return (
    <div>
      <div style={{ marginBottom: 12 }}>
        <Link className="btn ghost sm" href="/process">
          ← Back to batches
        </Link>
      </div>

      <div className="card" id="paylist-print">
        <h2 style={{ marginBottom: 4 }}>Pay list — {title}</h2>
        <p className="sub" style={{ marginTop: 0 }}>
          {period.payDate ? `Pay date ${period.payDate} — ` : ''}
          {tab === 'all'
            ? `${payments.length} contractor(s) — total ${peso(sumPhp(payments))}`
            : `${tab.toUpperCase()} · ${shown.length} contractor(s) — ${peso(sumPhp(shown))}`}
          . <b>Mark each paid after you&apos;ve sent it.</b> Contractors are paid in PHP.
        </p>

        <div className="row no-print" style={{ gap: 6, flexWrap: 'wrap', marginBottom: 12 }}>
          <button
            type="button"
            className="btn ghost sm"
            onClick={() => window.print()}
            title="Print the current filtered view"
          >
            Print
          </button>
          {isOwner && (
            <button
              type="button"
              className="btn ghost sm"
              disabled={busy || wiseRows.length === 0}
              onClick={payViaWise}
              title={
                wiseRows.length === 0
                  ? 'No Wise contractors in this batch.'
                  : 'Optional. Asks before creating any draft — the Wise batch file below is the usual route.'
              }
            >
              Pay via Wise API{selected.size ? ` (${wiseRows.length} selected)` : ''}…
            </button>
          )}
          {isOwner && draftedUnpaid.length > 0 && (
            <button
              type="button"
              className="btn ghost sm"
              disabled={busy}
              onClick={cancelDrafts}
              title="Cancels each unfunded draft in Wise and frees its row, so it goes on the Wise batch file. A funded draft is left alone."
            >
              Cancel {draftedUnpaid.length} Wise draft(s)…
            </button>
          )}
          <button type="button" className="btn ghost sm" disabled={busy} onClick={checkStatus}>
            Check Wise status
          </button>
          <span style={{ flex: 1 }} />
          <button
            type="button"
            className="btn sm"
            disabled={busy || unpaidIds.length === 0}
            onClick={() => setConfirm('paid')}
          >
            {selected.size
              ? `Mark selected paid (${unpaidIds.length})`
              : `Mark all paid (${unpaidIds.length})`}
          </button>
          <button
            type="button"
            className="btn ghost sm"
            disabled={busy}
            onClick={() => setConfirm('unpaid')}
          >
            Mark all unpaid
          </button>
        </div>

        {/* Channel filter — pills sit below the action bar, above the table
            (matches the legacy Pay list). 'Other' shows only when populated. */}
        <div className="row no-print" style={{ gap: 6, flexWrap: 'wrap', marginBottom: 12 }}>
          {pill('wise', 'Wise')}
          {pill('bpi', 'BPI')}
          {inChannel('other').length > 0 && pill('other', 'Other')}
          {pill('all', 'All')}
        </div>

        {shown.length === 0 ? (
          <EmptyState message="No contractors in this view — switch the channel filter above." />
        ) : (
          <div className="table-scroll">
            <table aria-label="Pay list">
              <thead>
                <tr>
                  <th scope="col" className="no-print" style={{ width: 32 }}>
                    <input
                      type="checkbox"
                      aria-label={allShownSelected ? 'Unselect all rows' : 'Select all rows'}
                      title={allShownSelected ? 'Unselect all' : 'Select all'}
                      checked={allShownSelected}
                      ref={(el) => {
                        if (el) el.indeterminate = !allShownSelected && someShownSelected;
                      }}
                      onChange={toggleAllShown}
                    />
                  </th>
                  <th scope="col">Contractor</th>
                  {runs && <th scope="col">Run</th>}
                  <th scope="col">Net ₱</th>
                  <th scope="col">Via</th>
                  <th scope="col">Status</th>
                  <th scope="col">Wise transfer</th>
                  <th scope="col" className="no-print" aria-label="Actions" />
                </tr>
              </thead>
              <tbody>
                {shownSorted.map((p) => (
                  <tr key={p.paymentId}>
                    <td className="no-print">
                      <input
                        type="checkbox"
                        aria-label={`Select ${p.name}`}
                        checked={selected.has(p.paymentId)}
                        onChange={() => toggleRow(p.paymentId)}
                      />
                    </td>
                    <td className="card-title">{p.name}</td>
                    {runs && <td data-label="Run">{runLabel(p.payPeriodId)}</td>}
                    <td data-label="Net ₱">{peso(p.netPhp)}</td>
                    <td data-label="Via">
                      <select
                        className="no-print"
                        aria-label={`How ${p.name} is paid`}
                        value={p.payoutMethod ?? ''}
                        disabled={busy || !!p.wiseLockedAt}
                        title={
                          p.wiseLockedAt ? 'Row is Wise-locked — unlock it to change' : undefined
                        }
                        onChange={(e) => {
                          const v = e.target.value;
                          if (v === 'wise' || v === 'bpi' || v === 'other') changeVia(p, v);
                        }}
                      >
                        {/* Keep a legacy value (GCash/PayPal…/unset) selectable so the control shows it. */}
                        {!['wise', 'bpi', 'other'].includes(p.payoutMethod ?? '') && (
                          <option value={p.payoutMethod ?? ''}>
                            {payoutMethodLabel(p.payoutMethod)}
                          </option>
                        )}
                        <option value="wise">Wise</option>
                        <option value="bpi">BPI</option>
                        <option value="other">Other…</option>
                      </select>
                      {p.payoutMethod === 'other' && (
                        <button
                          type="button"
                          className="btn ghost sm no-print"
                          style={{ marginLeft: 4 }}
                          disabled={busy || !!p.wiseLockedAt}
                          title="Edit"
                          onClick={() => changeVia(p, 'other')}
                        >
                          {p.payoutMethodOther}
                        </button>
                      )}
                      <span className="print-only">
                        {payoutMethodLabel(p.payoutMethod)}
                        {p.payoutMethodOther ? ` · ${p.payoutMethodOther}` : ''}
                      </span>
                    </td>
                    <td data-label="Status">
                      {/* All five enum states, not just sent/not-sent: a reconciled
                          row must not read "pending", nor a failed one (RP-57). */}
                      <Badge tone={paymentStatusTone(p.status)}>
                        {paymentStatusLabel(p.status)}
                      </Badge>
                      {p.holdReason && (
                        <Badge tone="bad" style={{ marginLeft: 6 }} title={p.holdReason}>
                          ✋ Held
                        </Badge>
                      )}
                    </td>
                    <td data-label="Wise transfer">{p.wiseTransferId ?? '—'}</td>
                    <td className="card-action no-print" style={{ textAlign: 'right' }}>
                      {!isUnpaidStatus(p.status) ? (
                        <span className="muted" style={{ fontSize: 12 }}>
                          ✓ {paymentStatusLabel(p.status)}
                        </span>
                      ) : p.holdReason ? (
                        <span className="muted" style={{ fontSize: 12 }}>
                          Held — lift it on Calculate
                        </span>
                      ) : dateFor?.id === p.paymentId ? (
                        <span
                          className="row"
                          style={{ gap: 4, justifyContent: 'flex-end', flexWrap: 'nowrap' }}
                        >
                          <input
                            type="date"
                            aria-label={`Date you sent ${p.name}'s payment`}
                            value={dateFor.date}
                            onChange={(e) => setDateFor({ id: p.paymentId, date: e.target.value })}
                          />
                          <button
                            type="button"
                            className="btn sm"
                            disabled={busy || !dateFor.date}
                            onClick={() => submitRowPaid(p, dateFor.date)}
                          >
                            Mark paid
                          </button>
                          <button
                            type="button"
                            className="btn ghost sm"
                            disabled={busy}
                            onClick={() => setDateFor(null)}
                          >
                            Cancel
                          </button>
                        </span>
                      ) : (
                        <button
                          type="button"
                          className="btn ghost sm"
                          disabled={busy}
                          onClick={() => markRowPaid(p)}
                        >
                          {p.payoutMethod === 'wise' ? 'Mark paid' : 'Mark paid…'}
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* 0 · Pre-flight: recipients verified against Wise before either route. */}
      {inChannel('wise').length > 0 && (
        <div className="card no-print">
          <h3 style={{ margin: '0 0 4px' }}>Verify Wise recipients</h3>
          <p className="sub">
            Checks each Wise contractor&apos;s saved recipients against your Wise account (deleted,
            inactive, or unconfirmable) so a bad one is caught here, not as a failed row after
            upload.
          </p>
          <button
            type="button"
            className="btn ghost"
            disabled={verifying}
            onClick={verifyRecipients}
          >
            {verifying ? 'Checking…' : `Verify with Wise (${inChannel('wise').length})`}
          </button>
          {recipientChecks && (
            <ul style={{ margin: '8px 0 0', paddingLeft: 18, fontSize: 13 }}>
              {recipientChecks.map((w) => {
                const bad = w.checks.filter((c) => c.status !== 'ok');
                return (
                  <li key={w.workerId}>
                    <Link href={`/contractors/${w.workerId}`}>{w.name}</Link>{' '}
                    {w.checks.length === 0 ? (
                      <span className="pill bad">no recipient</span>
                    ) : bad.length === 0 ? (
                      <span className="pill good">
                        {w.checks.length === 1 ? 'verified' : `${w.checks.length} verified`}
                      </span>
                    ) : (
                      bad.map((c) => (
                        <span
                          key={c.key}
                          className={`pill ${c.status === 'unverified' ? 'warn' : 'bad'}`}
                          title={c.detail}
                          style={{ marginRight: 4 }}
                        >
                          {c.label}: {c.status}
                        </span>
                      ))
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}

      {/* 1 · Manual Wise batch file — currency selects + dropped-UUID surface. */}
      <div className="card no-print">
        <h3 style={{ margin: '0 0 4px' }}>1 · Manual Wise batch file</h3>
        <p className="sub">
          Downloads a CSV in Wise&apos;s exact batch-upload template, keyed by each recipient&apos;s
          Wise ID ({wiseReady} of {wiseRows.length} Wise contractor(s) ready). Upload it on your
          Wise account → Batch payments. You fund it in Wise.
        </p>
        {/* The file's own total, not the Wise-channel total above: rows without a
            recipient UUID are dropped, so the two differ exactly when some are
            missing. This is the figure Wise should show after upload (RP-65). */}
        <p className="sub" style={{ marginTop: -4 }}>
          File total <b>{peso(wiseFileTotal)}</b> across {wiseFile.included.length} recipient(s) —
          check this against Wise&apos;s preview before you fund.
          {wiseFile.dropped.length > 0 && (
            <>
              {' '}
              A further <b>{peso(wiseDroppedTotal)}</b> for {wiseFile.dropped.length} contractor(s)
              is <b>not</b> in the file (
              {[...new Set(wiseFile.dropped.map((d) => d.reason))].join(', ')}) and still has to be
              paid.
            </>
          )}
        </p>
        {wiseMissingUuid.length > 0 && (
          <div className="banner error" style={{ marginBottom: 12 }}>
            <span>
              <b>{wiseMissingUuid.length} Wise contractor(s) have no stored Wise recipient UUID</b>{' '}
              and will be dropped from the CSV:{' '}
              {wiseMissingUuid.map((r, i) => (
                <Fragment key={r.paymentId}>
                  {i > 0 && ', '}
                  <Link
                    href={`/contractors/${r.workerId}`}
                    style={{ color: 'var(--bad)', textDecoration: 'underline' }}
                  >
                    {r.name}
                  </Link>
                </Fragment>
              ))}
              . Open each profile and paste the UUID into the &ldquo;Wise recipient UUID&rdquo;
              field (from Wise → Batch payments → Download all templates).
            </span>
          </div>
        )}
        <div className="row" style={{ alignItems: 'flex-end', gap: 12, marginBottom: 8 }}>
          <div className="field" style={{ margin: 0 }}>
            <label htmlFor={`${runKey}-src`} style={{ fontSize: 12 }}>
              Source currency
            </label>
            <select id={`${runKey}-src`} value={srcCcy} onChange={(e) => setSrcCcy(e.target.value)}>
              <option value="USD">USD</option>
              <option value="PHP">PHP</option>
            </select>
          </div>
          <span className="muted" style={{ fontSize: 11, paddingBottom: 6 }}>
            Paid out in <b>PHP</b> — the file&apos;s amounts are pesos.
          </span>
        </div>
        <button
          type="button"
          className="btn"
          disabled={busy || wiseReady === 0}
          onClick={downloadFile}
        >
          Download Wise batch CSV ({wiseReady})
        </button>
        {wiseRows.length === 0 && (
          <span className="muted" style={{ marginLeft: 8, fontSize: 12 }}>
            No Wise-method contractors in this period.
          </span>
        )}
        {downloadNote('wise')}
      </div>

      {/* 2 · Individual payment files — all methods, incl. BPI (record-keeping). */}
      <div className="card no-print">
        <h3 style={{ margin: '0 0 4px' }}>2 · Individual payment files</h3>
        <p className="sub">
          A per-contractor breakdown of {selected.size ? 'the selected' : 'all'} {scoped.length}{' '}
          payments (every method, incl. BPI), with amounts, methods and pay date — for
          manual/individual payments and record-keeping.
        </p>
        <button type="button" className="btn ghost" disabled={busy} onClick={downloadIndividual}>
          Download payments CSV ({scoped.length})
        </button>
        {downloadNote('individual')}
      </div>

      {/* 3 · Wise API drafts — collapsed: the file above is the default route, and
          a draft is only ever created by opening this and confirming a batch. */}
      <details className="card no-print">
        <summary style={{ cursor: 'pointer', fontWeight: 700 }}>
          3 · Wise API drafts (optional — not the default)
        </summary>
        <p className="sub" style={{ marginTop: 8 }}>
          Instead of the file above: draft the Wise transfers directly via the API (drafts only —
          you fund in Wise). The API cannot draft someone paid to a Wise account. Tick who to draft,
          edit recipients and amounts, then create one batch.
        </p>
        <WisePayoutsPanel
          periodEnd={period.periodEnd}
          payments={payments}
          isOwner={isOwner}
          onDrafted={refresh}
        />
      </details>

      {confirm === 'paid' && (
        <ConfirmDangerModal
          title={selected.size ? 'Mark selected paid' : 'Mark all paid'}
          message={`Mark ${unpaidIds.length}${tab === 'all' ? '' : ` ${tab.toUpperCase()}`} contractor(s) paid for ${title}? Do this only after you've actually sent the money.${
            unfundedDrafts > 0
              ? ` ${unfundedDrafts} of them only have a Wise DRAFT transfer — no money moves until you fund the batch in Wise, so marking them paid now records a payment that hasn't happened.`
              : ''
          }`}
          confirmLabel="Mark paid"
          busy={busy}
          onConfirm={doMarkPaid}
          onCancel={() => setConfirm(null)}
        />
      )}
      {confirm === 'unpaid' && (
        <ConfirmDangerModal
          title="Mark all unpaid"
          message={`Reverse paid status for this batch and return it to "ready to pay"? Only rows marked paid outside Wise are reversed — rows with a Wise transfer are left as-is, and there is no per-row reversal in this app: cancel the transfer in Wise instead.`}
          confirmLabel="Mark unpaid"
          busy={busy}
          onConfirm={doMarkUnpaid}
          onCancel={() => setConfirm(null)}
        />
      )}
    </div>
  );
}
