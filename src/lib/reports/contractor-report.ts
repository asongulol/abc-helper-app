/**
 * Report builder — the catalog of contractor details an admin can pick from,
 * the suggested reports built on it, the year/month window, and the rows a
 * pick produces. Pure, no DB: the page loads the roster, rates, extras and pay
 * statements; everything here is arithmetic over them.
 *
 * Adding a detail = one row in REPORT_FIELDS. Adding a suggested report = one
 * entry in SUGGESTED_REPORTS.
 */

import { z } from 'zod';
import type { RosterWorker } from '@/db/queries/workers';
import { csvEscape } from '@/lib/csv';
import { fullName } from '@/lib/names';
import { benefitTags, payModelFor } from '@/lib/pay/expected-hours';
import { type RateRow, resolveRate } from '@/lib/pay/rates';
import { payoutMethodLabel } from '@/lib/payroll/status-pills';

/** Details that live outside the roster row, pre-rendered as text by
 *  fetchContractorExtras (src/db/queries/reports.ts). */
export type ExtraKey =
  | 'startedOn'
  | 'endedOn'
  | 'hubstaffUserId'
  | 'profileCreated'
  | 'clients'
  | 'wiseRecipients'
  | 'documents'
  | 'contractVersion'
  | 'contractEffective'
  | 'contractSigned'
  | 'contractCountersigned'
  | 'noticeDays'
  | 'position'
  | 'schedule'
  | 'portalEmail'
  | 'portalStatus'
  | 'lastLogin'
  | 'onboardingStage'
  | 'onboardingCompleted';
export type ContractorExtras = Partial<Record<ExtraKey, string>>;

export type PayTotals = {
  periods: number;
  hours: number;
  gross: number;
  ha: number;
  t13: number;
  net: number;
  paid: number;
};

export type ReportCtx = {
  rates: readonly RateRow[];
  today: string;
  extras: Readonly<Record<string, ContractorExtras>>;
  /** Pay totals inside the year/month window; a worker with no statement there is absent. */
  pay: ReadonlyMap<string, PayTotals>;
};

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

/** Start date of the rate in effect today (the row resolveRate picks). */
const rateSince = (w: RosterWorker, { rates, today }: ReportCtx): string =>
  rates
    .filter(
      (r) =>
        r.workerId === w.workerId &&
        r.effectiveStart <= today &&
        (r.effectiveEnd === null || r.effectiveEnd >= today),
    )
    .map((r) => r.effectiveStart)
    .sort()
    .at(-1) ?? '';

type Get = ReportField['get'];
const group = (name: string, rows: Array<[key: string, label: string, get: Get]>): ReportField[] =>
  rows.map(([key, label, get]) => ({ key, label, group: name, get }));
const extra =
  (k: ExtraKey): Get =>
  (w, c) =>
    c.extras[w.workerId]?.[k] ?? '';
const pay =
  (k: keyof PayTotals, dp = 2): Get =>
  (w, c) => {
    const t = c.pay.get(w.workerId);
    return t ? t[k].toFixed(dp) : '';
  };

export const PAY_GROUP = 'Pay totals (year / month)';

