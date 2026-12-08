/**
 * Payroll mappers — the glue between DB rows and the pure calc engine
 * (legacy `calculate()` steps 1–3: attribution, aggregation, row building).
 *
 * Pure module: plain-data in, plain-data out. Queries live in src/db/queries;
 * the orchestration lives in src/server/payroll.ts (fetch → compute → persist,
 * the NPM-Helper-App service pattern).
 *
 * Money boundary: DB numeric(12,2) columns are PHP major units; everything
 * inside the engine is integer centavos. Conversions happen ONLY here.
 */

import {
  addMinor,
  type Centavos,
  centavos,
  majorToMinor,
  mulRatioMinor,
  zeroCentavos,
} from '@/lib/money';
import { healthAllowance, thirteenthYearFull } from '@/lib/pay/allowances';
import type { BenefitAmounts } from '@/lib/pay/benefit-runs';
import {
  type ContractorRowResult,
  calcContractorRow,
  composeNet,
  type MiscItem,
} from '@/lib/pay/calc';
import { payModelFor } from '@/lib/pay/expected-hours';
import type { Holiday } from '@/lib/pay/holidays';
import { type RateRow, resolveRate } from '@/lib/pay/rates';
import { buildMatchIndex, matchName } from '@/lib/time/attribution';

/** Centavos → PHP major units for DB writes (numeric(12,2)). */
export const centavosToPhp = (value: Centavos): number => Number((value / 100).toFixed(2));

/* ---------- plain-data row shapes (decoupled from generated DB types) ---------- */

export type TimeEntryRow = {
  workerId: string | null;
  sourceName: string | null;
  workDate: string;
  trackedSeconds: number;
  ptoSeconds: number;
};

export type RosterRow = {
  workerId: string;
  contract: string;
  /** worker_companies.pay_basis — 'hourly' | 'per_session' for a PHS engagement,
   *  else null. Drives per-unit pay for the shared-prod PHS contract type. */
  payBasis: string | null;
  hubstaffName: string | null;
  linkStatus: string | null;
  worker: {
    firstName: string | null;
    middleName: string | null;
    lastName: string | null;
    hireDate: string | null;
    status: string | null;
    payoutMethod: string | null;
    healthAllowanceEligible: boolean;
    /** Annual HA pay date override (month/day only); null = hire anniversary. */
    healthAllowanceDate?: string | null;
    /** workers.health_allowance_paid_on — this year's HA was paid outside the run. */
    healthAllowancePaidOn?: string | null;
    /** workers.thirteenth_month_paid_on — this year's 13th was paid outside the run. */
    thirteenthMonthPaidOn?: string | null;
    thirteenthMonthEligible: boolean;
    /** workers.pto_days_per_year — display only (run indicators). */
    ptoDaysPerYear?: number;
  };
};

export const fullName = (w: RosterRow['worker']): string =>
  [w.firstName, w.middleName, w.lastName].filter(Boolean).join(' ').trim();

/* ---------- attribution (legacy widByName + normName) ---------- */

export type AttributionResult = {
  /** Σ (tracked + pto) seconds per resolved worker. */
  secondsByWorker: Map<string, number>;
  /** Σ (tracked + pto) seconds per resolved worker, broken down by work_date.
   *  Used by the date-aware PH gross (F4) when a rate change lands mid-period. */
  secondsByWorkerByDate: Map<string, Map<string, number>>;
  /** Distinct work dates with any positive time, per worker. */
  daysByWorker: Map<string, Set<string>>;
  /** Approved rows whose contractor couldn't be resolved (source names). */
  unattributed: string[];
  /** Workers with approved time but no roster link in THIS company. */
  unlinkedWorkerIds: string[];
};

/**
 * Resolve every approved time entry to a worker and aggregate seconds.
 * Null `workerId` rows resolve by source name via the SHARED matcher
 * (src/lib/time/attribution.ts) — strict nameKey then loose first+last — so
 * calc-time attribution matches import-time exactly (audit 03 §3: the old local
 * matcher lacked the loose fallback, dropping loosely-matched workers to
 * `unattributed`). Nothing is silently dropped — unresolved rows are surfaced.
 */
