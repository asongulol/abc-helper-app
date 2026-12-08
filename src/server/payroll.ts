/**
 * Payroll service — fetch → compute → persist (NPM-Helper-App service pattern;
 * legacy `calculate()` orchestration without the React state).
 *
 * Uses the RLS user client; the caller (server action) must already have
 * verified the admin via getCurrentAdmin (ADR-0004 re-verification).
 */

import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createServerSupabase } from '@/db/clients/server';
import { createServiceClient } from '@/db/clients/service';
import { fetchOutstandingPackages, fetchPendingContractRates } from '@/db/queries/contracts';
import { fetchHolidaysConfig } from '@/db/queries/holidays';
import {
  clearPeriodSessionsPaid,
  countPendingTime,
  lockPeriod as dbLockPeriod,
  unlockPeriod as dbUnlockPeriod,
  deleteWorkerPayment,
  fetchApprovedTime,
  fetchLastPayoutMethods,
  fetchOffCycleItemsForPeriod,
  fetchPaymentForWorker,
  fetchPaymentRowsForRestore,
  fetchPeriodCalcFlags,
  fetchProcessPayments,
  fetchRates,
  fetchRoster,
  fetchRosterForPeriod,
  fetchSalariedCatchUpsForPeriodEnd,
  fetchSalariedCatchUpUnits,
  fetchSavedPayments,
  fetchSessionUnitsByWorker,
  fetchSessionUnitsByWorkerByDate,
  fetchThirteenthAccrualPeriods,
  fetchThirteenthPaidElsewhere,
  findPeriod,
  lockBlockedReason,
  lockWarningReason,
  markPeriodSessionsPaid,
  mergeManualColumns,
  type OpenPeriodRef,
  type PaymentSnapshotRow,
  PeriodClosedError,
  pruneDraftPaymentsExcept,
  requireOpenPeriod,
  savePriorPayments,
  sessionPaidWorkers,
  unlockBlockedReason,
  upsertDraftPayments,
} from '@/db/queries/payroll';
import type { Database } from '@/db/types';
import { holdFor } from '@/lib/contracts/package';
import { periodFor } from '@/lib/dates/periods';
import type { Centavos } from '@/lib/money';
import type { BenefitBasis } from '@/lib/pay/benefit-runs';
import { salariedCatchUpAmount } from '@/lib/pay/catch-up';
import { expectedHours, payModelFor } from '@/lib/pay/expected-hours';
import { resolveHolidaysForRange } from '@/lib/pay/holidays';
import { overlayPendingRates, resolveRate } from '@/lib/pay/rates';
import {
  attributeTimeEntries,
  buildStatements,
  type StatementRow,
  toPaymentDraft,
} from '@/lib/payroll/mappers';
import { groupWorkersByPeriod } from '@/lib/time/grouping';
import { logEvent } from '@/server/audit';
import type {
  CalculateDraftInput,
  LockPeriodInput,
  UnlockPeriodInput,
} from '@/types/schemas/payroll';

/**
 * DB seam: tests pass an in-memory fake (tests/fixtures/supabase-fake.ts);
 * production callers omit it and get the real clients. The two-client split is
 * part of the seam on purpose — which reads may bypass RLS stays visible at
 * every call site (ADR-0004).
 */
export type PayrollDeps = {
  /** RLS user client — every employer-scoped read/write. */
  db: SupabaseClient<Database>;
  /** Service-role client — ONLY the cross-company session reads (ADR-0004). */
  serviceDb: SupabaseClient<Database>;
};

export const realDeps = async (): Promise<PayrollDeps> => ({
  db: await createServerSupabase(),
  serviceDb: createServiceClient(),
});

/**
 * The rates Calculate prices with: the `rates` rows plus every sent / signed
 * contract version overlaid as if already countersigned (early pricing,
 * docs/CONTRACT-CHANGE-WIZARD-PLAN.md decision 5). The ONE seam — every
 * statement build and the salaried catch-up read through here, so a period
 * priced early and the catch-up on it later agree.
 */
const fetchPricingRates = async (db: PayrollDeps['db'], companyId: string) => {
  const [rates, pending] = await Promise.all([
    fetchRates(db, companyId),
    fetchPendingContractRates(db, companyId),
  ]);
  return overlayPendingRates(
    rates,
    pending.map((p) => ({
      workerId: p.workerId,
      amountPhp: p.ratePhp,
      effectiveStart: p.effectiveFrom,
    })),
  );
};

/**
 * Make the worker's DRAFT rows agree with their re-sign package
 * (docs/CONTRACT-CHANGE-WIZARD-PLAN.md decision 9): a row in the held period
 * or later is stamped `hold_reason` while anything in the package is unsigned,
 * and lifts on its own (`hold_lifted_by` null) when the last item is signed or
 * the version is withdrawn. A hold an admin lifted by hand stays lifted; a
 * system lift is re-armed if a later package holds the same open row. The
 * hold columns are operational, so a locked period's row can still be stamped
 * or lifted (migration 18) — hours were approved all along, nothing recomputes.
 * Runs after every draft build and on every package state change.
 */
