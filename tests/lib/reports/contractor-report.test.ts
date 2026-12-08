import { describe, expect, it } from 'vitest';
import type { RosterWorker } from '@/db/queries/workers';
import {
  benefitsSummary,
  contractorReportCsv,
  contractorReportHtml,
  contractorReportRows,
  matchesWindow,
  payMethods,
  payTotals,
  REPORT_FIELDS,
  type ReportCtx,
  SavedReportSchema,
  SUGGESTED_REPORTS,
} from '@/lib/reports/contractor-report';

const W = {
  workerId: 'w1',
  firstName: 'Juan',
  middleName: null,
  lastName: 'Dela Cruz',
  hireDate: '2024-03-01',
  dateOfBirth: '1990-07-15',
  contract: 'FT',
  payBasis: null,
  payoutMethod: 'wise',
  wiseRecipientId: 123,
  wiseRecipientUuid: null,
  wiseTag: null,
  gcash: '09171234567',
  paymaya: null,
  paypal: null,
  healthAllowanceEligible: true,
  thirteenthMonthEligible: true,
  holidayPayEligible: false,
  ptoDaysPerYear: 10,
  mobile: '+639171234567',
} as RosterWorker;

const SUMMARY = [
  {
    workerId: 'w1',
    statements: [
      { start: '2026-03-01', hours: 80, gross: 100, ha: 5, t13: 0, net: 105, status: 'sent' },
      { start: '2026-03-16', hours: 80, gross: 100, ha: 0, t13: 0, net: 100, status: 'draft' },
      { start: '2025-03-01', hours: 80, gross: 90, ha: 0, t13: 0, net: 90, status: 'sent' },
    ],
  },
];

const set = (...v: string[]) => new Set(v);
const ctxFor = (years: Set<string>, months: Set<string>): ReportCtx => ({
  today: '2026-12-08',
  rates: [
    { workerId: 'w1', amountPhp: 20000, effectiveStart: '2024-03-01', effectiveEnd: '2025-12-31' },
    { workerId: 'w1', amountPhp: '25000.50', effectiveStart: '2026-01-01', effectiveEnd: null },
  ],
  extras: { w1: { clients: 'Acme', endedOn: '2026-11-30' } },
  pay: payTotals(SUMMARY, { years, months, day: '' }),
});
const CTX = ctxFor(set('2026'), set('03'));

describe('report builder', () => {
  it('lists every pay method on file and marks the active one', () => {
    expect(payMethods(W)).toBe('Wise (active); GCash');
    expect(payMethods({ ...W, payoutMethod: 'bpi' })).toBe('Wise; BPI (active); GCash');
    expect(payMethods({ ...W, payoutMethod: null, wiseRecipientId: null, gcash: null })).toBe('');
  });

  it('gives a part-time contract no standing benefits', () => {
    expect(benefitsSummary(W)).toBe('13th month; Health allowance; PTO 10 days/yr');
    expect(benefitsSummary({ ...W, contract: 'PT' })).toBe('None');
  });

  it('emits only the picked details, in catalog order, at today’s rate', () => {
    const picked = set(
      'mobile',
      'payRate',
      'rateSince',
      'hireDate',
      'clients',
      'payNet',
      'payPaid',
    );
    const t = contractorReportRows([W], picked, CTX);
    expect(t.header).toEqual([
      'Contractor',
      'Date of hire',
      'Clients',
      'Pay rate (PHP)',
      'Rate effective since',
      'Net PHP',
      'Paid PHP',
      'Personal phone',
    ]);
    // Pay totals cover March 2026 only: two statements, one of them paid.
    expect(t.rows).toEqual([
      [
        'Juan Dela Cruz',
        '2024-03-01',
        'Acme',
        '25000.50',
        '2026-01-01',
        '205.00',
        '105.00',
        '+639171234567',
      ],
    ]);
    // A leading "+" is neutralised so a spreadsheet keeps the phone as text.
    expect(contractorReportCsv(t).split('\n')[1]?.endsWith(",'+639171234567")).toBe(true);
  });

  it('filters contractors by year and month on the chosen date', () => {
    const win = (y: string[], m: string[], day = '') => ({
      years: set(...y),
      months: set(...m),
      day,
    });
    expect(matchesWindow(W, 'hire', win([], []), CTX)).toBe(true);
    expect(matchesWindow(W, 'hire', win(['2024'], ['03']), CTX)).toBe(true);
    expect(matchesWindow(W, 'hire', win(['2026'], ['03']), CTX)).toBe(false);
    // Recurring dates ignore the year.
    expect(matchesWindow(W, 'anniversary', win(['2026'], ['03']), CTX)).toBe(true);
    expect(matchesWindow(W, 'birthday', win(['2026'], ['07']), CTX)).toBe(true);
    expect(matchesWindow(W, 'birthday', win([], ['08']), CTX)).toBe(false);
    // Day of the month narrows further: born on the 15th, hired on the 1st.
    expect(matchesWindow(W, 'birthday', win([], ['07'], '15'), CTX)).toBe(true);
    expect(matchesWindow(W, 'birthday', win([], ['07'], '16'), CTX)).toBe(false);
    expect(matchesWindow(W, 'hire', win([], [], '01'), CTX)).toBe(true);
    expect(matchesWindow(W, 'ended', win(['2026'], ['11']), CTX)).toBe(true);
    expect(matchesWindow(W, 'pay', win(['2026'], ['03']), CTX)).toBe(true);
    expect(matchesWindow(W, 'pay', win(['2023'], []), ctxFor(set('2023'), set()))).toBe(false);
  });

  it('suggested reports only name details that exist, and keys are unique', () => {
    const keys = REPORT_FIELDS.map((f) => f.key);
    expect(new Set(keys).size).toBe(keys.length);
    for (const r of SUGGESTED_REPORTS) {
      expect(r.fields.filter((k) => !keys.includes(k))).toEqual([]);
    }
  });

  it('accepts a well-formed saved report and rejects a malformed one', () => {
    const ok = {
      name: ' March birthdays ',
      fields: ['dateOfBirth'],
      statuses: ['active'],
      match: 'birthday',
      sort: 'name',
      years: [],
      months: ['03'],
      day: '',
    };
    expect(SavedReportSchema.parse(ok).name).toBe('March birthdays');
    expect(SavedReportSchema.safeParse({ ...ok, months: ['13'] }).success).toBe(false);
    expect(SavedReportSchema.safeParse({ ...ok, day: '32' }).success).toBe(false);
    expect(SavedReportSchema.safeParse({ ...ok, fields: [] }).success).toBe(false);
  });

  it('escapes profile text in the PDF view', () => {
    const html = contractorReportHtml('R&D', 'x', {
      header: ['Contractor'],
      rows: [['<img src=x onerror=alert(1)>']],
    });
    expect(html).toContain('<h1>R&amp;D</h1>');
    expect(html).toContain('<td>&lt;img src=x onerror=alert(1)&gt;</td>');
  });
});
