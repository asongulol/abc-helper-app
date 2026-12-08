/**
 * Custom contractor report — the catalog of profile details an admin can pick
 * from, and the rows a pick produces. Pure, no DB: every value comes off the
 * roster row the Contractors screen already loads, so the report can show
 * nothing that screen does not.
 *
 * Adding a detail = one entry in REPORT_FIELDS.
 */

import type { RosterWorker } from '@/db/queries/workers';
import { csvEscape } from '@/lib/csv';
import { fullName } from '@/lib/names';
import { benefitTags, payModelFor } from '@/lib/pay/expected-hours';
import { type RateRow, resolveRate } from '@/lib/pay/rates';
import { payoutMethodLabel } from '@/lib/payroll/status-pills';

export type ReportCtx = { rates: readonly RateRow[]; today: string };

export type ReportField = {
  key: string;
  label: string;
  group: string;
  get: (w: RosterWorker, ctx: ReportCtx) => string;
};

const s = (v: string | number | null | undefined): string => (v == null ? '' : String(v));

const CONTRACT: Record<string, string> = {
  FT: 'Full-time',
  PT: 'Part-time',
  PH: 'Per hour',
  PS: 'Per session',
  PHS: 'Per hour / session',
};

const BASIS = {
  salaried: 'per pay period',
  per_hour: 'per hour',
  per_session: 'per session',
  unset: 'not set',
} as const;

/**
 * Every way the contractor can be paid, the one payroll uses marked "(active)".
 * A method counts as available when its details are on file; BPI and Other keep
 * no details in the profile, so they appear only when they are the active one.
 */
export const payMethods = (w: RosterWorker): string => {
  const onFile: Record<string, boolean> = {
    wise: !!(w.wiseRecipientId || w.wiseRecipientUuid || w.wiseTag),
    gcash: !!w.gcash,
    paymaya: !!w.paymaya,
    paypal: !!w.paypal,
  };
  return ['wise', 'bpi', 'gcash', 'paymaya', 'paypal', 'other']
    .filter((m) => m === w.payoutMethod || onFile[m])
    .map((m) => payoutMethodLabel(m) + (m === w.payoutMethod ? ' (active)' : ''))
    .join('; ');
};

/** Standing benefits as payroll applies them (part-time carries none). */
export const benefitsSummary = (w: RosterWorker): string => {
  const t = benefitTags(w.contract, w.payBasis, {
    ha: w.healthAllowanceEligible,
    thirteenth: w.thirteenthMonthEligible,
    ptoDays: w.ptoDaysPerYear,
  });
  return (
    [
      t.thirteenth && '13th month',
      t.ha && 'Health allowance',
      w.holidayPayEligible && 'Holiday pay',
      t.ptoDays > 0 && `PTO ${t.ptoDays} days/yr`,
    ]
      .filter(Boolean)
      .join('; ') || 'None'
  );
};