export const syncPackageHolds = async (
  args: { companyId?: string | undefined; workerIds?: readonly string[] | undefined },
  deps?: PayrollDeps,
): Promise<{ held: number; lifted: number }> => {
  const { db } = deps ?? (await realDeps());
  const packages = await fetchOutstandingPackages(db, args);
  let q = db
    .from('payments')
    .select(
      'id, worker_id, hold_reason, hold_lifted_at, hold_lifted_by, pay_periods(period_start, kind)',
    )
    .eq('status', 'draft');
  if (args.companyId) q = q.eq('company_id', args.companyId);
  if (args.workerIds) q = q.in('worker_id', [...args.workerIds]);
  const { data, error } = await q;
  if (error) throw new Error(`payments: ${error.message}`);

  const now = new Date().toISOString();
  let held = 0;
  let lifted = 0;
  for (const row of data ?? []) {
    const p = row.pay_periods;
    if (!p) continue;
    const pkg = packages.get(row.worker_id) ?? null;
    const reason = holdFor({ start: p.period_start, kind: p.kind }, pkg);
    const isHeld = row.hold_reason != null && row.hold_lifted_at == null;
    let patch: Database['public']['Tables']['payments']['Update'] | null = null;
    if (reason && (row.hold_reason == null || (row.hold_lifted_at && !row.hold_lifted_by))) {
      patch = { hold_reason: reason, held_at: now, hold_lifted_at: null, hold_lifted_note: null };
      held += 1;
    } else if (reason && isHeld && row.hold_reason !== reason) {
      patch = { hold_reason: reason }; // the outstanding list shrank
    } else if (!reason && isHeld) {
      patch = {
        hold_lifted_at: now,
        hold_lifted_by: null,
        hold_lifted_note: pkg ? 'Package signed' : 'No package outstanding',
      };
      lifted += 1;
    }
    if (!patch) continue;
    const { error: upErr } = await db.from('payments').update(patch).eq('id', row.id);
    if (upErr) throw new Error(`payments hold: ${upErr.message}`);
  }
  return { held, lifted };
};

export type CalculateDraftResult = {
  periodId: string;
  rows: StatementRow[];
  /** Names whose approved time couldn't be matched to a contractor (legacy warning). */
  unattributed: string[];
  /** Workers with approved time but no link in this company (legacy warning). */
  unlinkedWorkerIds: string[];
  /** Rows skipped from persistence because the worker has no rate (net null). */
  skippedNoRate: string[];
  /**
   * F6: the period's payment rows as they were BEFORE this recalc (verbatim),
   * so the UI can offer an Undo that restores manual overrides/adjustments the
   * recalc discarded. Empty on a first calculate.
   */
  priorSnapshot: PaymentSnapshotRow[];
  /**
   * RP-29: other periods THIS YEAR that also ran the 13th-month accrual, as
   * `start → end` labels. Non-empty means this run accrues a second thirteenth
   * on top of theirs — legitimate for a split payout, a double-pay otherwise.
   */
  thirteenthAlsoOn: string[];
};

/**
 * Rebuild a period's statements purely from tracked hours and persist them as
 * DRAFT. Refuses to touch a locked/paid period. Recalculating discards manual
 * overrides/adjustments for rebuilt rows and prunes rows whose worker no longer
 * has approved time (F5); the UI owns the typed-word warning, and the prior rows
 * are returned as `priorSnapshot` so the caller can offer an Undo (F6).
 */
