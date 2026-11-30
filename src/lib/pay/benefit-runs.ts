/**
 * Benefit runs — dedicated off-cycle batches that pay ONE thing: a bonus, the
 * 13th month, or the health allowance (pay_periods.run_type, migration 51).
 * Pure pre-fill + eligibility math; owner decisions 2026-11-30.
 *
 * A run's lines are off_cycle_pay_items rows whose basis IS the run type
 * (migration 52); the engine routes them to the matching payments column.
 */

import { isoToUtcMs } from '@/lib/dates/periods';
import { type Centavos, centavos, zeroCentavos } from '@/lib/money';
import { HA_ANNUAL, HA_ELIG_DAYS, thirteenthAccrual } from '@/lib/pay/allowances';

export const BENEFIT_BASES = ['bonus', 'thirteenth', 'ha'] as const;
export type BenefitBasis = (typeof BENEFIT_BASES)[number];
export const isBenefitBasis = (b: string): b is BenefitBasis =>
  (BENEFIT_BASES as readonly string[]).includes(b);

/** Benefit ledger totals for one contractor on one batch, in centavos. */
export type BenefitAmounts = Record<BenefitBasis, Centavos>;
export const noBenefits = (): BenefitAmounts => ({
  bonus: zeroCentavos(),
  thirteenth: zeroCentavos(),
  ha: zeroCentavos(),
});

/** A 13th run pays half (one regular-run tick) or the full year at once. */
export type ThirteenthPortion = 'half' | 'full';

/**
 * 13th-month pre-fill for a run in `year`.
 *
 * half = (months worked this year ÷ 12) × the per-period rate, with the months
 * counted through DEC 31 of the run's year, not the run date (decision 6) —
 * still prorated from a mid-year hire. full = 2 × half (decision 1).
 *
 * Never more than what the year still owes: `paidThisYear` is every 13th
 * already on a payment row this year, and `paidEarly` (workers.
 * thirteenth_month_paid_on in this year) means the whole year went out outside
 * the app. A contractor who is fully paid pre-fills at ₱0 — they stay on the
 * list, the admin decides (decision 7).
 */
export const thirteenthRunPrefill = (args: {
  rate: Centavos | null;
  hireDate: string | null | undefined;
  year: number;
  portion: ThirteenthPortion;
  paidThisYear: Centavos;
  paidEarly: boolean;
}): { prefill: Centavos; full: Centavos } => {
  const half = thirteenthAccrual(args.rate, args.hireDate, `${args.year}-12-31`);
  const full = centavos(half * 2);
  if (args.paidEarly) return { prefill: zeroCentavos(), full };
  const want = args.portion === 'full' ? full : half;
  const owed = Math.max(0, full - args.paidThisYear);
  return { prefill: centavos(Math.min(want, owed)), full };
};

/**
 * HA run eligibility (decision 3): the 180-day mark from hire has passed on the
 * run date. The HA flag and "not already paid this calendar year" are the
 * caller's to check — they need the roster and the year's payment rows.
 * Unlike the regular run this ignores the anniversary: the run IS the owner
 * choosing to pay it now.
 */
export const haRunEligible = (hireDate: string | null | undefined, runDate: string): boolean =>
  !!hireDate && isoToUtcMs(runDate) >= isoToUtcMs(hireDate) + HA_ELIG_DAYS * 86_400_000;

/** HA run pre-fill: the fixed annual ₱20,000. */
export const HA_RUN_PREFILL = HA_ANNUAL;