export const attributeTimeEntries = (
  entries: readonly TimeEntryRow[],
  roster: readonly RosterRow[],
  /** (worker → work_dates) already paid via a per_hour off-cycle item — those
   *  days' hours are dropped here so they aren't ALSO paid by the windowed sum.
   *  ponytail: whole-DAY granularity. A date Set carries no units, so a 2-hour
   *  off-cycle item drops all 8 tracked hours of that day (RP-27) — it underpays,
   *  it never double-pays. Unreachable today: the off-cycle modal is per_session
   *  only, though the action and schema both accept per_hour. To pay the
   *  remainder instead, `fetchOffCycleItemsForPeriod` (src/db/queries/payroll.ts)
   *  must bucket the items' `units` as hours-per-date rather than a date Set, and
   *  this param widen to ReadonlyMap<string, ReadonlyMap<string, number>>. Note
   *  an amount-only item stores `units: null`, so that case must keep the
   *  whole-day drop regardless. */
  excludeDatesByWorker?: ReadonlyMap<string, ReadonlySet<string>>,
): AttributionResult => {
  const idx = buildMatchIndex(
    roster.map((r) => ({
      workerId: r.workerId,
      hubstaffName: r.hubstaffName,
      firstName: r.worker.firstName,
      middleName: r.worker.middleName,
      lastName: r.worker.lastName,
      // calc-time uses the `linked` set below for company scoping, not this flag.
      isInactive: false,
    })),
  );
  const linked = new Set(roster.map((r) => r.workerId));

  const secondsByWorker = new Map<string, number>();
  const secondsByWorkerByDate = new Map<string, Map<string, number>>();
  const daysByWorker = new Map<string, Set<string>>();
  const unattributed = new Set<string>();
  const unlinked = new Set<string>();

  for (const t of entries) {
    const wid =
      t.workerId ??
      (t.sourceName ? (matchName(t.sourceName, idx)?.workerId ?? undefined) : undefined);
    if (!wid) {
      unattributed.add(t.sourceName || '(no name)');
      continue;
    }
    if (!linked.has(wid)) {
      unlinked.add(wid);
      continue;
    }
    // Drop a day already paid via a per_hour off-cycle item (no double-pay).
    // RP-27: this drops the day's FULL tracked hours, not the hours the item
    // actually paid — see excludeDatesByWorker above for why and what it takes.
    if (excludeDatesByWorker?.get(wid)?.has(t.workDate)) continue;
    const secs = (Number(t.trackedSeconds) || 0) + (Number(t.ptoSeconds) || 0);
    secondsByWorker.set(wid, (secondsByWorker.get(wid) ?? 0) + secs);
    const byDate = secondsByWorkerByDate.get(wid) ?? new Map<string, number>();
    byDate.set(t.workDate, (byDate.get(t.workDate) ?? 0) + secs);
    secondsByWorkerByDate.set(wid, byDate);
    if (secs > 0) {
      const days = daysByWorker.get(wid) ?? new Set<string>();
      days.add(t.workDate);
      daysByWorker.set(wid, days);
    }
  }

  return {
    secondsByWorker,
    secondsByWorkerByDate,
    daysByWorker,
    unattributed: [...unattributed],
    unlinkedWorkerIds: [...unlinked],
  };
};

/**
 * F4: date-aware per-unit gross for PH/PS. Sums Σ rate(date) × units(date)
 * ONLY when the worker has ≥2 distinct non-null rates across the dates worked
 * (a genuine mid-period rate change). Returns undefined in every other case so
 * the engine falls back to its single-rate `rate × totalUnits` product
 * (byte-for-byte parity). `unitsByDate` is HOURS per date for PH, session units
 * per date for PS.
 */
const dateAwarePerUnitGross = (
  rates: readonly RateRow[],
  workerId: string,
  unitsByDate: ReadonlyMap<string, number> | undefined,
): Centavos | undefined => {
  if (!unitsByDate || unitsByDate.size === 0) return undefined;
  const distinct = new Set<number>();
  let total = zeroCentavos();
  for (const [date, units] of unitsByDate) {
    if (!(units > 0)) continue;
    const r = resolveRate(rates, workerId, date, date);
    if (r === null) return undefined; // partial-null ⇒ defer to single-rate behavior
    distinct.add(r);
    total = addMinor(total, mulRatioMinor(r, units));
  }
  return distinct.size >= 2 ? total : undefined;
};