export const calculateDraft = async (
  input: CalculateDraftInput,
  deps?: PayrollDeps,
): Promise<CalculateDraftResult> => {
  const { db, serviceDb } = deps ?? (await realDeps());

  // Ensure the period exists & is open up-front so its id is known for the
  // off-cycle ledger read below (employer-scoped — RLS user client).
  // create:'always' re-derives the arrears pay date (RP-66: never trust
  // input.payDate) and records the toggles this run used, so rebuilding ONE
  // row later (an off-cycle / catch-up add) replays them instead of guessing
  // (RP-20).
  const period = await requireOpenPeriod(
    db,
    {
      companyId: input.companyId,
      start: input.periodStart,
      end: input.periodEnd,
      create: 'always',
      flags: {
        includeHa: input.includeHealthAllowance,
        includeThirteenth: input.includeThirteenth,
      },
    },
    'unlock it before recalculating',
  );
  // An off-period batch is paid ONLY from its added sessions (the ledger): no
  // tracked hours, no in-window sessions, no health allowance. It still appears
  // on Calculate and recalculates fine — it just rebuilds the ledger rows.
  const offCycleOnly = period.kind === 'off_cycle';

  const [entries, roster, rates, lastMethod, holidaysConfig] = await Promise.all([
    offCycleOnly
      ? Promise.resolve([] as Awaited<ReturnType<typeof fetchApprovedTime>>)
      : fetchApprovedTime(db, input.companyId, input.periodStart, input.periodEnd),
    fetchRosterForPeriod(db, input.companyId, input.periodStart),
    fetchPricingRates(db, input.companyId),
    fetchLastPayoutMethods(db, input.companyId),
    fetchHolidaysConfig(db, input.companyId),
  ]);
  // Custom observed holidays (or code defaults for unconfigured years) — reduce
  // FT/PT expected hours. THIS is what makes the Configuration editor affect pay.
  const holidays = resolveHolidaysForRange(holidaysConfig, input.periodStart, input.periodEnd);

  // Off-cycle per-session/per-hour pay lines, re-applied here so they survive
  // recalc (misc_items would not). byWorkerCentavos adds to net; perHourDates
  // drops in-window hours already paid off-cycle so they aren't double-paid.
  const offCycle = await fetchOffCycleItemsForPeriod(
    db,
    input.companyId,
    period.id,
    roster.map((r) => r.workerId),
  );

  // Per-session (PS) providers are paid by approved session count, not time.
  // service_sessions belong to CLIENT companies, so they're invisible under the
  // RLS user client to an admin scoped only to the employer. Payroll is
  // employer-side and must see ALL of a worker's approved client sessions
  // regardless of which admin runs it — read via the service role behind the
  // caller's already-verified admin identity (ADR-0004; see src/server/company.ts).
  // paid_at-marked sessions (already paid off-cycle) are excluded by the query.
  const sessionUnitsByWorkerByDate = offCycleOnly
    ? new Map<string, Map<string, number>>()
    : await fetchSessionUnitsByWorkerByDate(
        serviceDb,
        roster.map((r) => r.workerId),
        input.periodStart,
        input.periodEnd,
      );
  // Per-worker totals derived from the date buckets (PS gross + PS-only build).
  const sessionsByWorker = new Map<string, number>();
  for (const [workerId, byDate] of sessionUnitsByWorkerByDate) {
    let total = 0;
    for (const units of byDate.values()) total += units;
    sessionsByWorker.set(workerId, total);
  }

  const attribution = attributeTimeEntries(entries, roster, offCycle.perHourDatesByWorker);
  const thirteenthPaidElsewhere =
    !offCycleOnly && (input.includeThirteenth ?? true)
      ? await fetchThirteenthPaidElsewhere(
          db,
          input.companyId,
          input.periodStart.slice(0, 4),
          period.id,
        )
      : undefined;
  const rows = buildStatements({
    periodStart: input.periodStart,
    periodEnd: input.periodEnd,
    attribution,
    roster,
    rates,
    lastPayoutMethod: lastMethod,
    includeHealthAllowance: offCycleOnly ? false : input.includeHealthAllowance,
    includeThirteenth: offCycleOnly ? false : input.includeThirteenth,
    sessionsByWorker,
    sessionUnitsByWorkerByDate,
    offCycleByWorker: offCycle.byWorkerCentavos,
    offCycleSessionUnitsByWorker: offCycle.perSessionUnitsByWorker,
    benefitsByWorker: offCycle.benefitsByWorker,
    ...(thirteenthPaidElsewhere ? { thirteenthPaidElsewhere } : {}),
    holidays,
  });

  // F6: snapshot the prior rows (incl. manual overrides) before we overwrite
  // them, so the caller can offer an Undo. Captured after requireOpenPeriod so
  // period.id is known; before prune/upsert so the old values are still present.
  const priorSnapshot = await fetchPaymentRowsForRestore(db, period.id);
  // RP-23: park it on the period. The Undo used to post these rows back from
  // the browser and they were inserted verbatim — money columns, status and
  // paid_at included. Restoring by reference removes that trust boundary; the
  // returned copy is now only the UI's "is there anything to undo?" signal.
  await savePriorPayments(db, period.id, priorSnapshot);

  const drafts = rows
    .map((r) => toPaymentDraft(r, { fxRate: input.fxRate }))
    .filter((d): d is NonNullable<typeof d> => d !== null);

  // F5: recalc is authoritative for an OPEN period — remove payment rows for
  // workers no longer in the result (their approved time was retracted) so a
  // stale row can't be locked/paid. Runs before the upsert; the period is
  // guaranteed open by the guard above.
  await pruneDraftPaymentsExcept(
    db,
    period.id,
    drafts.map((d) => d.worker_id),
  );

  await upsertDraftPayments(db, input.companyId, period.id, drafts);
  await syncPackageHolds({ companyId: input.companyId }, { db, serviceDb });

  // RP-29: the 13th-month accrual is stateless, so ticking it on a second period
  // in the same year pays it twice. Only this layer can see the other periods.
  const thirteenthAlsoOn = input.includeThirteenth
    ? await fetchThirteenthAccrualPeriods(
        db,
        input.companyId,
        Number(input.periodStart.slice(0, 4)),
        period.id,
      )
    : [];

  await logEvent({
    companyId: input.companyId,
    action: 'recalculate',
    entity: `${input.periodStart} → ${input.periodEnd}`,
    detail: { rows: rows.length, persisted: drafts.length },
  });

  return {
    periodId: period.id,
    rows,
    unattributed: attribution.unattributed,
    unlinkedWorkerIds: attribution.unlinkedWorkerIds,
    skippedNoRate: rows.filter((r) => r.result.net === null).map((r) => r.name),
    priorSnapshot,
    thirteenthAlsoOn,
  };
};