export const REPORT_FIELDS: readonly ReportField[] = [
  ...group('Engagement', [
    ['hireDate', 'Date of hire', (w) => s(w.hireDate)],
    ['status', 'Status', (w) => w.linkStatus],
    ['contract', 'Contract', (w) => CONTRACT[w.contract] ?? w.contract],
    ['role', 'Role', (w) => s(w.role)],
    ['clients', 'Clients', extra('clients')],
    ['weeklyHours', 'Weekly hours', (w) => s(w.weeklyHours)],
    ['shift', 'Shift', (w) => [w.shiftStart, w.shiftEnd].filter(Boolean).join(' - ')],
    ['startedOn', 'Engagement start', extra('startedOn')],
    ['endedOn', 'Engagement end', extra('endedOn')],
    ['hubstaffName', 'Hubstaff name', (w) => s(w.hubstaffName)],
    ['hubstaffUserId', 'Hubstaff user ID', extra('hubstaffUserId')],
  ]),
  ...group('Rates', [
    [
      'payRate',
      'Pay rate (PHP)',
      (w, { rates, today }) => {
        const c = resolveRate(rates, w.workerId, today, today);
        return c == null ? '' : (c / 100).toFixed(2);
      },
    ],
    ['rateBasis', 'Rate basis', (w) => BASIS[payModelFor(w.contract, w.payBasis)]],
    ['rateSince', 'Rate effective since', rateSince],
    ['billRateUsd', 'Bill rate (USD)', (w) => s(w.billRateUsd)],
    ['sessionRateUsd', 'Session rate (USD)', (w) => s(w.sessionRateUsd)],
  ]),
  ...group('Benefits', [
    ['benefits', 'Benefits', benefitsSummary],
    // Month-day only: the year stored with the override is meaningless.
    ['haDate', 'Health allowance date (MM-DD override)', (w) => s(w.healthAllowanceDate?.slice(5))],
    ['haPaidOn', 'Health allowance paid on', (w) => s(w.healthAllowancePaidOn)],
    ['t13PaidOn', '13th month paid on', (w) => s(w.thirteenthMonthPaidOn)],
  ]),
  ...group('Pay methods', [
    ['payMethods', 'Pay methods (active marked)', payMethods],
    ['wiseRecipients', 'Wise recipients (default first)', extra('wiseRecipients')],
    ['wiseRecipientId', 'Wise recipient ID', (w) => s(w.wiseRecipientId)],
    ['wiseRecipientUuid', 'Wise recipient UUID', (w) => s(w.wiseRecipientUuid)],
    ['wiseTag', 'Wisetag', (w) => s(w.wiseTag)],
    ['gcash', 'GCash', (w) => s(w.gcash)],
    ['paymaya', 'PayMaya', (w) => s(w.paymaya)],
    ['paypal', 'PayPal', (w) => s(w.paypal)],
  ]),
  ...group(PAY_GROUP, [
    ['payPeriods', 'Pay periods', pay('periods', 0)],
    ['payHours', 'Hours', pay('hours')],
    ['payGross', 'Gross PHP', pay('gross')],
    ['payHa', 'Health allowance PHP', pay('ha')],
    ['payT13', '13th month PHP', pay('t13')],
    ['payNet', 'Net PHP', pay('net')],
    ['payPaid', 'Paid PHP', pay('paid')],
  ]),
  ...group('Contact', [
    ['email', 'Personal email', (w) => s(w.email)],
    ['workEmail', 'Work email', (w) => s(w.workEmail)],
    ['mobile', 'Personal phone', (w) => s(w.mobile)],
    [
      'workNumber',
      'Work phone',
      (w) => [w.workNumber, w.workExtension && `ext ${w.workExtension}`].filter(Boolean).join(' '),
    ],
  ]),
  ...group('Personal', [
    ['dateOfBirth', 'Date of birth', (w) => s(w.dateOfBirth)],
    ['maritalStatus', 'Marital status', (w) => s(w.maritalStatus)],
    ['phAddress', 'Current address', (w) => s(w.phAddress)],
    ['permanentAddress', 'Permanent address', (w) => s(w.permanentAddress)],
    ['addressLandmark', 'Landmark', (w) => s(w.addressLandmark)],
    ['postalCode', 'Postal code', (w) => s(w.postalCode)],
    ['emergencyName', 'Emergency contact', (w) => s(w.emergencyName)],
    ['emergencyRelationship', 'Emergency relationship', (w) => s(w.emergencyRelationship)],
    ['emergencyMobile', 'Emergency phone', (w) => s(w.emergencyMobile)],
  ]),
  ...group('Education & about', [
    ['educationLevel', 'Education level', (w) => s(w.educationLevel)],
    ['course', 'Course', (w) => s(w.course)],
    ['school', 'School', (w) => s(w.school)],
    ['yearGraduated', 'Year graduated', (w) => s(w.yearGraduated)],
    ['favoriteColor', 'Favorite color', (w) => s(w.favoriteColor)],
    ['favoriteFood', 'Favorite food', (w) => s(w.favoriteFood)],
    ['motto', 'Motto', (w) => s(w.motto)],
    ['photo', 'Photo on file', (w) => (w.photoUrl ? 'Yes' : 'No')],
  ]),
  ...group('Contract & documents', [
    ['contractVersion', 'Contract version', extra('contractVersion')],
    ['contractEffective', 'Contract effective from', extra('contractEffective')],
    ['contractSigned', 'Contract signed on', extra('contractSigned')],
    ['contractCountersigned', 'Contract countersigned on', extra('contractCountersigned')],
    ['position', 'Position (contract)', extra('position')],
    ['schedule', 'Schedule (contract)', extra('schedule')],
    ['noticeDays', 'Notice days', extra('noticeDays')],
    ['documents', 'Documents on file', extra('documents')],
  ]),
  ...group('Onboarding & portal', [
    ['onboardingStage', 'Onboarding stage', extra('onboardingStage')],
    ['onboardingCompleted', 'Onboarding completed on', extra('onboardingCompleted')],
    ['portalEmail', 'Portal login email', extra('portalEmail')],
    ['portalStatus', 'Portal login status', extra('portalStatus')],
    ['lastLogin', 'Last portal login', extra('lastLogin')],
    ['profileCreated', 'Profile created on', extra('profileCreated')],
  ]),
];

// ---------------------------------------------------------------------------
// Year / month window
// ---------------------------------------------------------------------------