/* ---------- statement building ---------- */

export type StatementRow = {
  workerId: string;
  name: string;
  contract: string;
  /** PHS pay_basis ('hourly' | 'per_session') or null — carried to the payment snapshot. */
  payBasis: string | null;
  payoutMethod: string | null;
  /** True when the worker or company link is no longer active (lock-time warning). */
  inactive: boolean;
  result: ContractorRowResult;
};

/**
 * Is this row a "no longer active" warning? Either side going non-active counts
 * — a worker archived globally, or their link to THIS company ended. A null
 * status is unknown, not inactive (legacy rows), so it never warns.
 *
 * Shared with fetchSavedPayments (RP-18): the saved snapshot renders the flag
 * long after buildStatements computed it, and both must agree on the rule.
 */
export const isInactiveWorker = (workerStatus: string | null, linkStatus: string | null): boolean =>
  (linkStatus !== null && linkStatus !== 'active') ||
  (workerStatus !== null && workerStatus !== 'active');

export type BuildStatementsArgs = {
  periodStart: string;
  periodEnd: string;
  attribution: AttributionResult;
  roster: readonly RosterRow[];
  /** Effective-dated rates for the company (PHP major units, as stored). */
  rates: readonly RateRow[];
  /** Most recent payout method previously used, per worker (fallback default). */
  lastPayoutMethod?: ReadonlyMap<string, string>;
  includeHealthAllowance?: boolean;
  includeThirteenth?: boolean;
  holidays?: readonly Holiday[];
  /** Σ approved session units in the period per worker (PS pay). */
  sessionsByWorker?: ReadonlyMap<string, number>;
  /** Approved session units per worker broken down by session_date (PS) — used
   *  by the date-aware gross (F4) when a rate change lands mid-period. */
  sessionUnitsByWorkerByDate?: ReadonlyMap<string, ReadonlyMap<string, number>>;
  /** Off-cycle per-session/per-hour earnings per worker (centavos), re-applied
   *  from the durable off_cycle_pay_items ledger so the line survives recalc. */
  offCycleByWorker?: ReadonlyMap<string, Centavos>;
  /** Σ per_session ledger units per worker — display-only count of the sessions
   *  `offCycleByWorker` already pays (see calcContractorRow.offCycleSessionUnits). */
  offCycleSessionUnitsByWorker?: ReadonlyMap<string, number>;
  /** Benefit-run ledger lines per worker (bonus / thirteenth / ha) — added to
   *  the matching component, never to off-cycle earnings or gross. */
  benefitsByWorker?: ReadonlyMap<string, BenefitAmounts>;
  /**
   * 13th month already on OTHER batches' payment rows this calendar year, per
   * worker (drafts included). Supplied whenever the 13th tick is on, so the
   * accrual can be held to what the year still owes — a contractor whose 13th
   * was advanced and imported gets ₱0 from the tick, not a second payment.
   * Omitted = the accrual is uncapped.
   */
  thirteenthPaidElsewhere?: ReadonlyMap<string, Centavos>;
};

/**
 * Put a benefit run's ledger lines on the row: each lands in its own component
 * and net is recomposed. Added on top of the engine's own figure, which is 0 on
 * a benefit batch (off-cycle batches run with the HA / 13th toggles off). A
 * no-rate row (gross null) stays unpayable — composeNet's one null rule.
 */
const withBenefits = (r: ContractorRowResult, b: BenefitAmounts): ContractorRowResult => {
  const healthAllowance = addMinor(r.healthAllowance, b.ha);
  const thirteenth = addMinor(r.thirteenth, b.thirteenth);
  const bonus = addMinor(r.bonus, b.bonus);
  return {
    ...r,
    healthAllowance,
    thirteenth,
    bonus,
    net: composeNet(r.gross, {
      healthAllowance,
      thirteenth,
      pddLunch: r.pddLunch,
      bonus,
      misc: r.misc,
      offCycle: r.offCycle,
    }),
  };
};