/**
 * Recompute and upsert ONE worker's draft row for an open period — used after an
 * off-cycle pay item is added/removed. Rebuilds gross from current approved
 * time/sessions (already-paid sessions are excluded by the query's paid_at
 * filter, so a freshly-paid session is never double-counted) and re-applies the
 * off-cycle ledger total. Only the target worker's row is written; other rows
 * (and their manual adjustments) are left untouched.
 *
 * Caller must have verified the admin + company scope and that the period is
 * open (the payments period-open trigger also enforces it). Returns the new net
 * (PHP major units), or null when the worker has no rate / no row was produced.
 *
 * RP-20: the rebuild MERGES rather than upserts (`mergeManualColumns`), so the
 * target worker's Misc items, bonus, PDD lunch and gross override survive it.
 * The engine still owns gross/HA/13th/off-cycle: every caller but the salaried
 * catch-up marks sessions paid or frees them, which legitimately moves gross, so
 * the surgical off_cycle_php-only write addSalariedCatchUp uses would double-pay
 * here.
 */
export const recomputeWorkerDraft = async (
  args: {
    companyId: string;
    periodId: string;
    periodStart: string;
    periodEnd: string;
    workerId: string;
    /**
     * Off-cycle BATCH rows are built ONLY from the ledger — no hours, no in-window
     * sessions, no health allowance (the batch's window is just a label). The
     * worker's pay is the sum of their off_cycle_pay_items on this batch.
     */
    offCycleOnly?: boolean;
    /**
     * A benefit line of this basis was just REMOVED: forget the stored amount
     * for that column, or the merge below keeps it over the engine's zero (#84)
     * and the removed bonus / 13th / HA stays on the row.
     */
    dropStored?: BenefitBasis;
  },
  deps?: PayrollDeps,
): Promise<{ netPhp: number | null }> => {
  const offCycleOnly = args.offCycleOnly ?? false;
  const { db, serviceDb } = deps ?? (await realDeps());
  // RP-20: replay the toggles the period's Calculate ran with. Hardcoding
  // "HA on, 13th off" here rebuilt this one worker under different rules than
  // the rest of the batch (a run with HA off silently regained it; a year-end
  // run with the 13th-month accrual on silently lost it).
  const flags = await fetchPeriodCalcFlags(db, args.periodId);
  const [entries, roster, rates, lastMethod, holidaysConfig] = await Promise.all([
    offCycleOnly
      ? Promise.resolve([] as Awaited<ReturnType<typeof fetchApprovedTime>>)
      : fetchApprovedTime(db, args.companyId, args.periodStart, args.periodEnd),
    fetchRosterForPeriod(db, args.companyId, args.periodStart),
    fetchPricingRates(db, args.companyId),
    fetchLastPayoutMethods(db, args.companyId),
    fetchHolidaysConfig(db, args.companyId),
  ]);
  const holidays = resolveHolidaysForRange(holidaysConfig, args.periodStart, args.periodEnd);
  const rosterOne = roster.filter((r) => r.workerId === args.workerId);
  if (rosterOne.length === 0) return { netPhp: null }; // not on this company's roster

  const offCycle = await fetchOffCycleItemsForPeriod(db, args.companyId, args.periodId, [
    args.workerId,
  ]);
  const sessionUnitsByWorkerByDate = offCycleOnly
    ? new Map<string, Map<string, number>>()
    : await fetchSessionUnitsByWorkerByDate(
        serviceDb,
        [args.workerId],
        args.periodStart,
        args.periodEnd,
      );
  const sessionsByWorker = new Map<string, number>();
  for (const [workerId, byDate] of sessionUnitsByWorkerByDate) {
    let total = 0;
    for (const units of byDate.values()) total += units;
    sessionsByWorker.set(workerId, total);
  }

  const attribution = attributeTimeEntries(entries, rosterOne, offCycle.perHourDatesByWorker);
  const thirteenthPaidElsewhere =
    !offCycleOnly && flags.includeThirteenth
      ? await fetchThirteenthPaidElsewhere(
          db,
          args.companyId,
          args.periodStart.slice(0, 4),
          args.periodId,
        )
      : undefined;
  const rows = buildStatements({
    periodStart: args.periodStart,
    periodEnd: args.periodEnd,
    attribution,
    roster: rosterOne,
    rates,
    lastPayoutMethod: lastMethod,
    includeHealthAllowance: offCycleOnly ? false : flags.includeHa,
    includeThirteenth: offCycleOnly ? false : flags.includeThirteenth,
    sessionsByWorker,
    sessionUnitsByWorkerByDate,
    offCycleByWorker: offCycle.byWorkerCentavos,
    offCycleSessionUnitsByWorker: offCycle.perSessionUnitsByWorker,
    benefitsByWorker: offCycle.benefitsByWorker,
    ...(thirteenthPaidElsewhere ? { thirteenthPaidElsewhere } : {}),
    holidays,
  });
  const engineDrafts = rows
    .map((r) => toPaymentDraft(r, {}))
    .filter((d): d is NonNullable<typeof d> => d !== null);
  if (engineDrafts.length === 0) {
    // No payable activity left (e.g. the last off-cycle item was removed and the
    // worker had no in-period time/sessions) — drop any stale row.
    await deleteWorkerPayment(db, args.periodId, args.workerId);
    return { netPhp: null };
  }
  // RP-20: the engine owns what it computes; the row owns what a human typed.
  // Without this merge the rebuild upserted the raw draft and deleted the
  // worker's Misc items, bonus, PDD lunch and gross override.
  const stored = await fetchPaymentForWorker(db, args.periodId, args.workerId);
  const existing =
    stored && args.dropStored
      ? {
          ...stored,
          ...(args.dropStored === 'bonus'
            ? { bonusPhp: 0 }
            : args.dropStored === 'thirteenth'
              ? { t13Php: 0 }
              : { haPhp: 0 }),
        }
      : stored;
  const drafts = engineDrafts.map((d) => mergeManualColumns(d, existing));
  await upsertDraftPayments(db, args.companyId, args.periodId, drafts);
  await syncPackageHolds(
    { companyId: args.companyId, workerIds: [args.workerId] },
    { db, serviceDb },
  );
  return { netPhp: drafts[0]?.net_php ?? null };
};

