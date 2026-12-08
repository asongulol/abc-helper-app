/**
 * Benefit runs — dedicated off-cycle batches that pay ONE thing: a bonus, the
 * 13th month, or the health allowance (owner decisions 2026-11-30; pure math in
 * src/lib/pay/benefit-runs.ts).
 *
 * Quote → add, like contract backpay: `quoteBenefitRun` lists who the run is
 * for with the formula pre-fill; `addBenefitRunLines` re-prices server-side,
 * writes one ledger row per contractor (basis = the run type) on that run
 * type's open batch, and rebuilds each draft row from the ledger. An amount
 * that differs from the pre-fill needs a reason — a bonus pre-fills at ₱0, so
 * a bonus always carries a note.
 *
 * To change a line: remove it (removeOffCycleEntry, reason required for
 * 13th / HA) and add it again.
 */

import 'server-only';
import {
  fetchRates,
  fetchRoster,
  findOpenOffCycleBatch,
  findOrCreateOffCycleBatch,
  insertOffCycleItems,
  type NewOffCycleItem,
  officeToday,
} from '@/db/queries/payroll';
import { centavos, majorToMinor } from '@/lib/money';
import {
  type BenefitBasis,
  HA_RUN_PREFILL,
  haRunEligible,
  type ThirteenthPortion,
  thirteenthRunPrefill,
} from '@/lib/pay/benefit-runs';
import { payModelFor } from '@/lib/pay/expected-hours';
import { resolveRate } from '@/lib/pay/rates';
import { centavosToPhp, fullName, isInactiveWorker } from '@/lib/payroll/mappers';
import { logEvent } from '@/server/audit';
import { type PayrollDeps, realDeps, recomputeWorkerDraft } from '@/server/payroll';

export type BenefitRunCandidate = {
  workerId: string;
  name: string;
  /** The rate on the run date — stored on the ledger row. */
  ratePhp: number;
  /** Formula amount for this run: ₱0 for a bonus and for a fully-paid 13th. */
  prefillPhp: number;
  /** This benefit already on a payment row this calendar year (drafts included). */
  paidThisYearPhp: number;
  /** 13th runs: the year was paid outside the app on this date (profile "paid early"). */
  paidEarlyOn: string | null;
  /** Already on this run's open batch — remove that line to change it. */
  onRunPhp: number | null;
};

export type BenefitRunQuote = {
  companyId: string;
  runType: BenefitBasis;
  portion: ThirteenthPortion;
  /** The open batch's date, or today when the first add will create it. */
  runDate: string;
  batchId: string | null;
  candidates: BenefitRunCandidate[];
  /** Every line already on the open batch — including one whose contractor has
   *  since left the candidate list, so it can still be removed. */
  lines: {
    itemId: string;
    workerId: string;
    name: string;
    amountPhp: number;
    note: string | null;
  }[];
  warnings: string[];
};

type RunInput = {
  companyId: string;
  runType: BenefitBasis;
  /** 13th runs only; default half (one regular-run tick). */
  portion?: ThirteenthPortion | undefined;
  today?: string | undefined;
};

const PAID_COLUMN = {
  bonus: 'bonus_php',
  thirteenth: 'thirteenth_month_php',
  ha: 'health_allowance_php',
} as const;

const toMinor = (major: number | null | undefined) => majorToMinor(Number(major ?? 0));

/**
 * Who a benefit run is for, with each contractor's pre-fill. Active
 * contractors only, and every line needs a rate (a row without one has no
 * gross and is never persisted) — a missing rate is a warning, not a silent
 * drop.
 *   bonus      — everyone; pre-fill ₱0.
 *   thirteenth — 13th flag + salaried; a fully-paid contractor STAYS at ₱0.
 *   ha         — HA flag + 180 days from hire on the run date; dropped once
 *                this year's HA is paid (a payment row, or paid-early date).
 */