/** Which date the year/month filter tests. Anniversary and birthday recur, so they test the month and day only. */
export type Match = 'hire' | 'anniversary' | 'birthday' | 'ended' | 'pay';
export const MATCH_LABELS: Record<Match, string> = {
  hire: 'Hired in',
  anniversary: 'Work anniversary on (month / day)',
  birthday: 'Birthday on (month / day)',
  ended: 'Engagement ended in',
  pay: 'Has pay in',
};

/** `day` is a two-digit day of the month, or '' for any day. */
export type Window = { years: ReadonlySet<string>; months: ReadonlySet<string>; day: string };

export const inWindow = (
  iso: string | null | undefined,
  { years, months, day }: Window,
  yearless = false,
): boolean =>
  !!iso &&
  (yearless || years.size === 0 || years.has(iso.slice(0, 4))) &&
  (months.size === 0 || months.has(iso.slice(5, 7))) &&
  (day === '' || day === iso.slice(8, 10));

/** Does this contractor fall in the window? An empty window matches everyone. */
export const matchesWindow = (
  w: RosterWorker,
  match: Match,
  win: Window,
  ctx: ReportCtx,
): boolean => {
  if (win.years.size === 0 && win.months.size === 0 && win.day === '') return true;
  if (match === 'pay') return ctx.pay.has(w.workerId);
  if (match === 'ended') return inWindow(ctx.extras[w.workerId]?.endedOn, win);
  if (match === 'birthday') return inWindow(w.dateOfBirth, win, true);
  return inWindow(w.hireDate, win, match === 'anniversary');
};

const PAID = (st: string | null): boolean => st === 'sent' || st === 'reconciled';

/** Per-worker totals over the statements whose period starts inside the window. */
export const payTotals = (
  summary: ReadonlyArray<{
    workerId: string;
    statements: ReadonlyArray<{
      start: string;
      hours: number;
      gross: number;
      ha: number;
      t13: number;
      net: number;
      status: string | null;
    }>;
  }>,
  win: Window,
): Map<string, PayTotals> => {
  const out = new Map<string, PayTotals>();
  for (const g of summary) {
    for (const st of g.statements) {
      if (!inWindow(st.start, win)) continue;
      const t = out.get(g.workerId) ?? {
        periods: 0,
        hours: 0,
        gross: 0,
        ha: 0,
        t13: 0,
        net: 0,
        paid: 0,
      };
      t.periods++;
      t.hours += st.hours;
      t.gross += st.gross;
      t.ha += st.ha;
      t.t13 += st.t13;
      t.net += st.net;
      if (PAID(st.status)) t.paid += st.net;
      out.set(g.workerId, t);
    }
  }
  return out;
};

// ---------------------------------------------------------------------------
// Suggested reports
// ---------------------------------------------------------------------------

export type SuggestedReport = {
  key: string;
  group: string;
  name: string;
  hint: string;
  fields: readonly string[];
  /** Defaults when omitted: active only, matched on hire date, sorted by name. */
  statuses?: readonly string[];
  match?: Match;
  sort?: 'name' | 'hire';
};

const keysOf = (...groups: string[]): string[] =>
  REPORT_FIELDS.filter((f) => groups.includes(f.group)).map((f) => f.key);