/**
 * Make one period's batch agree with the time approved in its window.
 *
 * The invariant is about STATE, not about events: approved hours belong on
 * Calculate, whoever approved them and whenever. Reconciling only the entries
 * someone just clicked leaves every other approved worker stranded — including
 * everything approved before this existed, which has no click left to make.
 *
 * A batch is keyed on (company, period start, period end) and its pay date is
 * derived from that window, so the same pay date always resolves to the batch
 * that already exists rather than opening a second one.
 *   - empty batch → one `calculateDraft` pass builds every row at once.
 *   - has rows    → `recomputeWorkerDraft` for the workers that are missing from
 *                   it (plus `alsoWorkers`, whose hours just changed). That call
 *                   MERGES (RP-20), so Misc items, bonus, PDD lunch and gross
 *                   overrides a human typed survive.
 *
 * Recomputing only what's missing is what makes this safe to run on every visit
 * to Calculate: once the batch is complete it costs two reads and writes nothing.
 *
 * Never touches a locked/paid batch (the payments trigger refuses it anyway —
 * hours approved after a run closes are the salaried catch-up card's job) or an
 * off-cycle batch (paid from its own ledger, not from tracked hours). Creates a
 * period only when there is something to put in it.
 */
const reconcilePeriod = async (
  deps: PayrollDeps,
  companyId: string,
  start: string,
  end: string,
  alsoWorkers: readonly string[],
): Promise<{ workers: number; closed: boolean }> => {
  const { db } = deps;
  const approved = await fetchApprovedTime(db, companyId, start, end);
  const wanted = new Set(alsoWorkers);
  for (const e of approved) if (e.workerId) wanted.add(e.workerId);
  if (wanted.size === 0) return { workers: 0, closed: false };

  // Created with the same defaults the Calculate card ticks; an existing period
  // keeps whatever toggles its last run stored (create:'missing' never touches it).
  let period: OpenPeriodRef;
  try {
    period = await requireOpenPeriod(
      db,
      {
        companyId,
        start,
        end,
        create: 'missing',
        flags: { includeHa: true, includeThirteenth: false },
      },
      'approved time waits for the catch-up card',
    );
  } catch (e) {
    if (e instanceof PeriodClosedError) return { workers: 0, closed: true };
    throw e;
  }
  if (period.kind === 'off_cycle') return { workers: 0, closed: false };
  const flags = await fetchPeriodCalcFlags(db, period.id);
  const saved = await fetchSavedPayments(db, period.id);

  if (saved.length === 0) {
    const result = await calculateDraft(
      {
        companyId,
        periodStart: start,
        periodEnd: end,
        payDate: periodFor(start).payDate, // display-only; the server derives it (RP-66)
        includeHealthAllowance: flags.includeHa,
        includeThirteenth: flags.includeThirteenth,
      },
      deps,
    );
    return { workers: result.rows.length - result.skippedNoRate.length, closed: false };
  }

  const onBatch = new Set(saved.map((s) => s.workerId));
  const todo = [...wanted].filter((w) => !onBatch.has(w) || alsoWorkers.includes(w));
  // ponytail: sequential, and each call re-reads roster/rates/holidays. The list
  // is normally empty or tiny; hoist the shared reads into a batch variant if a
  // first reconcile of a big period ever feels slow.
  for (const workerId of todo) {
    await recomputeWorkerDraft(
      {
        companyId,
        periodId: period.id,
        periodStart: start,
        periodEnd: end,
        workerId,
      },
      deps,
    );
  }
  return { workers: todo.length, closed: false };
};