/** One engine pass per attributed worker — the heart of legacy `calculate()`. */
export const buildStatements = (args: BuildStatementsArgs): StatementRow[] => {
  const byId = new Map(args.roster.map((r) => [r.workerId, r]));
  const out: StatementRow[] = [];
  const processed = new Set<string>();

  const build = (workerId: string, workedSeconds: number) => {
    const link = byId.get(workerId);
    if (!link) return; // already surfaced as unlinked by attribution
    const w = link.worker;
    // F4: for per-unit work, compute a date-aware gross when the rate changed
    // mid-period (otherwise undefined → engine uses the single-rate product,
    // parity). per_hour uses hours-by-date; per_session uses session-units-by-date.
    const model = payModelFor(link.contract, link.payBasis);
    let perUnitGrossOverride: Centavos | undefined;
    if (model === 'per_hour') {
      const secsByDate = args.attribution.secondsByWorkerByDate.get(workerId);
      const hoursByDate = secsByDate
        ? new Map([...secsByDate].map(([d, s]) => [d, s / 3600]))
        : undefined;
      perUnitGrossOverride = dateAwarePerUnitGross(args.rates, workerId, hoursByDate);
    } else if (model === 'per_session') {
      perUnitGrossOverride = dateAwarePerUnitGross(
        args.rates,
        workerId,
        args.sessionUnitsByWorkerByDate?.get(workerId),
      );
    }
    const offCycleEarnings = args.offCycleByWorker?.get(workerId);
    // Allowances are for people currently engaged: an inactive contractor is
    // between assignments and an ended one has left, and neither earns the
    // anniversary HA or accrues 13th month. Gross still pays — work done is
    // owed — and so do the hand-typed pdd/bonus/misc lines, which an admin put
    // on the row deliberately.
    // ponytail: present-tense status, so recalculating an OPEN period for
    // someone active then but inactive now zeroes their allowance. Only open
    // periods can move (migration 18 freezes the money columns at lock), but
    // the blast radius is NOT one batch: `healthAllowance` pays in exactly one
    // anniversary period per year with no carry-forward, so zeroing it in that
    // one batch loses the worker's whole ₱20,000 for the year, permanently —
    // a fortnight on the bench around their anniversary is enough (#84). The
    // 13th accrues every period, so there the cost really is one batch.
    // `mergeManualColumns` now keeps a non-zero stored HA/13th across
    // single-row rebuilds, so the loss needs a deliberate Recalculate and the
    // hand-typed repair sticks. Real upgrade path: judge this as-of the period
    // instead of now. The 'ended' half is already datable —
    // worker_companies.ended_on now carries the last day — so it needs the
    // roster query to select it, not status history; only 'inactive', which
    // nothing dates, actually needs the history.
    const inactive = isInactiveWorker(w.status, link.linkStatus);
    const benefits = args.benefitsByWorker?.get(workerId);
    const rate = resolveRate(args.rates, workerId, args.periodStart, args.periodEnd);
    // Year's full 13th, less what other batches paid, less this batch's own
    // 13th lines (which `withBenefits` adds on top of the accrual below).
    const thirteenthCap = args.thirteenthPaidElsewhere
      ? thirteenthYearFull(rate, w.hireDate, args.periodStart.slice(0, 4)) -
        (args.thirteenthPaidElsewhere.get(workerId) ?? 0) -
        (benefits?.thirteenth ?? 0)
      : undefined;
    const engine = calcContractorRow({
      workedSeconds,
      sessionUnits: args.sessionsByWorker?.get(workerId) ?? 0,
      offCycleSessionUnits: args.offCycleSessionUnitsByWorker?.get(workerId) ?? 0,
      contract: link.contract,
      payBasis: link.payBasis,
      periodStart: args.periodStart,
      periodEnd: args.periodEnd,
      rate,
      ...(perUnitGrossOverride !== undefined ? { perUnitGrossOverride } : {}),
      ...(thirteenthCap !== undefined ? { thirteenthCap: centavos(thirteenthCap) } : {}),
      hireDate: w.hireDate,
      healthAllowanceEligible: w.healthAllowanceEligible,
      healthAllowanceDate: w.healthAllowanceDate ?? null,
      healthAllowancePaidOn: w.healthAllowancePaidOn ?? null,
      thirteenthMonthPaidOn: w.thirteenthMonthPaidOn ?? null,
      thirteenthMonthEligible: w.thirteenthMonthEligible,
      includeHealthAllowance: (args.includeHealthAllowance ?? true) && !inactive,
      includeThirteenth: (args.includeThirteenth ?? true) && !inactive,
      ...(args.holidays !== undefined ? { holidays: args.holidays } : {}),
      ...(offCycleEarnings !== undefined ? { offCycleEarnings } : {}),
    });
    const result = benefits ? withBenefits(engine, benefits) : engine;
    out.push({
      workerId,
      name: fullName(w) || workerId,
      contract: link.contract,
      payBasis: link.payBasis,
      payoutMethod: w.payoutMethod ?? args.lastPayoutMethod?.get(workerId) ?? null,
      inactive,
      result,
    });
    processed.add(workerId);
  };

  // Time-driven workers (salaried + per_hour, and any per_session who also
  // tracked time) — unchanged.
  for (const [workerId, workedSeconds] of args.attribution.secondsByWorker) {
    build(workerId, workedSeconds);
  }
  // Per-session workers (legacy PS, or PHS + pay_basis='per_session') are paid
  // from sessions even with no tracked time, so pull them in by their session
  // activity. Only per_session — never alters salaried/per_hour.
  if (args.sessionsByWorker) {
    for (const [workerId, units] of args.sessionsByWorker) {
      if (processed.has(workerId) || units <= 0) continue;
      const lk = byId.get(workerId);
      if (!lk || payModelFor(lk.contract, lk.payBasis) !== 'per_session') continue;
      build(workerId, 0);
    }
  }
  // A worker whose ONLY activity this period is an off-cycle pay item (no
  // tracked time, no in-window sessions) still needs a statement row to carry
  // the off-cycle earnings. Pull them in by their ledger presence.
  if (args.offCycleByWorker) {
    for (const [workerId, amount] of args.offCycleByWorker) {
      if (processed.has(workerId) || amount <= 0) continue;
      if (!byId.has(workerId)) continue; // not on this company's roster
      build(workerId, 0);
    }
  }
  // Same for a benefit run: its lines are the contractor's only activity there.
  if (args.benefitsByWorker) {
    for (const workerId of args.benefitsByWorker.keys()) {
      if (processed.has(workerId) || !byId.has(workerId)) continue;
      build(workerId, 0);
    }
  }
  // F7: an HA-eligible worker whose hire anniversary lands in THIS period must
  // get a statement row even with zero approved time — otherwise the once-a-year
  // ₱20k health allowance is silently lost (no carry-forward). calcContractorRow
  // pays HA on a zero-time row (gross 0 + HA) as long as the worker has a rate.
  if (args.includeHealthAllowance ?? true) {
    for (const r of args.roster) {
      if (processed.has(r.workerId)) continue;
      if (!r.worker.healthAllowanceEligible) continue;
      // Every loop above is ACTIVITY-driven, so an ended contractor can never
      // reach them — no time, no sessions, no ledger row. This one is driven by
      // a calendar date and roster membership alone, and `rates` are not
      // end-dated when someone leaves, so without this guard a recalc conjures a
      // ₱20k allowance for a contractor who left before the anniversary came
      // round. Inactive rows with real work still surface above and still pay
      // their gross (RP-18) — they just carry no allowance, same rule as here.
      // ponytail: judged at recalc time from present-tense status, the same
      // shortcut `build` takes. `worker_companies.ended_on` now records the last
      // day, but reading it here would only matter with status history to go
      // with it — see the note on the flags in `build`.
      if (isInactiveWorker(r.worker.status, r.linkStatus)) continue;
      if (
        healthAllowance(
          r.worker.hireDate,
          args.periodStart,
          args.periodEnd,
          r.worker.healthAllowanceDate,
          r.worker.healthAllowancePaidOn,
        ) <= 0
      )
        continue;
      build(r.workerId, 0);
    }
  }

  out.sort((a, b) => a.name.localeCompare(b.name));
  return out;
};

