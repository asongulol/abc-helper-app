import { describe, expect, it } from 'vitest';
import { centavos } from '@/lib/money';
import {
  haRunEligible,
  isBenefitBasis,
  noBenefits,
  thirteenthRunPrefill,
} from '@/lib/pay/benefit-runs';
import { buildStatements, type RosterRow, toPaymentDraft } from '@/lib/payroll/mappers';

const RATE = centavos(2_000_000); // ₱20,000 per period → ₱40,000 monthly

describe('thirteenthRunPrefill', () => {
  const base = {
    rate: RATE,
    hireDate: '2020-03-01',
    year: 2026,
    paidThisYear: centavos(0),
    paidEarly: false,
  };

  it('half = one per-period rate for a full year; full = 2 × half', () => {
    expect(thirteenthRunPrefill({ ...base, portion: 'half' }).prefill).toBe(2_000_000);
    const full = thirteenthRunPrefill({ ...base, portion: 'full' });
    expect(full.prefill).toBe(4_000_000);
    expect(full.full).toBe(4_000_000);
  });

  it('counts months through Dec 31 of the run year, prorated from a mid-year hire', () => {
    // Hired Jul 1 → 5 whole months + 30/30 = 6 of 12 → half the per-period rate.
    const r = thirteenthRunPrefill({ ...base, hireDate: '2026-07-01', portion: 'half' });
    expect(r.prefill).toBe(1_000_000);
  });

  it('never pre-fills more than the year still owes', () => {
    const paid = centavos(3_000_000);
    const r = thirteenthRunPrefill({ ...base, portion: 'full', paidThisYear: paid });
    expect(r.prefill).toBe(1_000_000);
    expect(
      thirteenthRunPrefill({ ...base, portion: 'half', paidThisYear: centavos(4_000_000) }).prefill,
    ).toBe(0);
  });

  it('paid early outside the app → ₱0, and no rate → ₱0', () => {
    expect(thirteenthRunPrefill({ ...base, portion: 'full', paidEarly: true }).prefill).toBe(0);
    expect(thirteenthRunPrefill({ ...base, portion: 'full', rate: null }).prefill).toBe(0);
  });
});

describe('haRunEligible', () => {
  it('needs the 180-day mark from hire to have passed on the run date', () => {
    expect(haRunEligible('2026-01-01', '2026-06-29')).toBe(false); // day 179
    expect(haRunEligible('2026-01-01', '2026-06-30')).toBe(true); // day 180
    expect(haRunEligible(null, '2026-06-30')).toBe(false);
  });
});

describe('benefit ledger lines → payment columns', () => {
  const roster: RosterRow[] = [
    {
      workerId: 'w1',
      contract: 'FT',
      payBasis: null,
      hubstaffName: null,
      linkStatus: 'active',
      worker: {
        firstName: 'Ana',
        middleName: null,
        lastName: 'Cruz',
        hireDate: '2020-03-01',
        status: 'active',
        payoutMethod: 'wise',
        healthAllowanceEligible: true,
        thirteenthMonthEligible: true,
      },
    },
  ];
  const empty = {
    secondsByWorker: new Map<string, number>(),
    secondsByWorkerByDate: new Map<string, Map<string, number>>(),
    daysByWorker: new Map<string, Set<string>>(),
    unattributed: [],
    unlinkedWorkerIds: [],
  };
  const build = (benefits: Partial<ReturnType<typeof noBenefits>>) =>
    buildStatements({
      periodStart: '2026-11-30',
      periodEnd: '2026-11-30',
      attribution: empty,
      roster,
      rates: [
        { workerId: 'w1', amountPhp: 20000, effectiveStart: '2020-03-01', effectiveEnd: null },
      ],
      // What an off-cycle batch runs with: the engine's own HA / 13th are off.
      includeHealthAllowance: false,
      includeThirteenth: false,
      benefitsByWorker: new Map([['w1', { ...noBenefits(), ...benefits }]]),
    });

  it('a contractor whose only activity is a benefit line still gets a row', () => {
    const [row] = build({ thirteenth: centavos(1_999_444) }); // an admin-edited amount;
    if (!row) throw new Error('no row');
    const draft = toPaymentDraft(row, {});
    expect(draft).toMatchObject({
      gross_php: 0,
      thirteenth_month_php: 19994.44,
      health_allowance_php: 0,
      bonus_php: 0,
      off_cycle_php: 0,
      net_php: 19994.44,
    });
  });

  it('routes each basis to its own column', () => {
    const [ha] = build({ ha: centavos(2_000_000) });
    const [bonus] = build({ bonus: centavos(500_000) });
    if (!ha || !bonus) throw new Error('no row');
    expect(toPaymentDraft(ha, {})).toMatchObject({ health_allowance_php: 20000, net_php: 20000 });
    expect(toPaymentDraft(bonus, {})).toMatchObject({ bonus_php: 5000, net_php: 5000 });
  });

  it('isBenefitBasis separates benefit lines from work lines', () => {
    expect(['bonus', 'thirteenth', 'ha'].every(isBenefitBasis)).toBe(true);
    expect(['per_session', 'per_hour', 'salaried_hours', 'backpay'].some(isBenefitBasis)).toBe(
      false,
    );
  });
});