export const quoteBenefitRun = async (
  input: RunInput,
  deps?: PayrollDeps,
): Promise<BenefitRunQuote> => {
  const { db } = deps ?? (await realDeps());
  const { companyId, runType } = input;
  const portion = input.portion ?? 'half';
  const batch = await findOpenOffCycleBatch(db, companyId, runType);
  const runDate = batch?.periodStart ?? input.today ?? officeToday();
  const year = runDate.slice(0, 4);

  const [roster, rates, periods] = await Promise.all([
    fetchRoster(db, companyId),
    fetchRates(db, companyId),
    db
      .from('pay_periods')
      .select('id')
      .eq('company_id', companyId)
      .gte('period_start', `${year}-01-01`)
      .lte('period_start', `${year}-12-31`),
  ]);
  if (periods.error) throw new Error(`benefit run periods: ${periods.error.message}`);
  const periodIds = (periods.data ?? []).map((p) => p.id);
  const [paid, onRun] = await Promise.all([
    periodIds.length
      ? db
          .from('payments')
          .select('worker_id, bonus_php, thirteenth_month_php, health_allowance_php')
          .eq('company_id', companyId)
          .in('pay_period_id', periodIds)
      : Promise.resolve({ data: [], error: null }),
    batch
      ? db
          .from('off_cycle_pay_items')
          .select('id, worker_id, amount_php, description')
          .eq('pay_period_id', batch.id)
          .eq('basis', runType)
      : Promise.resolve({ data: [], error: null }),
  ]);
  for (const r of [paid, onRun]) if (r.error) throw new Error(`benefit run: ${r.error.message}`);

  const paidByWorker = new Map<string, number>();
  for (const p of paid.data ?? [])
    paidByWorker.set(
      p.worker_id,
      (paidByWorker.get(p.worker_id) ?? 0) + toMinor(p[PAID_COLUMN[runType]]),
    );
  const onRunByWorker = new Map<string, number>();
  for (const r of onRun.data ?? [])
    onRunByWorker.set(r.worker_id, (onRunByWorker.get(r.worker_id) ?? 0) + toMinor(r.amount_php));

  const warnings: string[] = [];
  const candidates: BenefitRunCandidate[] = [];
  for (const r of roster) {
    const w = r.worker;
    if (isInactiveWorker(w.status, r.linkStatus)) continue;
    const paidC = paidByWorker.get(r.workerId) ?? 0;
    const onRunC = onRunByWorker.get(r.workerId) ?? null;
    if (runType === 'thirteenth') {
      if (!w.thirteenthMonthEligible || payModelFor(r.contract, r.payBasis) !== 'salaried')
        continue;
    } else if (runType === 'ha') {
      if (!w.healthAllowanceEligible || !haRunEligible(w.hireDate, runDate)) continue;
      const paidElsewhere = paidC - (onRunC ?? 0) > 0;
      if (paidElsewhere || w.healthAllowancePaidOn?.slice(0, 4) === year) continue;
    }
    const name = fullName(w) || r.workerId;
    const rate = resolveRate(rates, r.workerId, runDate, runDate);
    if (rate === null) {
      warnings.push(`${name} has no rate on ${runDate} — set one to include them.`);
      continue;
    }
    const paidEarlyOn =
      runType === 'thirteenth' && w.thirteenthMonthPaidOn?.slice(0, 4) === year
        ? w.thirteenthMonthPaidOn
        : null;
    const prefill =
      runType === 'thirteenth'
        ? thirteenthRunPrefill({
            rate,
            hireDate: w.hireDate,
            year: Number(year),
            portion,
            paidThisYear: centavos(paidC),
            paidEarly: paidEarlyOn !== null,
          }).prefill
        : runType === 'ha'
          ? HA_RUN_PREFILL
          : centavos(0);
    candidates.push({
      workerId: r.workerId,
      name,
      ratePhp: centavosToPhp(rate),
      prefillPhp: centavosToPhp(prefill),
      paidThisYearPhp: centavosToPhp(centavos(paidC)),
      paidEarlyOn,
      onRunPhp: onRunC === null ? null : centavosToPhp(centavos(onRunC)),
    });
  }
  candidates.sort((a, b) => a.name.localeCompare(b.name));
  const nameOf = new Map(roster.map((r) => [r.workerId, fullName(r.worker) || r.workerId]));
  const lines = (onRun.data ?? [])
    .map((r) => ({
      itemId: r.id,
      workerId: r.worker_id,
      name: nameOf.get(r.worker_id) ?? r.worker_id,
      amountPhp: centavosToPhp(centavos(toMinor(r.amount_php))),
      note: r.description,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return {
    companyId,
    runType,
    portion,
    runDate,
    batchId: batch?.id ?? null,
    candidates,
    lines,
    warnings,
  };
};

const LABEL: Record<BenefitBasis, string> = {
  bonus: 'Bonus',
  thirteenth: '13th month',
  ha: 'Health allowance',
};

/**
 * Put contractors on a benefit run. Amounts are checked against a fresh quote,
 * never trusted: each must be above ₱0 (a ₱0 line would reach lock and Wise),
 * and one that differs from the pre-fill needs a reason, which lands in the
 * ledger description and the audit log.
 */
export const addBenefitRunLines = async (
  input: RunInput & {
    lines: { workerId: string; amountPhp: number; reason?: string | undefined }[];
  },
  deps?: PayrollDeps,
): Promise<{ batchId: string; count: number; totalPhp: number }> => {
  const resolved = deps ?? (await realDeps());
  const { db } = resolved;
  const { companyId, runType } = input;
  if (input.lines.length === 0) throw new Error('No contractors selected.');
  if (new Set(input.lines.map((l) => l.workerId)).size !== input.lines.length)
    throw new Error('A contractor is selected twice.');

  const quote = await quoteBenefitRun(input, resolved);
  const byId = new Map(quote.candidates.map((c) => [c.workerId, c]));
  const label =
    runType === 'thirteenth'
      ? `${LABEL.thirteenth} ${quote.runDate.slice(0, 4)} · ${quote.portion}`
      : runType === 'ha'
        ? `${LABEL.ha} ${quote.runDate.slice(0, 4)}`
        : LABEL.bonus;

  const priced = input.lines.map((l) => {
    const c = byId.get(l.workerId);
    if (!c) throw new Error('A selected contractor is not eligible for this run — reload.');
    if (c.onRunPhp !== null)
      throw new Error(`${c.name} is already on this run — remove the line to change it.`);
    if (!Number.isFinite(l.amountPhp) || majorToMinor(l.amountPhp) <= 0)
      throw new Error(`Enter an amount above ₱0 for ${c.name}.`);
    const reason = l.reason?.trim() || null;
    if (majorToMinor(l.amountPhp) !== majorToMinor(c.prefillPhp) && !reason)
      throw new Error(
        runType === 'bonus'
          ? `Add a note for ${c.name}'s bonus.`
          : `Give a reason for changing ${c.name}'s amount.`,
      );
    return { c, amountPhp: l.amountPhp, reason };
  });

  const batch = await findOrCreateOffCycleBatch(db, companyId, quote.runDate, runType);
  const rows: NewOffCycleItem[] = priced.map(({ c, amountPhp, reason }) => ({
    companyId,
    workerId: c.workerId,
    payPeriodId: batch.id,
    basis: runType,
    sessionId: null,
    // The batch date, so the unique index allows one line per benefit per run.
    workDate: batch.periodStart,
    units: null,
    ratePhp: c.ratePhp,
    amountPhp,
    description: reason ? `${label} — ${reason}` : label,
  }));
  try {
    await insertOffCycleItems(db, rows);
  } catch (e) {
    if (e instanceof Error && e.message === 'ALREADY_PAID')
      throw new Error('One of these contractors is already on this run — reload.');
    throw e;
  }

  for (const { c } of priced)
    await recomputeWorkerDraft(
      {
        companyId,
        periodId: batch.id,
        periodStart: batch.periodStart,
        periodEnd: batch.periodEnd,
        workerId: c.workerId,
        offCycleOnly: true,
      },
      resolved,
    );

  const totalPhp = centavosToPhp(
    centavos(priced.reduce((s, p) => s + majorToMinor(p.amountPhp), 0)),
  );
  await logEvent({
    companyId,
    action: 'benefit_run_add',
    entity: batch.id,
    detail: {
      run_type: runType,
      ...(runType === 'thirteenth' ? { portion: quote.portion } : {}),
      total_php: totalPhp,
      lines: priced.map((p) => ({
        worker: p.c.workerId,
        amount_php: p.amountPhp,
        prefill_php: p.c.prefillPhp,
        ...(p.reason ? { reason: p.reason } : {}),
      })),
    },
  });
  return { batchId: batch.id, count: rows.length, totalPhp };
};