/* ---------- payments persistence shape ---------- */

export type PaymentDraft = {
  worker_id: string;
  /** Contract + pay_basis written onto the payment row (shared-prod columns) to
   *  record the pay basis at the time of the recalc. NOTE: unlike the money
   *  columns, these are NOT in the lock-enforce trigger's protected set, so they
   *  are not frozen on a locked row — treat them as last-recalc, not immutable. */
  contract: string;
  pay_basis: string | null;
  /** Approved session count for a per_session row (prod parity), null otherwise. */
  units: number | null;
  expected_hours: number;
  worked_hours: number;
  performance_ratio: number;
  rate_php: number | null;
  gross_php: number;
  health_allowance_php: number;
  thirteenth_month_php: number;
  pdd_lunch_php: number;
  bonus_php: number;
  /**
   * Informational performance shortfall (rate − gross); NOT subtracted from net.
   * DB column is `deduction_php` (shared-prod name); surfaced internally/UI as
   * "performance shortfall". Real, subtracted deductions live in misc_items.
   */
  deduction_php: number;
  /** Off-cycle per-session/per-hour earnings (ledger snapshot); 0 by default. */
  off_cycle_php: number;
  net_php: number;
  misc_items: MiscItem[];
  /**
   * The engine gross kept behind a manual override, and the marker `overridden`
   * is read from (`computed_gross_php != null`). A rebuild writes the engine's
   * own gross into `gross_php`, so there is nothing left to revert to — it must
   * clear this, or the row keeps claiming an override and ↺ restores a gross the
   * engine has since replaced. `mergeManualColumns` re-arms it when the rebuild
   * is a single-row one that must PRESERVE the override.
   */
  computed_gross_php: number | null;
  fx_rate: number | null;
  payout_currency: 'PHP';
  payout_amount: number;
  payout_method: string | null;
  status: 'draft';
};