export const REPORT_FIELDS: readonly ReportField[] = [
  // Engagement
  { key: 'hireDate', label: 'Date of hire', group: 'Engagement', get: (w) => s(w.hireDate) },
  { key: 'status', label: 'Status', group: 'Engagement', get: (w) => w.linkStatus },
  {
    key: 'contract',
    label: 'Contract',
    group: 'Engagement',
    get: (w) => CONTRACT[w.contract] ?? w.contract,
  },
  { key: 'role', label: 'Role', group: 'Engagement', get: (w) => s(w.role) },
  { key: 'weeklyHours', label: 'Weekly hours', group: 'Engagement', get: (w) => s(w.weeklyHours) },
  {
    key: 'shift',
    label: 'Shift',
    group: 'Engagement',
    get: (w) => [w.shiftStart, w.shiftEnd].filter(Boolean).join('–'),
  },
  {
    key: 'hubstaffName',
    label: 'Hubstaff name',
    group: 'Engagement',
    get: (w) => s(w.hubstaffName),
  },

  // Rates
  {
    key: 'payRate',
    label: 'Pay rate (PHP)',
    group: 'Rates',
    get: (w, { rates, today }) => {
      const c = resolveRate(rates, w.workerId, today, today);
      return c == null ? '' : (c / 100).toFixed(2);
    },
  },
  {
    key: 'rateBasis',
    label: 'Rate basis',
    group: 'Rates',
    get: (w) => BASIS[payModelFor(w.contract, w.payBasis)],
  },
  { key: 'billRateUsd', label: 'Bill rate (USD)', group: 'Rates', get: (w) => s(w.billRateUsd) },
  {
    key: 'sessionRateUsd',
    label: 'Session rate (USD)',
    group: 'Rates',
    get: (w) => s(w.sessionRateUsd),
  },

  // Benefits
  { key: 'benefits', label: 'Benefits', group: 'Benefits', get: benefitsSummary },
  {
    key: 'haPaidOn',
    label: 'Health allowance paid on',
    group: 'Benefits',
    get: (w) => s(w.healthAllowancePaidOn),
  },
  {
    key: 't13PaidOn',
    label: '13th month paid on',
    group: 'Benefits',
    get: (w) => s(w.thirteenthMonthPaidOn),
  },

  // Pay methods
  {
    key: 'payMethods',
    label: 'Pay methods (active marked)',
    group: 'Pay methods',
    get: payMethods,
  },
  { key: 'wiseTag', label: 'Wisetag', group: 'Pay methods', get: (w) => s(w.wiseTag) },
  {
    key: 'wiseRecipientId',
    label: 'Wise recipient ID',
    group: 'Pay methods',
    get: (w) => s(w.wiseRecipientId),
  },
  { key: 'gcash', label: 'GCash', group: 'Pay methods', get: (w) => s(w.gcash) },
  { key: 'paymaya', label: 'PayMaya', group: 'Pay methods', get: (w) => s(w.paymaya) },
  { key: 'paypal', label: 'PayPal', group: 'Pay methods', get: (w) => s(w.paypal) },

  // Contact
  { key: 'email', label: 'Personal email', group: 'Contact', get: (w) => s(w.email) },
  { key: 'workEmail', label: 'Work email', group: 'Contact', get: (w) => s(w.workEmail) },
  { key: 'mobile', label: 'Personal phone', group: 'Contact', get: (w) => s(w.mobile) },
  {
    key: 'workNumber',
    label: 'Work phone',
    group: 'Contact',
    get: (w) =>
      [w.workNumber, w.workExtension && `ext ${w.workExtension}`].filter(Boolean).join(' '),
  },

  // Personal
  { key: 'dateOfBirth', label: 'Date of birth', group: 'Personal', get: (w) => s(w.dateOfBirth) },
  {
    key: 'maritalStatus',
    label: 'Marital status',
    group: 'Personal',
    get: (w) => s(w.maritalStatus),
  },
  { key: 'phAddress', label: 'Current address', group: 'Personal', get: (w) => s(w.phAddress) },
  {
    key: 'permanentAddress',
    label: 'Permanent address',
    group: 'Personal',
    get: (w) => s(w.permanentAddress),
  },
  {
    key: 'addressLandmark',
    label: 'Landmark',
    group: 'Personal',
    get: (w) => s(w.addressLandmark),
  },
  { key: 'postalCode', label: 'Postal code', group: 'Personal', get: (w) => s(w.postalCode) },
  {
    key: 'emergencyName',
    label: 'Emergency contact',
    group: 'Personal',
    get: (w) => s(w.emergencyName),
  },
  {
    key: 'emergencyRelationship',
    label: 'Emergency relationship',
    group: 'Personal',
    get: (w) => s(w.emergencyRelationship),
  },
  {
    key: 'emergencyMobile',
    label: 'Emergency phone',
    group: 'Personal',
    get: (w) => s(w.emergencyMobile),
  },

  // Education & about
  {
    key: 'educationLevel',
    label: 'Education level',
    group: 'Education & about',
    get: (w) => s(w.educationLevel),
  },
  { key: 'course', label: 'Course', group: 'Education & about', get: (w) => s(w.course) },
  { key: 'school', label: 'School', group: 'Education & about', get: (w) => s(w.school) },
  {
    key: 'yearGraduated',
    label: 'Year graduated',
    group: 'Education & about',
    get: (w) => s(w.yearGraduated),
  },
  {
    key: 'favoriteColor',
    label: 'Favorite color',
    group: 'Education & about',
    get: (w) => s(w.favoriteColor),
  },
  {
    key: 'favoriteFood',
    label: 'Favorite food',
    group: 'Education & about',
    get: (w) => s(w.favoriteFood),
  },
  { key: 'motto', label: 'Motto', group: 'Education & about', get: (w) => s(w.motto) },
];

/** Ticked when the report opens: the details the owner asked for by name. */
export const DEFAULT_REPORT_FIELDS: readonly string[] = [
  'hireDate',
  'payRate',
  'rateBasis',
  'benefits',
  'payMethods',
  'email',
  'workEmail',
  'mobile',
  'workNumber',
];

/** Header + one row per contractor; name first, then the picked fields in catalog order. */
export const contractorReportRows = (
  workers: readonly RosterWorker[],
  picked: ReadonlySet<string>,
  ctx: ReportCtx,
): { header: string[]; rows: string[][] } => {
  const fields = REPORT_FIELDS.filter((f) => picked.has(f.key));
  return {
    header: ['Contractor', ...fields.map((f) => f.label)],
    rows: workers.map((w) => [fullName(w), ...fields.map((f) => f.get(w, ctx))]),
  };
};

export const contractorReportCsv = (t: { header: string[]; rows: string[][] }): string =>
  [t.header, ...t.rows].map((r) => r.map(csvEscape).join(',')).join('\n');
