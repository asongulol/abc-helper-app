'use client';

/**
 * PayrollShell — client shell for the /payroll page.
 * Mirrors the legacy Calculate tab: batch list, period picker, draft table,
 * lock/unlock, delete, misc popup.
 */

import dynamic from 'next/dynamic';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { BenefitTagRow } from '@/components/payroll/BenefitTagRow';
import { Badge } from '@/components/ui/Badge';
import { ConfirmDangerModal } from '@/components/ui/ConfirmDangerModal';
import { EmptyState } from '@/components/ui/EmptyState';
import { Modal } from '@/components/ui/Modal';
import { Spinner } from '@/components/ui/Spinner';
import { useToast } from '@/components/ui/Toast';
import type { PendingContractRate } from '@/db/queries/contracts';
import type { PeriodSummaryRow, RunType, SavedPayment } from '@/db/queries/payroll';
import type { PayPeriod } from '@/lib/dates/periods';
import { periodFor } from '@/lib/dates/periods';
import { centavosToPhp, fmtDate, money } from '@/lib/format';
import { centavos } from '@/lib/money';
import type { BenefitBasis } from '@/lib/pay/benefit-runs';
import type { MiscItem } from '@/lib/pay/calc';
import { usdReference } from '@/lib/pay/calc';
import { batchForWindow, OFF_CYCLE_LABEL } from '@/lib/payroll/batch-window';
import { hasManualAdjustments, type MiscEdit, miscPatch } from '@/lib/payroll/row-edit';
import { recomputeNetCentavos } from '@/lib/payroll/row-net';
import { payoutMethodLabel, periodStateLabel, periodStateTone } from '@/lib/payroll/status-pills';
import {
  calculatePeriodDraft,
  deleteAllStatements,
  deleteStatement,
  getPeriodSummaries,
  getSavedPayments,
  liftPaymentHold,
  lockPeriod,
  markHealthAllowancePaidEarly,
  openOffCycleBatch,
  reconcilePeriodApprovedTime,
  restorePaymentsSnapshot,
  shouldAutoRecalcDraft,
  unlockPeriod,
  updatePaymentRowAction,
} from '@/server/actions/payroll';

// Misc-items editor (496 lines) loads on first open, gated behind miscRowId.
const MiscModal = dynamic(() => import('./MiscModal').then((m) => m.MiscModal), { ssr: false });
// Off-cycle per-session/per-hour pay editor, gated behind showOffCycle.
const BenefitRunModal = dynamic(() => import('./BenefitRunModal').then((m) => m.BenefitRunModal), {
  ssr: false,
});
const OffCycleModal = dynamic(() => import('./OffCycleModal').then((m) => m.OffCycleModal), {
  ssr: false,
});

const PAYOUT_METHODS = ['wise', 'bpi', 'gcash', 'paymaya', 'paypal'] as const;
const DEFAULT_FX = 58.0;
/** Toolbar names for stacking a benefit onto the batch in view. */
const STACK_LABEL = { bonus: 'Bonus', thirteenth: '13th month', ha: 'Health allowance' } as const;

type EditableRow = {
  paymentId: string;
  workerId: string;
  /** Full legal name — used for the delete confirm / payslip / exports. */
  name: string;
  /** First + last only — table display. */
  displayName: string;
  tags: SavedPayment['tags'];
  workedHours: number;
  expectedHours: number;
  ratio: number;
  /** Approved session count — non-null ONLY on a per-session row (RP-32). */
  units: number | null;
  ratePhp: number | null;
  grossPhp: number | null;
  computedGrossPhp: number | null;
  overridden: boolean;
  haPhp: number;
  t13Php: number;
  computedT13Php: number;
  pddPhp: number;
  bonusPhp: number;
  miscItems: MiscItem[];
  offCyclePhp: number;
  netPhp: number | null;
  payoutMethod: string | null;
  inactive: boolean;
  /** Withheld until the re-sign package is signed (wizard decision 9); null once lifted. */
  holdReason: string | null;
  /** When this year's HA was paid outside the run (workers.health_allowance_paid_on). */
  haPaidOn: string | null;
};

interface PayrollShellProps {
  companyId: string;
  isOwner: boolean;
  defaultPeriod: PayPeriod;
  initialPeriods: PeriodSummaryRow[];
  /** Batch `initialPayments` belongs to, or null when the window has no batch. */
  initialBatchId: string | null;
  /** Server-rendered draft rows, so the table paints with the HTML. */
  initialPayments: SavedPayment[];
  /** Deep-link from Process & Pay → open the unlock modal once the locked period loads. */
  autoUnlock?: boolean;
  /**
   * Contract versions out for signature — a row priced at one reads "at new
   * rate, pending signature" (docs/CONTRACT-CHANGE-WIZARD-PLAN.md decision 5).
   */
  pendingContracts?: PendingContractRate[];
}

// Convert SavedPayment to EditableRow
const toEditableRow = (p: SavedPayment): EditableRow => ({
  paymentId: p.paymentId,
  workerId: p.workerId,
  name: p.name,
  displayName: p.displayName,
  tags: p.tags,
  workedHours: p.workedHours,
  expectedHours: p.expectedHours,
  ratio: p.ratio,
  units: p.units,
  ratePhp: p.ratePhp,
  grossPhp: p.grossPhp,
  // RP-07: the computed gross lives in its own column while an override is in
  // place. Falling back to the stored gross is only for a NON-overridden row
  // (where they are the same) — and for pre-RP-07 rows whose capture the old
  // note-rewriting bug already destroyed.
  computedGrossPhp: p.computedGrossPhp ?? p.grossPhp,
  overridden: p.overridden,
  haPhp: p.haPhp,
  t13Php: p.t13Php,
  computedT13Php: p.t13Php,
  pddPhp: p.pddPhp,
  bonusPhp: p.bonusPhp,
  miscItems: p.miscItems,
  offCyclePhp: p.offCyclePhp,
  netPhp: p.netPhp,
  payoutMethod: p.payoutMethod,
  inactive: p.inactive,
  holdReason: p.holdReason,
  haPaidOn: p.haPaidOn,
});

const recomputeRow = (r: EditableRow): EditableRow => {
  const netC = recomputeNetCentavos({
    grossPhp: r.grossPhp,
    haPhp: r.haPhp,
    t13Php: r.t13Php,
    pddPhp: r.pddPhp,
    bonusPhp: r.bonusPhp,
    miscItems: r.miscItems,
    offCyclePhp: r.offCyclePhp,
  });
  return { ...r, netPhp: netC != null ? centavosToPhp(netC) : null };
};

