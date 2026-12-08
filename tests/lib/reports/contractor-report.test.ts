import { describe, expect, it } from 'vitest';
import type { RosterWorker } from '@/db/queries/workers';
import {
  benefitsSummary,
  contractorReportCsv,
  contractorReportRows,
  payMethods,
} from '@/lib/reports/contractor-report';

const W = {
  workerId: 'w1',
  firstName: 'Juan',
  middleName: null,
  lastName: 'Dela Cruz',
  hireDate: '2024-03-01',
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

const CTX = {
  today: '2026-12-08',
  rates: [
    { workerId: 'w1', amountPhp: 20000, effectiveStart: '2024-03-01', effectiveEnd: '2025-12-31' },
    { workerId: 'w1', amountPhp: '25000.50', effectiveStart: '2026-01-01', effectiveEnd: null },
  ],
};

describe('contractor report', () => {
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
    const t = contractorReportRows([W], new Set(['mobile', 'payRate', 'hireDate']), CTX);
    expect(t.header).toEqual(['Contractor', 'Date of hire', 'Pay rate (PHP)', 'Personal phone']);
    expect(t.rows).toEqual([['Juan Dela Cruz', '2024-03-01', '25000.50', '+639171234567']]);
    // A leading "+" is neutralised so a spreadsheet keeps the phone as text.
    expect(contractorReportCsv(t).split('\n')[1]).toBe(
      "Juan Dela Cruz,2024-03-01,25000.50,'+639171234567",
    );
  });
});