/**
 * Approve/reject/undo path: reconcile every period the decided days fall in.
 * The decided workers are forced through the rebuild even when they're already
 * on the batch — their hours are exactly what changed, and a full retraction has
 * to shrink or drop the row rather than leave it waiting to be paid.
 */
export const syncApprovedTimeToDrafts = async (
  args: {
    companyId: string;
    entries: readonly { workerId: string | null; workDate: string }[];
  },
  deps?: PayrollDeps,
): Promise<{ workers: number; closedPeriods: string[] }> => {
  const resolved = deps ?? (await realDeps());
  let workers = 0;
  const closedPeriods: string[] = [];

  for (const { start, end, workerIds } of groupWorkersByPeriod(args.entries)) {
    const res = await reconcilePeriod(resolved, args.companyId, start, end, workerIds);
    workers += res.workers;
    if (res.closed) closedPeriods.push(`${start} – ${end}`);
  }

  return { workers, closedPeriods };
};

/**
 * Opening Calculate on a period pulls in any approved time that isn't on the
 * batch yet — the catch-up for hours approved before the transfer existed, or
 * by any path that doesn't route through the approve buttons. A no-op once the
 * batch is complete.
 */
export const reconcileApprovedTime = async (
  args: {
    companyId: string;
    periodStart: string;
    periodEnd: string;
  },
  deps?: PayrollDeps,
): Promise<{ workers: number }> => {
  // A one-day window is an off-cycle batch, never a regular period: it takes no
  // approved time, and for a benefit run (no standard batch that day) the
  // reconcile would CREATE a stray one-day regular period.
  if (args.periodStart === args.periodEnd) return { workers: 0 };
  const resolved = deps ?? (await realDeps());
  const res = await reconcilePeriod(resolved, args.companyId, args.periodStart, args.periodEnd, []);
  return { workers: res.workers };
};

/**
 * Rebuild a worker's DRAFT rows on every open regular period from `from` on.
 * Send and void call it so early pricing (wizard decision 5) is true the moment
 * the version changes state, not on the next full Recalculate — a row built
 * before the send would otherwise sit at the old rate, and one built while the
 * version was out would keep the withdrawn rate. Single-row rebuilds merge
 * (RP-20), so hand edits survive. Returns the periods rebuilt.
 */
export const repriceOpenDrafts = async (
  args: { companyId: string; workerId: string; from: string },
  deps?: PayrollDeps,
): Promise<string[]> => {
  const resolved = deps ?? (await realDeps());
  const { data, error } = await resolved.db
    .from('payments')
    .select('pay_period_id, pay_periods(period_start, period_end, state, kind)')
    .eq('company_id', args.companyId)
    .eq('worker_id', args.workerId)
    .eq('status', 'draft');
  if (error) throw new Error(`payments: ${error.message}`);
  const done: string[] = [];
  for (const row of data ?? []) {
    const p = row.pay_periods;
    if (p?.state !== 'open' || p.kind === 'off_cycle' || p.period_end < args.from) continue;
    await recomputeWorkerDraft(
      {
        companyId: args.companyId,
        periodId: row.pay_period_id,
        periodStart: p.period_start,
        periodEnd: p.period_end,
        workerId: args.workerId,
      },
      resolved,
    );
    done.push(`${p.period_start} – ${p.period_end}`);
  }
  return done;
};

export type CatchUpCandidate = {
  workerId: string;
  name: string;
  contract: string;
  expectedHours: number;
  approvedHours: number;
  paidHours: number;
  caughtUpHours: number;
  leftoverHours: number;
  rateCentavos: Centavos | null;
  /** Engine-diff amount for ALL leftover hours (centavos); null without a rate. */
  amountCentavos: Centavos | null;
};

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Salaried (FT/PT) workers' approved-but-unpaid hours on an already-locked/paid
 * regular period: approved time now − hours that run paid (payments.worked_hours)
 * − hours already caught up (salaried_hours ledger rows keyed on the period_end).
 * Priced with the strict engine cap (salariedCatchUpAmount) at that period's
 * rate and holiday-adjusted expected hours — exactly what the run would have paid.
 */