export const SUGGESTED_REPORTS: readonly SuggestedReport[] = [
  {
    key: 'overview',
    group: 'People',
    name: 'Contractor overview',
    hint: 'Hire date, rate, benefits, pay methods and contacts.',
    fields: [
      'hireDate',
      'payRate',
      'rateBasis',
      'benefits',
      'payMethods',
      'email',
      'workEmail',
      'mobile',
      'workNumber',
    ],
  },
  {
    key: 'contacts',
    group: 'People',
    name: 'Contact directory',
    hint: 'Emails and phone numbers, work and personal.',
    fields: ['role', ...keysOf('Contact')],
  },
  {
    key: 'emergency',
    group: 'People',
    name: 'Emergency contacts',
    hint: 'Who to call, with the contractor’s own phone and address.',
    fields: ['mobile', 'emergencyName', 'emergencyRelationship', 'emergencyMobile', 'phAddress'],
  },
  {
    key: 'birthdays',
    group: 'People',
    name: 'Birthdays',
    hint: 'Pick a month to see whose birthday falls in it.',
    fields: ['dateOfBirth', 'role', 'workEmail'],
    match: 'birthday',
  },
  {
    key: 'full',
    group: 'People',
    name: 'Full profile',
    hint: 'Every detail on file except pay totals.',
    fields: REPORT_FIELDS.filter((f) => f.group !== PAY_GROUP).map((f) => f.key),
    statuses: ['active', 'inactive', 'ended'],
  },
  {
    key: 'roster',
    group: 'Engagement',
    name: 'Roster',
    hint: 'Contract, role, clients, hours and shift.',
    fields: ['hireDate', 'status', 'contract', 'role', 'clients', 'weeklyHours', 'shift'],
    statuses: ['active', 'inactive'],
  },
  {
    key: 'hires',
    group: 'Engagement',
    name: 'New hires',
    hint: 'Pick a year or month to see who was hired in it.',
    fields: ['hireDate', 'contract', 'role', 'clients', 'payRate', 'onboardingStage'],
    statuses: ['active', 'inactive', 'ended'],
    sort: 'hire',
  },
  {
    key: 'anniversaries',
    group: 'Engagement',
    name: 'Work anniversaries',
    hint: 'Pick a month to see whose hire anniversary falls in it.',
    fields: ['hireDate', 'role', 'benefits', 'haDate', 'haPaidOn'],
    match: 'anniversary',
    sort: 'hire',
  },
  {
    key: 'ended',
    group: 'Engagement',
    name: 'Ended engagements',
    hint: 'Who left and when.',
    fields: ['hireDate', 'endedOn', 'contract', 'role', 'clients', 'email', 'mobile'],
    statuses: ['ended'],
    match: 'ended',
  },
  {
    key: 'comp',
    group: 'Pay',
    name: 'Rates & benefits',
    hint: 'Current rate, when it took effect, and standing benefits.',
    fields: ['hireDate', 'contract', ...keysOf('Rates', 'Benefits')],
  },
  {
    key: 'methods',
    group: 'Pay',
    name: 'Pay methods',
    hint: 'Every way each contractor can be paid, the active one marked.',
    fields: keysOf('Pay methods'),
  },
  {
    key: 'totals',
    group: 'Pay',
    name: 'Pay totals',
    hint: 'What each contractor was paid in the chosen year or month.',
    fields: ['contract', 'payRate', ...keysOf(PAY_GROUP)],
    statuses: ['active', 'inactive', 'ended'],
    match: 'pay',
  },
  {
    key: 'contracts',
    group: 'Compliance',
    name: 'Contracts & documents',
    hint: 'The contract of record and the documents on file.',
    fields: ['hireDate', 'contract', ...keysOf('Contract & documents')],
  },
  {
    key: 'onboarding',
    group: 'Compliance',
    name: 'Onboarding & portal access',
    hint: 'Onboarding stage and when each contractor last signed in.',
    fields: ['hireDate', ...keysOf('Onboarding & portal')],
    statuses: ['active', 'inactive'],
  },
];

/** A report an admin named and saved: the builder's state bar the contractor pick. */
export const SavedReportSchema = z.object({
  name: z.string().trim().min(1, 'Give the report a name.').max(60),
  fields: z.array(z.string().max(40)).min(1, 'Tick at least one detail.').max(100),
  statuses: z.array(z.enum(['active', 'inactive', 'ended'])),
  match: z.enum(['hire', 'anniversary', 'birthday', 'ended', 'pay']),
  sort: z.enum(['name', 'hire']),
  years: z.array(z.string().regex(/^\d{4}$/)).max(50),
  months: z.array(z.string().regex(/^(0[1-9]|1[0-2])$/)).max(12),
  day: z.string().regex(/^(|0[1-9]|[12]\d|3[01])$/),
});
export type SavedReport = z.infer<typeof SavedReportSchema>;

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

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

const esc = (v: string): string =>
  v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/**
 * The report as a self-contained, print-ready HTML page (landscape) — shown on
 * screen in a frame and turned into a PDF by the browser's own print dialog.
 * Every value is escaped: profile fields are typed by contractors in the portal.
 *
 * ponytail: the browser makes the PDF, so no PDF library ships. Add one only if
 * a PDF must be produced without a person at the print dialog (e.g. emailed).
 */
export const contractorReportHtml = (
  title: string,
  subtitle: string,
  t: { header: string[]; rows: string[][] },
): string => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${esc(title)}</title><style>
@page { size: landscape; margin: 12mm; }
body { font: 11px/1.35 system-ui, -apple-system, 'Segoe UI', sans-serif; color: #111827; margin: 16px; }
h1 { font-size: 16px; margin: 0 0 2px; }
p { margin: 0 0 10px; color: #5c6677; }
table { border-collapse: collapse; width: 100%; }
th, td { border: 1px solid #ccd3dd; padding: 3px 6px; text-align: left; vertical-align: top; }
th { background: #f3f4f6; }
thead { display: table-header-group; }
tr { break-inside: avoid; }
</style></head><body><h1>${esc(title)}</h1><p>${esc(subtitle)}</p><table><thead><tr>${t.header
  .map((h) => `<th scope="col">${esc(h)}</th>`)
  .join('')}</tr></thead><tbody>${t.rows
  .map((r) => `<tr>${r.map((c) => `<td>${esc(c)}</td>`).join('')}</tr>`)
  .join('')}</tbody></table></body></html>`;