export const PayrollShell = ({
  companyId,
  isOwner: _isOwner,
  defaultPeriod,
  initialPeriods,
  initialBatchId,
  initialPayments,
  autoUnlock = false,
  pendingContracts = [],
}: PayrollShellProps) => {
  const pendingByWorker = useMemo(
    () => new Map(pendingContracts.map((p) => [p.workerId, p])),
    [pendingContracts],
  );
  const idPeriodStart = useId();
  const idFxRef = useId();
  const { notify } = useToast();
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const [periods, setPeriods] = useState<PeriodSummaryRow[]>(initialPeriods);
  const [showFinished, setShowFinished] = useState(false);
  // The statements table collapses to a summary to cut clutter; it auto-expands
  // after a Calculate so the result is visible.
  const [tableOpen, setTableOpen] = useState(false);
  // Statements table sort — name only, ascending by default (1 = asc, -1 = desc).
  const [nameDir, setNameDir] = useState<1 | -1>(1);

  // Current period state
  const [periodStart, setPeriodStart] = useState(defaultPeriod.start);
  const [periodEnd, setPeriodEnd] = useState(defaultPeriod.end);
  const [payDate, setPayDate] = useState(defaultPeriod.payDate);
  // A benefit run can share its day with the sessions batch and other runs, so
  // the window alone does not name a batch — this does the rest.
  const [runType, setRunType] = useState<RunType>('standard');
  const [currentPeriod, setCurrentPeriod] = useState<PeriodSummaryRow | null>(
    initialPeriods.find((p) => p.id === initialBatchId) ?? null,
  );

  // FX — kept as raw text so the field can be cleared and "0." stays typable
  // (RP-33); every consumer reads the parsed `fxNum`.
  const [fx, setFx] = useState(String(DEFAULT_FX));
  const [fxNote, setFxNote] = useState('');
  const fxNum = Number.parseFloat(fx) || DEFAULT_FX;

  // Toggles
  const [includeHA, setIncludeHA] = useState(true);
  const [include13, setInclude13] = useState(false);

  // Draft rows — seeded from the server render (see payroll/page.tsx) so the
  // table is on screen at first paint instead of one round trip later.
  const [rows, setRows] = useState<EditableRow[] | null>(
    initialBatchId ? initialPayments.map(toEditableRow) : null,
  );
  const [busy, setBusy] = useState(false);
  const suppressSave = useRef(false);
  // RP-26: set by an actual edit (row patch or a typed FX). Without it the
  // debounced save fired on mere page load and rewrote every row.
  const dirty = useRef(false);

  // F6: snapshot of the pre-recalc rows, so a recalc that overwrote manual
  // overrides/adjustments can be undone while the period is still open.
  const [undoSnapshot, setUndoSnapshot] = useState<{
    periodId: string;
    rows: unknown[];
  } | null>(null);

  // Warnings
  const [unattributed, setUnattributed] = useState<string[]>([]);
  const [unlinked, setUnlinked] = useState<string[]>([]);
  const [skippedNoRate, setSkippedNoRate] = useState<string[]>([]);
  /** RP-29: other periods this year that already accrued a 13th month. */
  const [t13AlsoOn, setT13AlsoOn] = useState<string[]>([]);

  // Modals
  const [miscRowId, setMiscRowId] = useState<string | null>(null);
  const [showOffCycle, setShowOffCycle] = useState(false);
  /** The benefit picker: a run of its own, or (`stack`) lines on the batch in view. */
  const [benefitRun, setBenefitRun] = useState<{ type: BenefitBasis; stack: boolean } | null>(null);
  const [confirmModal, setConfirmModal] = useState<{
    kind: 'recalculate' | 'deleteAll' | 'deleteRow' | 'unlock' | 'lock';
    message?: string;
    consequence?: string;
    confirmWord?: string;
    /** `deleteRow` only — the statement the confirm applies to. */
    paymentId?: string;
    name?: string;
  } | null>(null);
  const [unlockReason, setUnlockReason] = useState('');

  // Fetch live FX on mount — cached in sessionStorage for an hour so repeat
  // /payroll visits in the same tab don't re-hit the external API. The note
  // keeps the provider's own as-of stamp, so a cached rate's staleness stays
  // visible; the field is editable either way (display reference only).
  useEffect(() => {
    const CACHE_KEY = 'abc.fx.usdphp';
    try {
      const cached = JSON.parse(sessionStorage.getItem(CACHE_KEY) ?? 'null') as {
        rate: number;
        note: string;
        at: number;
      } | null;
      if (cached && Date.now() - cached.at < 3_600_000) {
        setFx(String(cached.rate));
        setFxNote(cached.note);
        return;
      }
    } catch {
      // Bad/absent cache — fall through to a live fetch.
    }
    let cancelled = false;
    fetch('https://open.er-api.com/v6/latest/USD')
      .then((r) => r.json())
      .then((d: unknown) => {
        if (cancelled) return;
        const php = (d as Record<string, Record<string, number>>)?.rates?.PHP;
        if (php) {
          const rate = +(+php).toFixed(4);
          const time = (d as Record<string, string>)?.time_last_update_utc?.slice(5, 16) ?? 'today';
          const note = `live rate ${(+php).toFixed(2)} as of ${time}`;
          setFx(String(rate));
          setFxNote(note);
          try {
            sessionStorage.setItem(CACHE_KEY, JSON.stringify({ rate, note, at: Date.now() }));
          } catch {
            // Storage full/blocked — the fetch result still applies this visit.
          }
        }
      })
      .catch(() => {
        if (!cancelled) setFxNote("couldn't fetch live rate — using default, editable");
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // When period start changes, auto-fill end + payDate
  const applyPeriodStart = useCallback((start: string) => {
    const p = periodFor(start);
    setPeriodStart(p.start);
    setPeriodEnd(p.end);
    setPayDate(p.payDate);
    setRunType('standard');
  }, []);

  // Select a batch exactly as stored — off-cycle windows (start = end) must not
  // be re-canonicalized through periodFor, or loadSaved can never match them.
  const selectBatch = useCallback((b: PeriodSummaryRow) => {
    setPeriodStart(b.periodStart);
    setPeriodEnd(b.periodEnd);
    setRunType(b.runType);
    if (b.payDate) setPayDate(b.payDate);
  }, []);

  // #030: restore the batch named in `?batch=` on first load (fires once). Works
  // for every entry point since it just seeds the period window; loadSaved does
  // the rest.
  const batchRestored = useRef(false);
  useEffect(() => {
    if (batchRestored.current) return;
    batchRestored.current = true;
    const id = searchParams.get('batch');
    if (!id) return;
    const b = initialPeriods.find((p) => p.id === id);
    if (b) selectBatch(b);
  }, [searchParams, initialPeriods, selectBatch]);

  const seededBatchId = useRef(initialBatchId);

  // Load saved draft / snapshot for the current period
  const loadSaved = useCallback(async () => {
    const periodRow = batchForWindow(periods, periodStart, periodEnd, runType);
    setCurrentPeriod(periodRow);

    if (!periodRow) {
      setRows(null);
      return;
    }

    // The server already sent this batch's rows with the HTML — don't spend a
    // round trip re-fetching them on mount. Consumed once: any later period
    // change (or a `?batch=` deep-link pointing elsewhere) falls straight
    // through, and every write path still reloads through here as before.
    if (seededBatchId.current === periodRow.id) {
      seededBatchId.current = null;
      return;
    }

    const res = await getSavedPayments({ periodId: periodRow.id, companyId });
    if (!res.ok) {
      notify(res.error, { type: 'error' });
      return;
    }
    setRows(res.data.payments.map(toEditableRow));
  }, [companyId, periods, periodStart, periodEnd, runType, notify]);

  useEffect(() => {
    loadSaved();
  }, [loadSaved]);

  // #030: keep `?batch=` in sync with whichever saved batch is loaded, so a
  // refresh returns here. Cleared when viewing an unsaved (open) window. Only
  // re-sync when the loaded batch changes.
  // biome-ignore lint/correctness/useExhaustiveDependencies: sync URL from state only
  useEffect(() => {
    const params = new URLSearchParams(searchParams.toString());
    if (currentPeriod) params.set('batch', currentPeriod.id);
    else params.delete('batch');
    const qs = params.toString();
    router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
  }, [currentPeriod]);

  // Deep-link from Process & Pay's "Unlock": once the locked period has loaded,
  // open the unlock modal automatically (fires once). Paid periods can't be
  // unlocked here, so we only trigger on `locked`.
  const autoUnlockFired = useRef(false);
  useEffect(() => {
    if (autoUnlock && !autoUnlockFired.current && currentPeriod?.state === 'locked') {
      autoUnlockFired.current = true;
      setConfirmModal({ kind: 'unlock' });
    }
  }, [autoUnlock, currentPeriod]);

  /**
   * Re-read the Pay periods list. Every write that changes a period's contractor
   * count or net total has to do this, and it was open-coded at each call site —
   * so the one that forgot (removing a single statement) left the list claiming
   * "1 contractor · PHP 10,000.00" over a batch that was already empty. One
   * helper, so the next such write has something to call instead of remember.
   */
  const refreshPeriods = async (): Promise<PeriodSummaryRow[] | null> => {
    const sums = await getPeriodSummaries({ companyId });
    if (!sums.ok) return null;
    setPeriods(sums.data.periods);
    return sums.data.periods;
  };

  // Calculate. `auto` = the one-shot recompute of a carried-over clone on open;
  // it skips the confirm (a pristine clone has nothing to lose) and shows a toast
  // that explains why the amounts just changed.
  const handleCalculate = async (skipConfirm = false, auto = false) => {
    // Show destructive-recalc confirm if there are overrides
    const adjusted = (rows ?? []).filter(hasManualAdjustments);
    if (!skipConfirm && adjusted.length > 0) {
      const names =
        adjusted
          .slice(0, 8)
          .map((r) => r.name)
          .join(', ') + (adjusted.length > 8 ? ` +${adjusted.length - 8} more` : '');
      setConfirmModal({
        kind: 'recalculate',
        message: `This period has ${adjusted.length} contractor(s) with manual overrides or adjustments:\n   ${names}`,
        consequence:
          'Recalculating rebuilds every amount from tracked hours and OVERWRITES those values: allowances and 13th-month are recomputed from the toggles above, and gross overrides, lunch, bonus and Misc items are discarded.',
        confirmWord: 'RECALCULATE',
      });
      return;
    }

    setBusy(true);
    setUnattributed([]);
    setUnlinked([]);
    setSkippedNoRate([]);
    setT13AlsoOn([]);
    setRows(null);
    try {
      const res = await calculatePeriodDraft({
        companyId,
        periodStart,
        periodEnd,
        payDate,
        includeHealthAllowance: includeHA,
        includeThirteenth: include13,
        fxRate: fxNum,
      });
      if (!res.ok) {
        notify(res.error, { type: 'error', persistent: true });
        return;
      }
      const {
        unattributed: ua,
        unlinkedWorkerIds: ul,
        skippedNoRate: snr,
        thirteenthAlsoOn: t13 = [],
      } = res.data;
      setUnattributed(ua);
      setUnlinked(ul);
      setSkippedNoRate(snr);
      setT13AlsoOn(t13);
      // F6: keep the pre-recalc snapshot so the user can undo if this recalc
      // overwrote manual overrides. Only offer it when there was something to lose.
      setUndoSnapshot(
        res.data.priorSnapshot.length > 0
          ? { periodId: res.data.periodId, rows: res.data.priorSnapshot }
          : null,
      );
      if (auto) {
        notify(
          "These amounts were carried over from the previous period — recalculated from this period's tracked hours.",
          { type: 'info' },
        );
      } else if (ua.length > 0 || ul.length > 0 || snr.length > 0 || t13.length > 0) {
        notify('Calculation complete with warnings — see banners above.', {
          type: 'warn',
        });
      } else {
        notify('Calculated successfully.', { type: 'success' });
      }
      // Refresh the batch list (contractor counts / net totals just changed) and
      // reload the saved rows to reflect the newly persisted draft; expand the table.
      await refreshPeriods();
      setTableOpen(true);
      await loadSaved();
    } finally {
      setBusy(false);
    }
  };

  // Approved time belongs on this batch the moment it's approved — but hours
  // approved before that transfer existed have no click left to trigger it, and
  // neither does anything approved outside the approve buttons. Opening a period
  // pulls in whatever its batch is missing. The server only writes for workers
  // that aren't on the batch yet, so a complete batch costs two reads.
  const reconciledRef = useRef<Set<string>>(new Set());
  // biome-ignore lint/correctness/useExhaustiveDependencies: loadSaved/refreshPeriods are called, not tracked — the per-period ref is what prevents a re-run.
  useEffect(() => {
    const key = `${periodStart}|${periodEnd}`;
    if (busy || reconciledRef.current.has(key)) return;
    reconciledRef.current.add(key);
    (async () => {
      const res = await reconcilePeriodApprovedTime({ companyId, periodStart, periodEnd });
      if (!res.ok) {
        notify(res.error, { type: 'error' });
        return;
      }
      if (res.data.workers === 0) return;
      notify(
        `Pulled ${res.data.workers} contractor${res.data.workers === 1 ? '' : 's'} with approved time onto this batch.`,
        { type: 'success' },
      );
      await refreshPeriods();
      await loadSaved();
    })();
  }, [companyId, periodStart, periodEnd, busy, notify]);

  // A legacy sibling app (shared prod DB) seeds a new regular period by cloning
  // the previous period's amounts, so this screen would otherwise show last
  // period's figures until Recalculate is pressed. Recompute ONCE from this
  // period's own tracked hours. The server decision is gated on the durable
  // `recalculate` audit event, so it fires at most once per period and never
  // overwrites edits made after that first calculate.
  const autoRecalcedRef = useRef<Set<string>>(new Set());
  // biome-ignore lint/correctness/useExhaustiveDependencies: handleCalculate is intentionally excluded — the per-mount ref plus the server audit-event guard already prevent any re-run.
  useEffect(() => {
    const pid = currentPeriod?.id;
    if (
      !pid ||
      busy ||
      currentPeriod?.state !== 'open' ||
      currentPeriod?.kind !== 'regular' ||
      rows === null ||
      rows.length === 0 ||
      autoRecalcedRef.current.has(pid)
    )
      return;
    autoRecalcedRef.current.add(pid);
    (async () => {
      const chk = await shouldAutoRecalcDraft({ companyId, periodId: pid });
      if (chk.ok && chk.data.auto) await handleCalculate(true, true);
    })();
  }, [currentPeriod, rows, busy, companyId]);

  // F6: restore the snapshot captured before the last recalc.
  const handleUndoRecalc = async () => {
    if (!undoSnapshot) return;
    setBusy(true);
    try {
      const res = await restorePaymentsSnapshot({
        companyId,
        periodId: undoSnapshot.periodId,
        snapshot: undoSnapshot.rows,
      });
      if (!res.ok) {
        notify(res.error, { type: 'error', persistent: true });
        return;
      }
      setUndoSnapshot(null);
      notify(`Recalculation undone — restored ${res.data.restored} statement(s).`, {
        type: 'success',
      });
      await loadSaved();
    } finally {
      setBusy(false);
    }
  };

  // Patch a row value and recompute net locally (optimistic); debounced server save
  // Wizard decision 9: lift a re-sign-package hold by hand, with a logged
  // reason. Not patchRow — that arms the autosave, and nothing here is money.
  const liftHold = (r: EditableRow) => {
    const note = window.prompt(`Lift the pay hold on ${r.displayName || r.name}? Reason (logged):`);
    if (note === null || !note.trim()) return;
    setBusy(true);
    void liftPaymentHold({ companyId, paymentId: r.paymentId, note: note.trim() })
      .then((res) => {
        if (!res.ok) {
          notify(res.error, { type: 'error' });
          return;
        }
        setRows((prev) =>
          (prev ?? []).map((x) => (x.paymentId === r.paymentId ? { ...x, holdReason: null } : x)),
        );
        notify('Hold lifted — the row can be paid.', { type: 'success' });
      })
      .finally(() => setBusy(false));
  };

  // HA paid early, outside the run: record the date on the contractor (so no
  // recalc this year pays it again), then zero this row's HA via the autosave.
  const markHaPaidEarly = (r: EditableRow) => {
    const paidOn = window
      .prompt(
        `${r.displayName || r.name}'s health allowance was already paid. When was it actually paid? (YYYY-MM-DD)`,
      )
      ?.trim();
    if (!paidOn) return;
    setBusy(true);
    void markHealthAllowancePaidEarly({ companyId, workerId: r.workerId, paidOn })
      .then((res) => {
        if (!res.ok) {
          notify(res.error, { type: 'error' });
          return;
        }
        patchRow(r.workerId, { haPhp: 0, haPaidOn: paidOn });
        notify(`Health allowance removed from this batch — recorded as paid ${fmtDate(paidOn)}.`, {
          type: 'success',
        });
      })
      .finally(() => setBusy(false));
  };

  const patchRow = (workerId: string, patch: Partial<EditableRow>) => {
    dirty.current = true;
    setRows(
      (prev) =>
        prev?.map((r) => (r.workerId === workerId ? recomputeRow({ ...r, ...patch }) : r)) ?? null,
    );
  };

  // Per-row save (debounced, 800ms, same as legacy) — with a 2s max wait:
  // continuous edits (e.g. typing in the FX field, which is part of the saved
  // payload) used to reset the timer on every keystroke and stall the save
  // indefinitely; now a save fires at most 2s after the first pending change.
  const saveDebounce = useRef<ReturnType<typeof setTimeout> | null>(null);
  const firstPendingAt = useRef<number | null>(null);
  useEffect(() => {
    // RP-26: nothing to save until an edit has actually happened. This used to
    // run on mount and rewrite every row's fx_rate and override note without
    // the admin touching anything.
    if (!dirty.current || !rows?.length || currentPeriod?.state !== 'open') {
      firstPendingAt.current = null;
      return;
    }
    if (saveDebounce.current) clearTimeout(saveDebounce.current);
    const now = Date.now();
    firstPendingAt.current ??= now;
    const wait = Math.min(800, Math.max(0, firstPendingAt.current + 2000 - now));
    saveDebounce.current = setTimeout(async () => {
      firstPendingAt.current = null;
      if (suppressSave.current) return;
      dirty.current = false;
      // RP-06: the result used to be discarded, so a Zod rejection, a period
      // locked by another admin mid-edit, or a network failure left the
      // optimistic row on screen showing a value the DB never took. Reload the
      // saved batch on any failure so the screen matches what will be locked.
      const failed: string[] = [];
      let firstError = '';
      await Promise.all(
        rows.map(async (r) => {
          // A dropped connection rejects rather than returning ok:false.
          try {
            const res = await updatePaymentRowAction({
              paymentId: r.paymentId,
              companyId,
              grossPhpOverride: r.overridden ? r.grossPhp : null,
              haPhp: r.haPhp,
              t13Php: r.t13Php,
              pddPhp: r.pddPhp,
              bonusPhp: r.bonusPhp,
              miscItems: r.miscItems,
              payoutMethod: r.payoutMethod as (typeof PAYOUT_METHODS)[number] | null,
              fxRate: fxNum,
            });
            if (res.ok) return;
            firstError ||= res.error;
          } catch {
            firstError ||= "Couldn't reach the server.";
          }
          failed.push(r.displayName || r.name);
        }),
      );
      if (failed.length === 0) return;
      notify(`Not saved — ${failed.join(', ')}: ${firstError} Reloaded the saved amounts.`, {
        type: 'error',
        persistent: true,
      });
      await loadSaved();
    }, wait);
    return () => {
      if (saveDebounce.current) clearTimeout(saveDebounce.current);
    };
  }, [rows, companyId, currentPeriod, fxNum, notify, loadSaved]);

  // Lock & Save
  const handleLock = async () => {
    if (!rows?.length) {
      notify('Calculate first.', { type: 'warn' });
      return;
    }
    // RP-18: the server refuses an unconfirmed lock that pays inactive rows or
    // rows with no payout method; acknowledging here is what `confirmed` means.
    const flagged = rows.filter((r) => r.inactive || !r.payoutMethod);
    if (flagged.length > 0) {
      const names = flagged.map((r) => r.displayName || r.name).join(', ');
      if (
        !window.confirm(
          `${flagged.length} contractor(s) are inactive or have no payout method (${names}). Lock and pay them anyway?`,
        )
      )
        return;
    }
    setBusy(true);
    try {
      const res = await lockPeriod({
        companyId,
        periodStart,
        periodEnd,
        runType,
        confirmed: flagged.length > 0,
      });
      if (!res.ok) {
        notify(res.error, { type: 'error', persistent: true });
        // The refusal may name rows this screen loaded before they went
        // inactive — reload so the next click can actually confirm them.
        await loadSaved();
        return;
      }
      notify(`Locked ${res.data.lockedCount} statement(s).`, {
        type: 'success',
      });
      setCurrentPeriod((p) => (p ? { ...p, state: 'locked' } : null));
      setPeriods((prev) =>
        prev.map((p) => (p.id === currentPeriod?.id ? { ...p, state: 'locked' } : p)),
      );
    } finally {
      setBusy(false);
    }
  };

  // Unlock with typed reason
  const handleUnlock = async () => {
    if (!unlockReason.trim()) {
      notify('Unlock requires a reason.', { type: 'warn' });
      return;
    }
    setBusy(true);
    try {
      const res = await unlockPeriod({
        companyId,
        periodStart,
        periodEnd,
        runType,
        reason: unlockReason,
      });
      if (!res.ok) {
        notify(res.error, { type: 'error', persistent: true });
        return;
      }
      notify('Period unlocked for editing.', { type: 'success' });
      setCurrentPeriod((p) => (p ? { ...p, state: 'open' } : null));
      setPeriods((prev) =>
        prev.map((p) => (p.id === currentPeriod?.id ? { ...p, state: 'open' } : p)),
      );
      setConfirmModal(null);
      setUnlockReason('');
    } finally {
      setBusy(false);
    }
  };

  // Delete single statement
  const handleDeleteStatement = async (paymentId: string, name: string) => {
    suppressSave.current = true;
    setBusy(true);
    try {
      const res = await deleteStatement({ paymentId, companyId });
      if (!res.ok) {
        notify(res.error, { type: 'error' });
        return;
      }
      setRows((prev) => (prev ?? []).filter((r) => r.paymentId !== paymentId));
      // The batch's contractor count and net just changed — without this the Pay
      // periods list above still advertised the removed statement's money.
      await refreshPeriods();
      // A per-session contractor has no tracked hours to send back, so don't
      // claim hours moved when nothing did.
      notify(
        res.data.unapproved > 0
          ? `${name} removed — their hours are back on Time & Approval to edit or re-approve.`
          : `${name} removed from this batch.`,
        { type: 'success' },
      );
    } finally {
      setBusy(false);
      setTimeout(() => {
        suppressSave.current = false;
      }, 1200);
    }
  };

  // Delete all statements
  const handleDeleteAll = async () => {
    suppressSave.current = true;
    setBusy(true);
    try {
      const res = await deleteAllStatements({
        companyId,
        periodStart,
        periodEnd,
        runType,
      });
      if (!res.ok) {
        notify(res.error, { type: 'error' });
        return;
      }
      setRows([]);
      // Keep the batch list in sync — the discarded period now shows 0 contractors
      // and ₱0, so it stays visible (and Recalculate-able) without a hard reload.
      await refreshPeriods();
      notify(
        `Cleared ${res.data.deleted} statement(s) — ${res.data.unapproved} time entr${res.data.unapproved === 1 ? 'y is' : 'ies are'} back on Time & Approval to review again.`,
        {
          type: 'success',
        },
      );
      setConfirmModal(null);
    } finally {
      setBusy(false);
      setTimeout(() => {
        suppressSave.current = false;
      }, 1200);
    }
  };

  // Misc modal save
  const handleMiscSave = (row: EditableRow, payload: MiscEdit) => {
    patchRow(row.workerId, miscPatch(row, payload));
    setMiscRowId(null);
  };

  // Find-or-create the employer's single open off-cycle batch and jump into it.
  const handleNewOffCycle = async () => {
    setBusy(true);
    try {
      const res = await openOffCycleBatch({ companyId });
      if (!res.ok) {
        notify(res.error, { type: 'error' });
        return;
      }
      // The batch must be in `periods` for loadSaved to resolve it.
      const list = await refreshPeriods();
      const row = list?.find((p) => p.id === res.data.batchId);
      if (row) selectBatch(row);
      else {
        setPeriodStart(res.data.periodStart);
        setPeriodEnd(res.data.periodEnd);
        setRunType('standard');
      }
      setShowOffCycle(true);
    } finally {
      setBusy(false);
    }
  };

  // Computed totals
  const totalNetCentavos = (rows ?? []).reduce(
    (s, r) => s + (r.netPhp != null ? Math.round(r.netPhp * 100) : 0),
    0,
  );
  const totalUsdCents = usdReference(centavos(totalNetCentavos), fxNum);

  // Display order only (editing/patchRow still keys off `rows` by workerId).
  const sortedRows = useMemo(
    () =>
      (rows ?? []).slice().sort(
        (a, b) =>
          nameDir *
          (a.displayName || a.name).localeCompare(b.displayName || b.name, undefined, {
            sensitivity: 'base',
          }),
      ),
    [rows, nameDir],
  );

  const isOpen = !currentPeriod || currentPeriod.state === 'open';
  const isLocked = currentPeriod?.state === 'locked';
  const isPaid = currentPeriod?.state === 'paid';
  // Off-cycle batches are paid from their added sessions, not recalculated.
  const isOffCycle = currentPeriod?.kind === 'off_cycle';
  const benefitType = runType === 'standard' ? null : runType;

  // Batch list. A period with no statements is listed nowhere: the schedule
  // creates periods whether or not anyone has worked in them, and "a future
  // period exists" is not news to the person running payroll. It stays
  // selectable via the Calculate card below (and reappears here the moment it
  // has statements) — `periods` is unfiltered, this is a render filter only.
  const hasStatements = (p: PeriodSummaryRow) => p.contractorCount > 0;
  const finishedBatches = periods.filter(
    (p) => (p.state === 'locked' || p.state === 'paid') && hasStatements(p),
  );
  const shownBatches = (
    showFinished ? periods : periods.filter((p) => p.state !== 'locked' && p.state !== 'paid')
  ).filter(hasStatements);

  return (
    <div>
      {/* ---- Batch list ---- */}
      <div className="card">
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'flex-start',
            flexWrap: 'wrap',
            gap: 8,
            marginBottom: 12,
          }}
        >
          <div>
            <h2 style={{ margin: 0 }}>Pay periods</h2>
            <p className="sub" style={{ margin: '4px 0 0' }}>
              {showFinished
                ? 'Every period with statements.'
                : 'Periods with statements in progress — empty ones are not listed.'}{' '}
              Select a period below to edit it, or use the Calculate card.
            </p>
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="btn ghost sm"
              disabled={busy}
              onClick={handleNewOffCycle}
              title="Open the employer's off-cycle batch (creates one if none is open)"
            >
              + New off-cycle run
            </button>
            {(['bonus', 'thirteenth', 'ha'] as const).map((t) => (
              <button
                key={t}
                type="button"
                className="btn ghost sm"
                disabled={busy}
                onClick={() => setBenefitRun({ type: t, stack: false })}
                title="Pick who goes on this run — it is paid as its own batch"
              >
                + {OFF_CYCLE_LABEL[t]}
              </button>
            ))}
            {finishedBatches.length > 0 && (
              <button
                type="button"
                className="btn ghost sm"
                onClick={() => setShowFinished((s) => !s)}
              >
                {showFinished
                  ? `Hide locked/paid (${finishedBatches.length})`
                  : `Show locked/paid (${finishedBatches.length})`}
              </button>
            )}
          </div>
        </div>

        {shownBatches.length === 0 ? (
          <EmptyState>
            Nothing in progress — no period has statements right now.{' '}
            {finishedBatches.length > 0
              ? 'Use "Show locked/paid" to see finished periods, or set a period start below and Calculate to begin one.'
              : 'Set a period start below and Calculate to begin one.'}
          </EmptyState>
        ) : (
          <div className="table-scroll">
            <table aria-label="Pay periods">
              <thead>
                <tr>
                  <th scope="col">Period</th>
                  <th scope="col">Pay date</th>
                  <th scope="col">Contractors</th>
                  <th scope="col">Net total</th>
                  <th scope="col">State</th>
                  <th scope="col" />
                </tr>
              </thead>
              <tbody>
                {shownBatches.map((b) => {
                  const isCur =
                    b.periodStart === periodStart &&
                    b.periodEnd === periodEnd &&
                    b.runType === runType;
                  return (
                    <tr key={b.id} style={isCur ? { background: '#eff6ff' } : undefined}>
                      <td className="card-title">
                        <b>
                          {b.kind === 'off_cycle'
                            ? OFF_CYCLE_LABEL[b.runType]
                            : `${fmtDate(b.periodStart)} – ${fmtDate(b.periodEnd)}`}
                        </b>
                        {b.kind === 'off_cycle' && (
                          <div className="muted" style={{ fontSize: 11 }}>
                            {b.runType === 'standard' ? 'catch-up · ' : ''}added{' '}
                            {fmtDate(b.periodStart)}
                          </div>
                        )}
                      </td>
                      <td data-label="Pay date">{fmtDate(b.payDate)}</td>
                      <td data-label="Contractors">{b.contractorCount}</td>
                      <td data-label="Net total">{money(centavosToPhp(b.totalNetCentavos))}</td>
                      <td data-label="State">
                        <Badge tone={periodStateTone(b.state)}>{periodStateLabel(b.state)}</Badge>
                      </td>
                      <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                        <button
                          type="button"
                          className="btn ghost sm"
                          disabled={busy}
                          onClick={() => {
                            if (b.kind === 'off_cycle') selectBatch(b);
                            else applyPeriodStart(b.periodStart);
                            // The editor card lives below this list — bring it into
                            // view so the selection is visible (otherwise the click
                            // looks like a no-op, especially for the current period).
                            document
                              .getElementById('pay-batch-card')
                              ?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                          }}
                        >
                          {b.state === 'open' ? 'Edit' : 'View'}
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* ---- Warning banners ---- */}
      {(unattributed.length > 0 ||
        unlinked.length > 0 ||
        skippedNoRate.length > 0 ||
        t13AlsoOn.length > 0) && (
        <div className="card">
          {unattributed.length > 0 && (
            <div
              className="banner"
              style={{
                background: 'var(--bad-soft)',
                borderColor: '#fecaca',
                color: 'var(--bad)',
                marginBottom: 8,
              }}
            >
              <b>⚠ {unattributed.length} approved entr(ies) couldn't be matched to a contractor:</b>{' '}
              {unattributed.slice(0, 8).join(', ')}
              {unattributed.length > 8 ? ` +${unattributed.length - 8} more` : ''}. Link them on the
              Contractors tab, then recalculate.
            </div>
          )}
          {unlinked.length > 0 && (
            <div
              className="banner"
              style={{
                background: 'var(--bad-soft)',
                borderColor: '#fecaca',
                color: 'var(--bad)',
                marginBottom: 8,
              }}
            >
              <b>
                ⚠ {unlinked.length} contractor(s) have approved time but aren't linked to this
                company.
              </b>
            </div>
          )}
          {skippedNoRate.length > 0 && (
            <div
              className="banner"
              style={{
                background: 'var(--warn-soft)',
                borderColor: 'var(--warn)',
                color: 'var(--warn)',
                marginBottom: t13AlsoOn.length > 0 ? 8 : 0,
              }}
            >
              <b>⚠ {skippedNoRate.length} contractor(s) skipped (no rate):</b>{' '}
              {skippedNoRate.slice(0, 8).join(', ')}
              {skippedNoRate.length > 8 ? ` +${skippedNoRate.length - 8} more` : ''}
            </div>
          )}
          {/* RP-29: the accrual is stateless — a second ticked period pays a
              second 13th month. Legitimate for a split payout, so this warns. */}
          {t13AlsoOn.length > 0 && (
            <div
              className="banner"
              style={{
                background: 'var(--warn-soft)',
                borderColor: 'var(--warn)',
                color: 'var(--warn)',
              }}
            >
              <b>⚠ 13th month already accrued this year on {t13AlsoOn.join(', ')}.</b> This run adds
              another full 13th month on top. Intended only if you are paying it in installments —
              otherwise untick "Include 13th month" and recalculate.
            </div>
          )}
        </div>
      )}

      {/* ---- Current period card ---- */}
      <div className="card" id="pay-batch-card">
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'flex-start',
            flexWrap: 'wrap',
            gap: 12,
            marginBottom: 12,
          }}
        >
          <div>
            <h2 style={{ margin: 0 }}>
              {isOffCycle
                ? OFF_CYCLE_LABEL[runType]
                : `Pay batch · ${fmtDate(periodStart)} – ${fmtDate(periodEnd)}`}
            </h2>
            {currentPeriod && (
              <p className="sub" style={{ margin: '4px 0 0' }}>
                Pay date <b>{fmtDate(payDate)}</b> · {rows?.length ?? 0} contractor(s) · Payout{' '}
                <b>{money(centavosToPhp(totalNetCentavos))}</b>
                {totalUsdCents != null && (
                  <span className="muted">
                    {' '}
                    (≈ ${(totalUsdCents / 100).toFixed(2)} ref @ {fxNum} PHP/USD)
                  </span>
                )}
              </p>
            )}
          </div>
          <div
            style={{
              display: 'flex',
              gap: 8,
              alignItems: 'center',
              flexWrap: 'wrap',
            }}
          >
            {currentPeriod && currentPeriod.state !== 'open' && (
              <Badge tone={periodStateTone(currentPeriod.state)}>🔒 {currentPeriod.state}</Badge>
            )}
            {/* RP-30: the server refuses to lock a period that isn't open, so a
                "Re-lock" click could only ever produce an error toast — use the
                Unlock button beside it instead. */}
            <button
              type="button"
              className="btn"
              disabled={busy || !isOpen}
              onClick={() =>
                setConfirmModal({
                  kind: 'lock',
                  message: `Lock ${rows?.length ?? 0} pay statement(s) for ${periodStart} → ${periodEnd}?`,
                  consequence:
                    'Locking freezes the snapshot for processing. Unlocking later needs a typed reason.',
                  confirmWord: 'LOCK',
                })
              }
            >
              {isLocked ? 'Locked' : isPaid ? 'Marked paid' : 'Lock batch for processing'}
            </button>
            {(isLocked || isPaid) && (
              <button
                type="button"
                className="btn ghost"
                disabled={busy || isPaid}
                style={{ borderColor: 'var(--bad)', color: 'var(--bad)' }}
                onClick={() => {
                  if (isPaid) {
                    notify('Period is marked PAID — go to Process & Pay → Mark all unpaid first.', {
                      type: 'warn',
                    });
                    return;
                  }
                  setConfirmModal({ kind: 'unlock' });
                }}
              >
                Unlock for editing…
              </button>
            )}
            {isOpen && rows && rows.length > 0 && (
              <button
                type="button"
                className="btn ghost"
                disabled={busy}
                style={{ borderColor: 'var(--bad)', color: 'var(--bad)' }}
                onClick={() =>
                  setConfirmModal({
                    kind: 'deleteAll',
                    message: `Clear all ${rows.length} pay statement(s) from the ${fmtDate(periodStart)} – ${fmtDate(periodEnd)} batch?`,
                    consequence:
                      'Sessions and tracked time are NOT deleted — they stay approved and go back to the unpaid queue. The batch itself stays open, empty, ready to recalculate. No money moves.',
                    confirmWord: 'CLEAR',
                  })
                }
              >
                {/* Not "Delete batch": the pay period survives, and no session
                    or time entry is ever deleted — the statements are. */}
                Clear batch
              </button>
            )}
          </div>
        </div>

        {/* Calculation options */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 16,
            flexWrap: 'wrap',
            marginBottom: 12,
          }}
        >
          <div className="field" style={{ margin: 0 }}>
            <label htmlFor={idPeriodStart} style={{ fontSize: 13 }}>
              Period start
            </label>
            <input
              id={idPeriodStart}
              type="date"
              value={periodStart}
              onChange={(e) => applyPeriodStart(e.target.value)}
              disabled={busy}
            />
          </div>
          <label style={{ fontSize: 13 }}>
            <input
              type="checkbox"
              checked={includeHA}
              onChange={(e) => setIncludeHA(e.target.checked)}
            />{' '}
            Include Health Allowance
          </label>
          <label style={{ fontSize: 13 }}>
            <input
              type="checkbox"
              checked={include13}
              onChange={(e) => setInclude13(e.target.checked)}
            />{' '}
            Include 13th-month
          </label>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <label htmlFor={idFxRef} style={{ fontSize: 12, color: 'var(--muted)' }}>
              FX ref
            </label>
            <input
              id={idFxRef}
              type="number"
              step="0.0001"
              value={fx}
              onChange={(e) => {
                setFx(e.target.value);
                // A typed rate is a real edit — it is persisted per row.
                dirty.current = true;
              }}
              style={{ width: 90 }}
              aria-label="PHP per USD exchange rate"
            />
          </span>
          {fxNote && (
            <span className="muted" style={{ fontSize: 11 }}>
              {fxNote}
            </span>
          )}
          {!isOffCycle && (
            <button
              type="button"
              className="btn ghost sm"
              disabled={busy}
              onClick={() => handleCalculate()}
            >
              {busy ? 'Working…' : 'Calculate / Recalculate'}
            </button>
          )}
          {/* The sessions modal resolves its batch by window as a STANDARD one —
              on a benefit run it would open a stray sessions period that day. */}
          {/* Stack a benefit onto the batch in view: one payment per contractor
              for everything on it (owner, 2026-12-08). On a benefit run its own
              type is simply "more contractors". */}
          {isOpen &&
            currentPeriod &&
            (['bonus', 'thirteenth', 'ha'] as const).map((t) => (
              <button
                key={t}
                type="button"
                className="btn ghost sm"
                disabled={busy}
                onClick={() => setBenefitRun({ type: t, stack: true })}
                title="Add to THIS batch — paid in the same transfer as the rest of it"
              >
                {t === benefitType ? '+ Contractors' : `+ ${STACK_LABEL[t]}`}
              </button>
            ))}
          {isOpen && !benefitType && (
            <button
              type="button"
              className="btn ghost sm"
              disabled={busy}
              onClick={() => setShowOffCycle(true)}
              title="Add a session for a per-session contractor, or pay approved sessions dated outside this period"
            >
              + Sessions
            </button>
          )}
          {/* RP-31: only offer the undo for the period it was captured in —
              restoring it while looking at another period would write the
              snapshot's rows into a batch you aren't seeing.
              ponytail: in-memory only, so it still evaporates on refresh;
              server-side snapshot storage (RP-23) is the upgrade path. */}
          {undoSnapshot?.periodId === currentPeriod?.id && currentPeriod?.state === 'open' && (
            <button
              type="button"
              className="btn ghost sm"
              disabled={busy}
              onClick={handleUndoRecalc}
              title="Restore the statements as they were before the last recalculation, including manual overrides and adjustments."
            >
              ↩ Undo recalculation
            </button>
          )}
        </div>

        {/* Draft table */}
        {rows === null && !busy && (
          <EmptyState>
            No saved draft for this period. Press <b>Calculate</b> to build one from approved time.
          </EmptyState>
        )}
        {busy && (
          <div style={{ textAlign: 'center', padding: 32 }}>
            <Spinner />
          </div>
        )}
        {rows !== null && !busy && rows.length === 0 && (
          <EmptyState>
            {isOffCycle
              ? benefitType
                ? 'Nobody on this run yet. Use "+ Contractors" to add them.'
                : 'No pay items yet. Use "+ Sessions" to add off-cycle pay.'
              : 'No statements. Recalculate to rebuild.'}
          </EmptyState>
        )}
        {rows !== null && !busy && rows.length > 0 && (
          <>
            <button
              type="button"
              onClick={() => setTableOpen((o) => !o)}
              aria-expanded={tableOpen}
              style={{
                width: '100%',
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                background: 'none',
                border: 'none',
                padding: '6px 0',
                font: 'inherit',
                fontWeight: 600,
                color: 'inherit',
                textAlign: 'left',
                cursor: 'pointer',
              }}
            >
              <span aria-hidden style={{ color: 'var(--muted)' }}>
                {tableOpen ? '▾' : '▸'}
              </span>
              Statements · {rows.length} contractor(s) · {money(centavosToPhp(totalNetCentavos))}
            </button>
            {tableOpen && (
              <>
                <div className="table-scroll keep-table">
                  <table aria-label="Pay statements">
                    <thead>
                      <tr>
                        <th
                          scope="col"
                          aria-sort={nameDir === 1 ? 'ascending' : 'descending'}
                          style={{ userSelect: 'none' }}
                        >
                          <button
                            type="button"
                            className="th-sort"
                            onClick={() => setNameDir((d) => (d === 1 ? -1 : 1))}
                          >
                            Contractor{nameDir === 1 ? ' ▲' : ' ▼'}
                          </button>
                        </th>
                        <th scope="col">Worked h</th>
                        <th scope="col">Exp h</th>
                        <th scope="col">Ratio</th>
                        <th scope="col">Rate ₱</th>
                        <th scope="col">Gross ₱</th>
                        <th scope="col">HA ₱</th>
                        <th scope="col">13th ₱</th>
                        <th scope="col">Lunch ₱</th>
                        <th scope="col">Bonus ₱</th>
                        <th scope="col">Misc ₱</th>
                        <th scope="col">Net ₱</th>
                        <th scope="col">≈ USD</th>
                        <th scope="col">Via</th>
                        {/* Pinned right: 15 columns put this past the fold, so
                            Remove was reachable only by side-scrolling. */}
                        <th scope="col" className="col-actions" />
                      </tr>
                    </thead>
                    <tbody>
                      {sortedRows.map((r) => {
                        const usdRef = usdReference(
                          r.netPhp != null ? centavos(Math.round(r.netPhp * 100)) : null,
                          fxNum,
                        );
                        const miscSum = r.miscItems.reduce((s, it) => {
                          const a = Number(it.amount) || 0;
                          return s + (it.kind === 'deduction' ? -a : a);
                        }, 0);
                        const pending = pendingByWorker.get(r.workerId);
                        const pricedEarly =
                          pending != null &&
                          pending.ratePhp === r.ratePhp &&
                          pending.effectiveFrom <= periodEnd;
                        return (
                          <tr
                            key={r.workerId}
                            style={
                              r.inactive
                                ? { background: 'var(--bad-soft)' }
                                : r.ratePhp == null
                                  ? { background: 'var(--warn-soft)' }
                                  : undefined
                            }
                          >
                            <td className="card-title">
                              <b
                                style={r.inactive ? { textDecoration: 'line-through' } : undefined}
                              >
                                {r.displayName || r.name}
                              </b>
                              <BenefitTagRow tags={r.tags} />
                              {r.holdReason && (
                                <div style={{ marginTop: 2, fontSize: 11 }}>
                                  <Badge tone="bad" style={{ fontSize: 10 }}>
                                    ✋ Held: {r.holdReason}
                                  </Badge>{' '}
                                  <button
                                    type="button"
                                    className="btn link sm"
                                    style={{ padding: '0 4px' }}
                                    disabled={busy}
                                    onClick={() => liftHold(r)}
                                  >
                                    Lift
                                  </button>
                                </div>
                              )}
                              {r.inactive && (
                                <Badge tone="bad" style={{ marginLeft: 6, fontSize: 10 }}>
                                  🚫 inactive
                                </Badge>
                              )}
                            </td>
                            {/* RP-32: per-session rows have no hours — showing
                                0.00 / 0 / 0% read as broken. Units × rate is
                                what makes their gross checkable. */}
                            <td data-label="Worked h">
                              {r.units != null
                                ? `${r.units} session${r.units === 1 ? '' : 's'}`
                                : r.workedHours.toFixed(2)}
                            </td>
                            <td data-label="Exp h">
                              {r.units != null ? <span className="muted">—</span> : r.expectedHours}
                            </td>
                            <td data-label="Ratio">
                              {r.units != null ? (
                                <span className="muted">—</span>
                              ) : (
                                `${(r.ratio * 100).toFixed(0)}%`
                              )}
                            </td>
                            <td data-label="Rate ₱">
                              {r.ratePhp == null ? (
                                <span className="muted">no rate</span>
                              ) : (
                                <>
                                  {r.ratePhp.toLocaleString('en-US')}
                                  {r.units != null && (
                                    <span className="muted" style={{ fontSize: 11 }}>
                                      {' '}
                                      /session
                                    </span>
                                  )}
                                  {pricedEarly && (
                                    <div className="muted" style={{ fontSize: 11 }}>
                                      at new rate · v{pending.version} pending signature
                                    </div>
                                  )}
                                </>
                              )}
                            </td>
                            <td data-label="Gross ₱">
                              {isOpen ? (
                                <>
                                  <input
                                    type="number"
                                    step="0.01"
                                    aria-label="Gross pay (₱)"
                                    value={r.grossPhp ?? ''}
                                    onChange={(e) => {
                                      const val = e.target.value;
                                      const overridden = val !== '' && val != null;
                                      patchRow(r.workerId, {
                                        grossPhp: overridden
                                          ? Number.parseFloat(val)
                                          : r.computedGrossPhp,
                                        overridden,
                                      });
                                    }}
                                    style={{
                                      width: 90,
                                      padding: '3px 6px',
                                      fontSize: 13,
                                      border: r.overridden
                                        ? '1px solid var(--accent)'
                                        : '1px solid var(--border)',
                                      background: r.overridden ? 'var(--accent-soft)' : '#fff',
                                    }}
                                  />
                                  {r.overridden && (
                                    <button
                                      type="button"
                                      className="btn ghost sm"
                                      style={{ marginLeft: 4, padding: '2px 6px' }}
                                      title="Revert to computed"
                                      aria-label="Revert to computed value"
                                      onClick={() =>
                                        patchRow(r.workerId, {
                                          grossPhp: r.computedGrossPhp,
                                          overridden: false,
                                        })
                                      }
                                    >
                                      ↺
                                    </button>
                                  )}
                                </>
                              ) : (
                                (r.grossPhp?.toLocaleString('en-US') ?? '—')
                              )}
                            </td>
                            <td data-label="HA ₱" style={{ whiteSpace: 'nowrap' }}>
                              {r.haPhp ? (
                                r.haPhp.toLocaleString('en-US')
                              ) : r.haPaidOn?.slice(0, 4) === periodStart.slice(0, 4) ? (
                                <span className="muted" style={{ fontSize: 11 }}>
                                  paid {fmtDate(r.haPaidOn)}
                                </span>
                              ) : (
                                '—'
                              )}
                              {isOpen && r.haPhp > 0 && (
                                <button
                                  type="button"
                                  className="btn ghost sm"
                                  style={{ marginLeft: 4, padding: '2px 6px' }}
                                  title="Already paid early: remove it from this batch and record when it was paid"
                                  onClick={() => markHaPaidEarly(r)}
                                >
                                  Paid early
                                </button>
                              )}
                            </td>
                            <td data-label="13th ₱">
                              {r.t13Php ? r.t13Php.toLocaleString('en-US') : '—'}
                            </td>
                            <td data-label="Lunch ₱">
                              {r.pddPhp ? r.pddPhp.toLocaleString('en-US') : '—'}
                            </td>
                            <td data-label="Bonus ₱">
                              {r.bonusPhp ? r.bonusPhp.toLocaleString('en-US') : '—'}
                            </td>
                            <td data-label="Misc ₱" style={{ whiteSpace: 'nowrap' }}>
                              <span
                                style={{
                                  display: 'inline-flex',
                                  gap: 6,
                                  alignItems: 'center',
                                }}
                              >
                                {Math.abs(miscSum) > 0.005 ? (
                                  <span
                                    style={{
                                      color: miscSum < 0 ? 'var(--bad)' : 'inherit',
                                    }}
                                  >
                                    {miscSum < 0 ? '-' : ''}
                                    {Math.abs(miscSum).toLocaleString('en-US', {
                                      minimumFractionDigits: 2,
                                    })}
                                  </span>
                                ) : (
                                  <span className="muted">—</span>
                                )}
                                {isOpen && (
                                  <button
                                    type="button"
                                    className="btn ghost sm"
                                    style={{ padding: '2px 8px', fontSize: 12 }}
                                    onClick={() => setMiscRowId(r.workerId)}
                                    title={
                                      r.miscItems.length
                                        ? `Edit ${r.miscItems.length} misc item(s)`
                                        : 'Add Misc items'
                                    }
                                  >
                                    {r.miscItems.length ? `Edit (${r.miscItems.length})` : '+ Misc'}
                                  </button>
                                )}
                              </span>
                            </td>
                            <td data-label="Net ₱">
                              <b>{r.netPhp == null ? '—' : r.netPhp.toLocaleString('en-US')}</b>
                              {r.offCyclePhp > 0 && (
                                <div
                                  className="muted"
                                  style={{ fontSize: 11 }}
                                  title="Includes off-cycle per-session / per-hour pay"
                                >
                                  incl. off-cycle ₱
                                  {r.offCyclePhp.toLocaleString('en-US', {
                                    minimumFractionDigits: 2,
                                  })}
                                </div>
                              )}
                            </td>
                            <td className="muted" data-label="≈ USD">
                              {usdRef == null
                                ? '—'
                                : `$${(usdRef / 100).toLocaleString('en-US', {
                                    minimumFractionDigits: 2,
                                  })}`}
                            </td>
                            <td data-label="Via">
                              {isOpen ? (
                                <select
                                  aria-label="Payout method"
                                  value={r.payoutMethod ?? ''}
                                  onChange={(e) =>
                                    patchRow(r.workerId, {
                                      payoutMethod: e.target.value || null,
                                    })
                                  }
                                  style={{
                                    padding: '3px 6px',
                                    fontSize: 13,
                                    border: r.payoutMethod
                                      ? '1px solid var(--border)'
                                      : '1px solid var(--warn)',
                                    background: r.payoutMethod ? '#fff' : 'var(--warn-soft)',
                                  }}
                                >
                                  <option value="">— set —</option>
                                  {PAYOUT_METHODS.map((m) => (
                                    <option key={m} value={m}>
                                      {payoutMethodLabel(m)}
                                    </option>
                                  ))}
                                </select>
                              ) : (
                                payoutMethodLabel(r.payoutMethod)
                              )}
                            </td>
                            <td
                              className="col-actions"
                              style={{ textAlign: 'right', whiteSpace: 'nowrap' }}
                            >
                              <Link
                                href={`/payroll/${r.paymentId}/print`}
                                target="_blank"
                                className="btn ghost sm"
                              >
                                Print
                              </Link>
                              {isOpen && (
                                <button
                                  type="button"
                                  className="btn ghost sm"
                                  disabled={busy}
                                  style={{
                                    borderColor: 'var(--bad)',
                                    color: 'var(--bad)',
                                    padding: '2px 8px',
                                    marginLeft: 6,
                                  }}
                                  onClick={() =>
                                    setConfirmModal({
                                      kind: 'deleteRow',
                                      paymentId: r.paymentId,
                                      name: r.name,
                                      message: `Remove ${r.name} from the ${fmtDate(periodStart)} – ${fmtDate(periodEnd)} batch?`,
                                      consequence:
                                        'Their sessions and tracked time are NOT deleted — they stay approved and go back to the unpaid queue, ready to pay in another run. What is lost is this statement: manual overrides and Misc items on it (recalculating rebuilds engine values only).',
                                    })
                                  }
                                >
                                  {/* Not "Delete": this removes a STATEMENT and
                                      releases the work, it never deletes a
                                      session or a time entry. */}
                                  Remove
                                </button>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                    <tfoot>
                      <tr>
                        <td colSpan={11} style={{ textAlign: 'right', fontWeight: 600 }}>
                          Total
                        </td>
                        <td>
                          <b>{money(centavosToPhp(totalNetCentavos))}</b>
                        </td>
                        <td />
                        <td />
                        <td />
                      </tr>
                    </tfoot>
                  </table>
                </div>
                <p className="muted" style={{ fontSize: 12, marginTop: 10 }}>
                  Contractors are <b>paid in PHP</b> (Net ₱). USD is a reference only (Net ÷ FX).{' '}
                  <b>Gross ₱ is editable</b> — a blue cell marks an override. Yellow rows have no
                  effective rate.
                </p>
              </>
            )}
          </>
        )}
      </div>

      {/* ---- Modals ---- */}

      {miscRowId !== null &&
        (() => {
          const row = (rows ?? []).find((r) => r.workerId === miscRowId);
          if (!row) {
            setMiscRowId(null);
            return null;
          }
          return (
            <MiscModal
              name={row.name}
              ratePhp={row.ratePhp}
              haPhp={row.haPhp}
              t13Php={row.t13Php}
              computedT13Php={row.computedT13Php}
              pddPhp={row.pddPhp}
              bonusPhp={row.bonusPhp}
              miscItems={row.miscItems}
              onSave={(payload) => handleMiscSave(row, payload)}
              onClose={() => setMiscRowId(null)}
            />
          );
        })()}

      {showOffCycle && (
        <OffCycleModal
          companyId={companyId}
          periodStart={periodStart}
          periodEnd={periodEnd}
          periodId={currentPeriod?.id ?? null}
          onClose={() => setShowOffCycle(false)}
          onSaved={() => {
            loadSaved();
          }}
        />
      )}

      {benefitRun && (
        <BenefitRunModal
          companyId={companyId}
          runType={benefitRun.type}
          target={
            benefitRun.stack && currentPeriod
              ? {
                  periodId: currentPeriod.id,
                  label: isOffCycle
                    ? `${OFF_CYCLE_LABEL[runType]} ${fmtDate(periodStart)}`
                    : `payroll ${fmtDate(periodStart)} – ${fmtDate(periodEnd)}`,
                }
              : null
          }
          onClose={() => setBenefitRun(null)}
          onSaved={async (batchId) => {
            // A new `periods` array re-runs loadSaved, so the rows follow.
            const list = await refreshPeriods();
            const row = list?.find((p) => p.id === batchId);
            if (row) selectBatch(row);
          }}
        />
      )}

      {confirmModal?.kind === 'recalculate' && (
        <ConfirmDangerModal
          title="Recalculate from tracked hours?"
          message={confirmModal.message}
          consequence={confirmModal.consequence}
          confirmWord={confirmModal.confirmWord}
          confirmLabel="Recalculate & overwrite"
          busy={busy}
          onConfirm={() => {
            setConfirmModal(null);
            handleCalculate(true);
          }}
          onCancel={() => setConfirmModal(null)}
        />
      )}

      {confirmModal?.kind === 'lock' && (
        <ConfirmDangerModal
          title="Lock this pay batch?"
          message={confirmModal.message}
          consequence={confirmModal.consequence}
          confirmWord={confirmModal.confirmWord}
          confirmLabel="Lock batch"
          busy={busy}
          onConfirm={() => {
            setConfirmModal(null);
            handleLock();
          }}
          onCancel={() => setConfirmModal(null)}
        />
      )}

      {confirmModal?.kind === 'deleteAll' && (
        <ConfirmDangerModal
          title="Clear this batch's statements?"
          message={confirmModal.message}
          consequence={confirmModal.consequence}
          confirmWord={confirmModal.confirmWord}
          confirmLabel="Clear batch"
          busy={busy}
          onConfirm={handleDeleteAll}
          onCancel={() => setConfirmModal(null)}
        />
      )}

      {confirmModal?.kind === 'deleteRow' && (
        <ConfirmDangerModal
          title="Remove this contractor from the batch?"
          message={confirmModal.message}
          consequence={confirmModal.consequence}
          confirmLabel="Remove from batch"
          busy={busy}
          onConfirm={() => {
            const { paymentId, name } = confirmModal;
            setConfirmModal(null);
            if (paymentId) handleDeleteStatement(paymentId, name ?? 'the contractor');
          }}
          onCancel={() => setConfirmModal(null)}
        />
      )}

      {confirmModal?.kind === 'unlock' && (
        <Modal
          title="Unlock period for editing?"
          maxWidth={480}
          onClose={() => {
            setConfirmModal(null);
            setUnlockReason('');
          }}
        >
          <p>
            Period:{' '}
            <b>
              {periodStart} → {periodEnd}
            </b>
          </p>
          <div
            style={{
              background: 'var(--warn-soft)',
              border: '1px solid var(--warn)',
              borderRadius: 6,
              padding: '10px 14px',
              marginBottom: 12,
              fontSize: 13,
            }}
          >
            Recalculating after unlock will REBUILD net amounts from hours — manual overrides
            (gross, lunch, 13th, bonus) <b>and Misc items</b> will be wiped. Lock again when done.
          </div>
          <div className="field">
            <label htmlFor="unlock-reason">Reason (required — typed text enables Unlock)</label>
            <input
              id="unlock-reason"
              value={unlockReason}
              onChange={(e) => setUnlockReason(e.target.value)}
              placeholder="e.g. Rate correction for Maria Santos"
            />
          </div>
          <div
            style={{
              display: 'flex',
              gap: 8,
              justifyContent: 'flex-end',
              marginTop: 12,
            }}
          >
            <button
              type="button"
              className="btn ghost"
              disabled={busy}
              onClick={() => {
                setConfirmModal(null);
                setUnlockReason('');
              }}
            >
              Cancel
            </button>
            <button
              type="button"
              className="btn danger"
              disabled={busy || !unlockReason.trim()}
              onClick={handleUnlock}
            >
              {busy ? 'Unlocking…' : 'Unlock'}
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
};