export const salariedCatchUpCandidates = async (
  args: {
    companyId: string;
    periodId: string;
    periodStart: string;
    periodEnd: string;
    workerIds?: string[] | undefined;
  },
  deps?: PayrollDeps,
): Promise<CatchUpCandidate[]> => {
  const { db } = deps ?? (await realDeps());
  const [entries, roster, rates, holidaysConfig, saved] = await Promise.all([
    fetchApprovedTime(db, args.companyId, args.periodStart, args.periodEnd),
    fetchRoster(db, args.companyId),
    fetchPricingRates(db, args.companyId),
    fetchHolidaysConfig(db, args.companyId),
    fetchSavedPayments(db, args.periodId),
  ]);
  const salaried = roster.filter(
    (r) =>
      payModelFor(r.contract, r.payBasis) === 'salaried' &&
      (!args.workerIds || args.workerIds.includes(r.workerId)),
  );
  if (salaried.length === 0) return [];
  const caughtUp = await fetchSalariedCatchUpUnits(
    db,
    args.companyId,
    args.periodEnd,
    salaried.map((r) => r.workerId),
  );
  const holidays = resolveHolidaysForRange(holidaysConfig, args.periodStart, args.periodEnd);
  // Full roster for name matching; per_hour exclusion is irrelevant to salaried.
  const attribution = attributeTimeEntries(entries, roster);
  const paidByWorker = new Map(saved.map((p) => [p.workerId, p.workedHours]));

  return salaried.map((r) => {
    const approved = round2((attribution.secondsByWorker.get(r.workerId) ?? 0) / 3600);
    const paid = paidByWorker.get(r.workerId) ?? 0;
    const caught = caughtUp.get(r.workerId) ?? 0;
    // worked_hours is stored at 2 dp — round so float dust can't mint a row.
    const leftover = Math.max(0, round2(approved - paid - caught));
    const expected = expectedHours(r.contract, args.periodStart, args.periodEnd, holidays);
    const rate = resolveRate(rates, r.workerId, args.periodStart, args.periodEnd);
    const amount = salariedCatchUpAmount({
      rate,
      expectedHours: expected,
      paidHours: paid,
      caughtUpHours: caught,
      leftoverHours: leftover,
    });
    return {
      workerId: r.workerId,
      name: [r.worker.firstName, r.worker.lastName].filter(Boolean).join(' ').trim(),
      contract: r.contract,
      expectedHours: expected,
      approvedHours: approved,
      paidHours: paid,
      caughtUpHours: caught,
      leftoverHours: leftover,
      rateCentavos: rate,
      amountCentavos: amount,
    };
  });
};

/* ---------- Lock / unlock ---------- */

/**
 * Lock a pay period. Throws with the blocking reason: null-net rows, work the
 * draft doesn't pay (F2/RP-22), negative nets, or unconfirmed RP-18 warnings
 * (`confirmed` records that the admin saw them). Caller owns admin/company
 * verification (ADR-0004) and cache revalidation.
 */