/**
 * Engine result → payments row values (PHP major units, legacy storage
 * rounding preserved: worked 2 dp, ratio 4 dp). Rows with a null net (no
 * rate) are NOT persisted — callers must filter (legacy invariant).
 */
export const toPaymentDraft = (
  row: StatementRow,
  opts: { fxRate?: number | undefined },
): PaymentDraft | null => {
  const r = row.result;
  if (r.net === null || r.gross === null) return null;
  // The resolved rate is carried on the result: per-period (FT/PT) or per-unit
  // (per_hour/per_session). For FT/PT it equals gross + shortfall, so stored
  // rate_php is unchanged (parity); for per-unit it's the per-hour/session rate.
  const ratePhp = r.rate === null ? null : centavosToPhp(r.rate);
  return {
    worker_id: row.workerId,
    contract: row.contract,
    pay_basis: row.payBasis,
    units: r.units,
    expected_hours: r.expectedHours,
    worked_hours: Number(r.workedHours.toFixed(2)),
    performance_ratio: Number(r.ratio.toFixed(4)),
    rate_php: ratePhp,
    gross_php: centavosToPhp(r.gross),
    health_allowance_php: centavosToPhp(r.healthAllowance),
    thirteenth_month_php: centavosToPhp(r.thirteenth),
    pdd_lunch_php: centavosToPhp(r.pddLunch),
    bonus_php: centavosToPhp(r.bonus),
    deduction_php: centavosToPhp(r.shortfall),
    off_cycle_php: centavosToPhp(r.offCycle),
    net_php: centavosToPhp(r.net),
    misc_items: [],
    computed_gross_php: null,
    fx_rate: opts.fxRate ?? null,
    payout_currency: 'PHP',
    payout_amount: centavosToPhp(r.net),
    payout_method: row.payoutMethod,
    status: 'draft',
  };
};

/** Convenience for reading PHP major-unit numerics into the engine domain. */
export const phpToCentavos = (php: number | string | null): Centavos | null =>
  php == null ? null : (majorToMinor(Number(php)) as Centavos);
