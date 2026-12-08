/**
 * What to do with a Wise transfer the app has no payment row for.
 *
 * Pure: the caller supplies the transfer's facts and what the app knows about
 * the contractor; this returns ONE recommendation with the reason it was made,
 * so the operator can see why before clicking. Never a decision — every
 * recommendation is offered, and "Record…" / "Ignore" stay available.
 *
 * Order matters, strongest evidence first:
 *   1. link    — an unlinked payment row of theirs for the same amount, on a
 *                period this transfer could have paid. Same money: recording
 *                it too would count it twice.
 *   2. record  — the Wise reference says what it was for ("13th month pay
 *                advance", "Health Allowance 2026", "Lunch", "Bonus").
 *   3. record  — the reference names a period or says payroll.
 *   4. record  — the amount is one the app can name: the annual health
 *                allowance, their full 13th, their per-period rate, half their 13th.
 *   5. review  — nothing says what it was; the operator decides.
 */

import { periodFor, previousPeriod, utcMsToIso } from '@/lib/dates/periods';
import { type Centavos, majorToMinor } from '@/lib/money';
import { HA_ANNUAL, thirteenthYearFull } from '@/lib/pay/allowances';
import { referenceDates, referenceDesignation } from '@/lib/wise/reference';

const DAY_MS = 86_400_000;

export interface TransferFacts {
  amountPhp: number;
  /** Office-calendar day the money left Wise. */
  paidOn: string;
  reference: string | null;
}

/** A payment row of the contractor that no transfer is linked to. */
export interface UnlinkedRowFacts {
  paymentId: string;
  netPhp: number;
  periodStart: string;
  periodEnd: string;
}

export interface ContractorFacts {
  unlinked: readonly UnlinkedRowFacts[];
  /** Per-period rate on the paid day; null = no rate. */
  rate: Centavos | null;
  hireDate: string | null;
  salaried: boolean;
  thirteenthEligible: boolean;
  healthAllowanceEligible: boolean;
}

/** What a recorded transfer is designated as; 'payroll' = undesignated base pay. */
export type RecordKind =
  | 'payroll'
  | 'thirteenth_month'
  | 'health_allowance'
  | 'lunch'
  | 'pto'
  | 'backpay'
  | 'other';

export type Recommendation =
  | { action: 'link'; paymentId: string; periodStart: string; periodEnd: string; why: string }
  | {
      action: 'record';
      kind: RecordKind;
      /** Name for an 'other' designation (e.g. "Bonus"). */
      label?: string;
      periodStart: string;
      periodEnd: string;
      why: string;
    }
  | { action: 'review'; why: string };

export const RECORD_KIND_LABEL: Record<RecordKind, string> = {
  payroll: 'regular pay',
  thirteenth_month: '13th Month',
  health_allowance: 'Health Allowance',
  lunch: 'Lunch',
  pto: 'PTO',
  backpay: 'Backpay',
  other: 'Other',
};

const iso = (ms: number): string => utcMsToIso(ms);
const ms = (d: string): number => Date.parse(`${d}T00:00:00Z`);

export const recommendFor = (t: TransferFacts, c: ContractorFacts): Recommendation => {
  const amount = majorToMinor(t.amountPhp);
  const paid = ms(t.paidOn);
  const paidPeriod = periodFor(t.paidOn);
  const within = { periodStart: paidPeriod.start, periodEnd: paidPeriod.end };

  // 1. Same money as a row the app already has.
  const row = c.unlinked.find(
    (r) =>
      majorToMinor(r.netPhp) === amount &&
      paid >= ms(r.periodStart) &&
      paid <= ms(r.periodEnd) + 45 * DAY_MS,
  );
  if (row)
    return {
      action: 'link',
      paymentId: row.paymentId,
      periodStart: row.periodStart,
      periodEnd: row.periodEnd,
      why: `Same amount as their ${row.periodStart} → ${row.periodEnd} payment, which has no transfer linked.`,
    };

  // 2. The reference names the purpose.
  const quoted = t.reference ? `Wise reference “${t.reference}”.` : '';
  const named = referenceDesignation(t.reference);
  if (named) return { action: 'record', kind: named, ...within, why: quoted };
  if (/bonus/i.test(t.reference ?? ''))
    return { action: 'record', kind: 'other', label: 'Bonus', ...within, why: quoted };

  // 3. The reference names a period, or says payroll. A named date that is a
  // period's last day IS the period; anything else is a send date, and pay
  // goes out in arrears — the period before the one it was sent in.
  const arrears = previousPeriod(t.paidOn);
  const dates = referenceDates(t.reference).map(iso);
  const namedEnd = dates.find((d) => periodFor(d).end === d);
  if (namedEnd) {
    const p = periodFor(namedEnd);
    return {
      action: 'record',
      kind: 'payroll',
      periodStart: p.start,
      periodEnd: p.end,
      why: quoted,
    };
  }
  if (dates.length > 0 || /payroll|salary|sahod/i.test(t.reference ?? ''))
    return {
      action: 'record',
      kind: 'payroll',
      periodStart: arrears.start,
      periodEnd: arrears.end,
      why: quoted,
    };

  // 4. The amount is one the app can name.
  if (c.healthAllowanceEligible && amount === HA_ANNUAL)
    return {
      action: 'record',
      kind: 'health_allowance',
      ...within,
      why: 'The amount is the annual health allowance.',
    };
  // For a full-year contractor half the 13th IS one period's pay, so the rate
  // is checked between the two: a plain pay-sized transfer is far more often
  // pay than half a 13th.
  const year = t.paidOn.slice(0, 4);
  const full =
    c.thirteenthEligible && c.salaried && c.rate ? thirteenthYearFull(c.rate, c.hireDate, year) : 0;
  const thirteenth = (part: string): Recommendation => ({
    action: 'record',
    kind: 'thirteenth_month',
    ...within,
    why: `The amount is ${part} 13th month for ${year}.`,
  });
  if (full > 0 && amount === full) return thirteenth('their full');
  if (c.rate && amount === c.rate)
    return {
      action: 'record',
      kind: 'payroll',
      periodStart: arrears.start,
      periodEnd: arrears.end,
      why: 'The amount is their per-period rate.',
    };
  if (full > 0 && amount * 2 === full) return thirteenth('half their');

  return {
    action: 'review',
    why: t.reference
      ? `${quoted} Neither it nor the amount says what this was for.`
      : 'No Wise reference, and the amount matches nothing the app knows.',
  };
};