export const lockRun = async (
  input: LockPeriodInput,
  deps?: PayrollDeps,
): Promise<{ lockedCount: number }> => {
  const { db, serviceDb } = deps ?? (await realDeps());

  const period = await requireOpenPeriod(
    db,
    {
      companyId: input.companyId,
      start: input.periodStart,
      end: input.periodEnd,
      runType: input.runType,
    },
    'unlock it before locking again',
  );

  const payments = await fetchSavedPayments(db, period.id);
  const noRate = payments.filter((p) => p.netPhp == null);
  if (noRate.length > 0) {
    const names = noRate.map((p) => p.name).join(', ');
    throw new Error(`${noRate.length} contractor(s) have no rate and cannot be locked: ${names}`);
  }

  // F2 / RP-22 / RP-34: refuse to lock while work exists in the window that
  // this draft does not pay — time still pending approval, or approved unpaid
  // sessions beyond the units the draft captured. Both are silent underpays.
  // Skip the reads entirely for an off-cycle batch: its window is a label, so
  // neither set is its work (the helper is exempt for the same reason).
  const isOffCycle = period.kind === 'off_cycle';
  let pendingCount = 0;
  let sessionUnits = new Map<string, number>();
  let ledgerSessionUnits = new Map<string, number>();
  if (!isOffCycle) {
    pendingCount = await countPendingTime(db, input.companyId, input.periodStart, input.periodEnd);
    // Sessions are CLIENT-company RLS-scoped (invisible to the employer admin)
    // — service client, restricted to this employer's per-session roster,
    // which is exactly the set whose gross comes from sessions (ADR-0004).
    const perSessionWorkerIds = (await fetchRoster(db, input.companyId))
      .filter((r) => payModelFor(r.contract, r.payBasis) === 'per_session')
      .map((r) => r.workerId);
    sessionUnits = await fetchSessionUnitsByWorker(
      serviceDb,
      perSessionWorkerIds,
      input.periodStart,
      input.periodEnd,
    );
    // The ledger part of each row's session count — netted off below so the
    // RP-22 comparison stays about the WINDOWED sessions the calc summed.
    ({ perSessionUnitsByWorker: ledgerSessionUnits } = await fetchOffCycleItemsForPeriod(
      db,
      input.companyId,
      period.id,
      perSessionWorkerIds,
    ));
  }
  const blockedByWork = lockBlockedReason(
    period.kind ?? 'regular',
    pendingCount,
    payments,
    sessionUnits,
    ledgerSessionUnits,
  );
  if (blockedByWork) throw new Error(blockedByWork);

  // New-2: a negative net (e.g. a deduction larger than earnings) would lock
  // and pay through as a negative remittance. Refuse — the row must be fixed.
  const negativeNet = payments.filter((p) => p.netPhp != null && p.netPhp < 0);
  if (negativeNet.length > 0) {
    const names = negativeNet.map((p) => p.name).join(', ');
    throw new Error(
      `${negativeNet.length} contractor(s) have a negative net and cannot be locked: ${names}`,
    );
  }

  // RP-18: inactive contractors and rows with no payout method are legitimate
  // to pay, but not silently — `confirmed` records that the admin saw them.
  const warning = lockWarningReason(payments, input.confirmed === true);
  if (warning) throw new Error(warning);

  // RP-03: no pay date passed — the period already holds the correct arrears
  // date from its creation; the lock must not overwrite it with period_end.
  await dbLockPeriod(db, period.id);

  // The calc pays approved in-window sessions by the windowed sum, but nothing
  // stamped them paid — so they stayed in the pickers and were re-payable
  // off-cycle in one click. Stamp exactly the set the calc summed. Off-cycle
  // batches are ledger-only and stamp at add time, so they're skipped here.
  // ponytail: no transaction across PostgREST calls — the lock is what matters;
  // a failed stamp surfaces as an error and re-locking is idempotent.
  if (period.kind !== 'off_cycle') {
    await markPeriodSessionsPaid(
      serviceDb,
      sessionPaidWorkers(payments),
      period.id,
      input.periodStart,
      input.periodEnd,
      new Date().toISOString(),
    );
  }

  const validCount = payments.filter((p) => p.netPhp != null).length;

  await logEvent({
    companyId: input.companyId,
    action: 'lock',
    entity: `${input.periodStart} → ${input.periodEnd}`,
    detail: { contractors: validCount },
  });

  return { lockedCount: validCount };
};

/**
 * Unlock a locked period back to open, releasing the sessions its lock stamped.
 * Throws while a Wise draft or salaried catch-up still hangs off the run
 * (RP-10/RP-12). Caller owns admin/company verification and revalidation.
 */
export const unlockRun = async (input: UnlockPeriodInput, deps?: PayrollDeps): Promise<void> => {
  const { db, serviceDb } = deps ?? (await realDeps());

  const period = await findPeriod(
    db,
    input.companyId,
    input.periodStart,
    input.periodEnd,
    input.runType,
  );
  if (!period) throw new Error('Period not found.');
  if (period.state === 'paid') throw new Error('Period is paid — mark all unpaid first.');
  if (period.state !== 'locked') throw new Error(`Period is not locked (state: ${period.state}).`);

  // RP-10/RP-12: reopening the draft lets a recalc rewrite (or prune) rows,
  // which silently orphans a live Wise draft and re-pays hours a salaried
  // catch-up already covered. Refuse while either is outstanding.
  // Off-cycle batches don't recalc salaried gross, and their period_end is
  // just "today", so only their Wise drafts matter.
  const blocked = unlockBlockedReason(
    await fetchProcessPayments(db, period.id),
    period.kind === 'off_cycle'
      ? []
      : await fetchSalariedCatchUpsForPeriodEnd(db, input.companyId, input.periodEnd),
  );
  if (blocked) throw new Error(blocked);

  await dbUnlockPeriod(db, period.id);
  // Release the sessions the lock stamped so the reopened draft can pay them
  // again (off-cycle ledger sessions are left held — see the query).
  await clearPeriodSessionsPaid(serviceDb, period.id);

  await logEvent({
    companyId: input.companyId,
    action: 'unlock_period',
    entity: `${input.periodStart} → ${input.periodEnd}`,
    detail: { reason: input.reason, previous_state: period.state },
  });
};
