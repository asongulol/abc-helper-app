import { describe, expect, it, vi } from 'vitest';
import { fakeSupabase, type Tables } from '../fixtures/supabase-fake';

vi.mock('@/db/clients/server', () => ({
  createServerSupabase: async () => {
    throw new Error('test must pass PayrollDeps');
  },
}));
vi.mock('@/db/clients/service', () => ({
  createServiceClient: () => {
    throw new Error('test must pass PayrollDeps');
  },
}));
vi.mock('@/server/audit', () => ({ logEvent: async () => {} }));

const { addBenefitRunLines, quoteBenefitRun } = await import('@/server/benefit-runs');
const { removeOffCycleEntry, paySessionsIntoOffCycleBatch } = await import('@/server/off-cycle');
const { fetchRosterForPeriod, fetchThirteenthAccrualPeriods, findOrCreateOffCycleBatch } =
  await import('@/db/queries/payroll');
const { lockRun } = await import('@/server/payroll');
type PayrollDeps = import('@/server/payroll').PayrollDeps;

const COMPANY = 'c-1';
const TODAY = '2026-11-30';

const worker = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  first_name: id,
  middle_name: null,
  last_name: 'Test',
  hire_date: '2025-01-01',
  status: 'active',
  payout_method: 'wise',
  health_allowance_eligible: true,
  health_allowance_date: null,
  health_allowance_paid_on: null,
  thirteenth_month_paid_on: null,
  thirteenth_month_eligible: true,
  pto_days_per_year: 12,
  ...over,
});
const link = (workerId: string, contract = 'FT', over: Record<string, unknown> = {}) => ({
  worker_id: workerId,
  company_id: COMPANY,
  contract,
  pay_basis: null,
  hubstaff_name: null,
  status: 'active',
  ...over,
});
const rate = (workerId: string, amountPhp: number) => ({
  worker_id: workerId,
  company_id: COMPANY,
  amount_php: amountPhp,
  effective_start: '2024-01-01',
  effective_end: null,
});
/** A paid regular period earlier in the year, for "already paid" rows. */
const MAY = {
  id: 'pp-may',
  company_id: COMPANY,
  period_start: '2026-05-01',
  period_end: '2026-05-15',
  pay_date: '2026-05-31',
  state: 'paid',
  kind: 'regular',
  run_type: 'standard',
  include_13: false,
};
const paidRow = (workerId: string, cols: Record<string, number>) => ({
  id: `pay-${workerId}`,
  company_id: COMPANY,
  pay_period_id: MAY.id,
  worker_id: workerId,
  ...cols,
});

const seed = (over: Partial<Tables> = {}): Tables => ({
  companies: [{ id: COMPANY, holidays_config: {} }],
  workers: [worker('w-ana'), worker('w-ben')],
  worker_companies: [link('w-ana'), link('w-ben')],
  rates: [rate('w-ana', 10000), rate('w-ben', 10000)],
  time_entries: [],
  service_sessions: [],
  pay_periods: [MAY],
  payments: [],
  off_cycle_pay_items: [],
  ...over,
});
const mk = (s: Tables): { deps: PayrollDeps; tables: Tables } => {
  const { client, tables } = fakeSupabase(s);
  return { deps: { db: client, serviceDb: client }, tables };
};
const run = (runType: 'bonus' | 'thirteenth' | 'ha', over: Record<string, unknown> = {}) => ({
  companyId: COMPANY,
  runType,
  today: TODAY,
  ...over,
});
const prefills = (q: { candidates: { workerId: string; prefillPhp: number }[] }) =>
  Object.fromEntries(q.candidates.map((c) => [c.workerId, c.prefillPhp]));

describe('quoteBenefitRun', () => {
  it('13th: half or full, capped by what the year still owes; fully paid stays at ₱0', async () => {
    const { deps } = mk(
      seed({
        workers: [
          worker('w-ana'), // paid one half in May
          worker('w-ben'), // fully paid in May
          worker('w-cai', { thirteenth_month_paid_on: '2026-03-19' }), // paid outside the app
          worker('w-hourly'),
          worker('w-flagoff', { thirteenth_month_eligible: false }),
          worker('w-gone', { status: 'archived' }),
          worker('w-norate'),
        ],
        worker_companies: [
          link('w-ana'),
          link('w-ben'),
          link('w-cai'),
          link('w-hourly', 'PH', { pay_basis: 'per_hour' }),
          link('w-flagoff'),
          link('w-gone'),
          link('w-norate'),
        ],
        rates: ['w-ana', 'w-ben', 'w-cai', 'w-hourly', 'w-flagoff', 'w-gone'].map((w) =>
          rate(w, 10000),
        ),
        payments: [
          paidRow('w-ana', { thirteenth_month_php: 10000 }),
          paidRow('w-ben', { thirteenth_month_php: 20000 }),
        ],
      }),
    );
    const half = await quoteBenefitRun(run('thirteenth'), deps);
    expect(prefills(half)).toEqual({ 'w-ana': 10000, 'w-ben': 0, 'w-cai': 0 });
    // The row says WHY it is ₱0, so the list visibly caught the early payment.
    expect(half.candidates.map((c) => c.paidEarlyOn)).toEqual([null, null, '2026-03-19']);
    expect(half.warnings).toEqual([
      `w-norate Test has no rate on ${TODAY} — set one to include them.`,
    ]);
    expect(half.runDate).toBe(TODAY);
    expect(half.batchId).toBeNull();

    const full = await quoteBenefitRun(run('thirteenth', { portion: 'full' }), deps);
    // Full year is ₱20,000; Ana already has ₱10,000 of it.
    expect(prefills(full)).toEqual({ 'w-ana': 10000, 'w-ben': 0, 'w-cai': 0 });
  });

  it('HA: flag + 180 days, and anyone already paid this year is dropped', async () => {
    const { deps } = mk(
      seed({
        workers: [
          worker('w-ana'),
          worker('w-new', { hire_date: '2026-09-01' }), // under 180 days
          worker('w-early', { health_allowance_paid_on: '2026-05-14' }),
          worker('w-paid'),
          worker('w-flagoff', { health_allowance_eligible: false }),
        ],
        worker_companies: ['w-ana', 'w-new', 'w-early', 'w-paid', 'w-flagoff'].map((w) => link(w)),
        rates: ['w-ana', 'w-new', 'w-early', 'w-paid', 'w-flagoff'].map((w) => rate(w, 10000)),
        payments: [paidRow('w-paid', { health_allowance_php: 20000 })],
      }),
    );
    expect(prefills(await quoteBenefitRun(run('ha'), deps))).toEqual({ 'w-ana': 20000 });
  });
});

describe('addBenefitRunLines', () => {
  it('opens a 13th batch beside the sessions batch and pays the line from its own column', async () => {
    const { deps, tables } = mk(seed());
    const res = await addBenefitRunLines(
      run('thirteenth', { lines: [{ workerId: 'w-ana', amountPhp: 10000 }] }),
      deps,
    );
    expect(res).toMatchObject({ count: 1, totalPhp: 10000 });

    const batch = tables.pay_periods.find((p) => p.id === res.batchId);
    expect(batch).toMatchObject({ kind: 'off_cycle', run_type: 'thirteenth', period_start: TODAY });
    expect(tables.off_cycle_pay_items).toMatchObject([
      { worker_id: 'w-ana', basis: 'thirteenth', work_date: TODAY, amount_php: 10000 },
    ]);
    const pay = tables.payments.find((p) => p.pay_period_id === res.batchId);
    expect(pay).toMatchObject({ worker_id: 'w-ana', thirteenth_month_php: 10000, net_php: 10000 });

    // Already on the run: the quote says so and a second add is refused.
    const again = await quoteBenefitRun(run('thirteenth'), deps);
    expect(again.batchId).toBe(res.batchId);
    expect(again.candidates.find((c) => c.workerId === 'w-ana')?.onRunPhp).toBe(10000);
    await expect(
      addBenefitRunLines(
        run('thirteenth', { lines: [{ workerId: 'w-ana', amountPhp: 5000 }] }),
        deps,
      ),
    ).rejects.toThrow('already on this run');

    // An HA run the same day is a separate batch.
    const ha = await addBenefitRunLines(
      run('ha', { lines: [{ workerId: 'w-ana', amountPhp: 20000 }] }),
      deps,
    );
    expect(ha.batchId).not.toBe(res.batchId);
    expect(tables.payments.find((p) => p.pay_period_id === ha.batchId)).toMatchObject({
      health_allowance_php: 20000,
      net_php: 20000,
    });
    // …and so is the sessions batch.
    const std = await paySessionsIntoOffCycleBatch(
      { companyId: COMPANY, sessionIds: ['x'] },
      deps,
    ).catch(() => null);
    expect(std).toBeNull(); // no such session — but it must not have reused a benefit batch
    expect(tables.pay_periods.filter((p) => p.run_type !== 'standard')).toHaveLength(2);
  });

  it('needs a reason to change the pre-fill, a note on every bonus, and an amount above ₱0', async () => {
    const { deps, tables } = mk(seed());
    const add = (runType: 'bonus' | 'thirteenth', line: Record<string, unknown>) =>
      addBenefitRunLines(run(runType, { lines: [{ workerId: 'w-ana', ...line }] }) as never, deps);

    await expect(add('thirteenth', { amountPhp: 7500 })).rejects.toThrow('Give a reason');
    await expect(add('thirteenth', { amountPhp: 0 })).rejects.toThrow('above ₱0');
    await expect(add('bonus', { amountPhp: 3000 })).rejects.toThrow('Add a note');
    await expect(
      addBenefitRunLines(run('bonus', { lines: [{ workerId: 'w-nobody', amountPhp: 1 }] }), deps),
    ).rejects.toThrow('not eligible');
    expect(tables.off_cycle_pay_items).toHaveLength(0);
    expect(tables.pay_periods).toHaveLength(1); // nothing refused opened a batch

    await add('thirteenth', { amountPhp: 7500, reason: 'Left mid-December' });
    await add('bonus', { amountPhp: 3000, reason: 'Q4 performance' });
    expect(tables.off_cycle_pay_items.map((r) => r.description)).toEqual([
      '13th month 2026 · half — Left mid-December',
      'Bonus — Q4 performance',
    ]);
    expect(tables.payments.map((p) => [p.thirteenth_month_php, p.bonus_php, p.net_php])).toEqual([
      [7500, 0, 7500],
      [0, 3000, 3000],
    ]);
  });

  it('lists its lines, and locking the run leaves the same-day sessions batch open', async () => {
    const { deps, tables } = mk(seed());
    const sessions = await findOrCreateOffCycleBatch(deps.db, COMPANY, TODAY);
    const res = await addBenefitRunLines(
      run('thirteenth', { lines: [{ workerId: 'w-ana', amountPhp: 10000 }] }),
      deps,
    );
    const quote = await quoteBenefitRun(run('thirteenth'), deps);
    expect(quote.lines).toMatchObject([{ workerId: 'w-ana', amountPhp: 10000 }]);

    // Same dates, two batches: the window alone would pick the sessions batch.
    await lockRun(
      { companyId: COMPANY, periodStart: TODAY, periodEnd: TODAY, runType: 'thirteenth' },
      deps,
    );
    const state = (id: string) => tables.pay_periods.find((p) => p.id === id)?.state;
    expect(state(res.batchId)).toBe('locked');
    expect(state(sessions.id)).toBe('open');
  });

  it('removing a 13th line needs a reason, then drops the payment row', async () => {
    const { deps, tables } = mk(seed());
    await addBenefitRunLines(
      run('thirteenth', { lines: [{ workerId: 'w-ana', amountPhp: 10000 }] }),
      deps,
    );
    const itemId = tables.off_cycle_pay_items[0]?.id as string;
    await expect(removeOffCycleEntry({ companyId: COMPANY, itemId }, deps)).rejects.toThrow(
      'Give a reason',
    );
    await removeOffCycleEntry({ companyId: COMPANY, itemId, reason: 'Wrong contractor' }, deps);
    expect(tables.off_cycle_pay_items).toHaveLength(0);
    expect(tables.payments).toHaveLength(0);
  });
});

describe('regular runs see benefit runs', () => {
  it('an HA run line makes the year read as paid; a 13th run shows in the also-on list', async () => {
    const { deps, tables } = mk(seed());
    await addBenefitRunLines(run('ha', { lines: [{ workerId: 'w-ana', amountPhp: 20000 }] }), deps);
    await addBenefitRunLines(
      run('thirteenth', { lines: [{ workerId: 'w-ana', amountPhp: 10000 }] }),
      deps,
    );
    const paidOn = async (periodStart: string) =>
      Object.fromEntries(
        (await fetchRosterForPeriod(deps.db, COMPANY, periodStart)).map((r) => [
          r.workerId,
          r.worker.healthAllowancePaidOn,
        ]),
      );
    expect(await paidOn('2026-12-01')).toEqual({ 'w-ana': TODAY, 'w-ben': null });
    expect(await paidOn('2027-01-01')).toEqual({ 'w-ana': null, 'w-ben': null });

    expect(await fetchThirteenthAccrualPeriods(deps.db, COMPANY, 2026, 'pp-other')).toEqual([
      `${TODAY} → ${TODAY}`,
    ]);
    expect(tables.pay_periods).toHaveLength(3);
  });
});

describe('stacking benefit lines onto another batch (one combined payout)', () => {
  /** The open regular run the lines are stacked on. */
  const DEC = {
    ...MAY,
    id: 'pp-dec',
    period_start: '2026-12-01',
    period_end: '2026-12-15',
    pay_date: '2026-12-31',
    state: 'open',
  };
  const onDec = (runType: 'bonus' | 'thirteenth' | 'ha', over: Record<string, unknown> = {}) =>
    run(runType, { periodId: DEC.id, ...over });
  const decRow = (tables: Tables, workerId: string) =>
    tables.payments.find((p) => p.pay_period_id === DEC.id && p.worker_id === workerId);

  it('13th and HA land on the regular run, on ONE row, and open no batch of their own', async () => {
    const { deps, tables } = mk(seed({ pay_periods: [MAY, DEC] }));
    const quote = await quoteBenefitRun(onDec('thirteenth'), deps);
    expect(quote).toMatchObject({ batchId: DEC.id, stacked: true, runDate: '2026-12-15' });

    await addBenefitRunLines(
      onDec('thirteenth', { lines: [{ workerId: 'w-ana', amountPhp: 10000 }] }),
      deps,
    );
    await addBenefitRunLines(
      onDec('ha', { lines: [{ workerId: 'w-ana', amountPhp: 20000 }] }),
      deps,
    );

    expect(tables.pay_periods).toHaveLength(2);
    expect(tables.off_cycle_pay_items.map((r) => [r.pay_period_id, r.basis])).toEqual([
      [DEC.id, 'thirteenth'],
      [DEC.id, 'ha'],
    ]);
    expect(tables.payments.filter((p) => p.worker_id === 'w-ana')).toHaveLength(1);
    expect(decRow(tables, 'w-ana')).toMatchObject({
      thirteenth_month_php: 10000,
      health_allowance_php: 20000,
      net_php: 30000,
    });
    // The 13th "also accrued on" warning sees a line as well as the tick.
    expect(await fetchThirteenthAccrualPeriods(deps.db, COMPANY, 2026, 'another')).toEqual([
      '2026-12-01 → 2026-12-15',
    ]);
  });

  it('removing one stacked line takes ITS amount off the row and leaves the rest', async () => {
    const { deps, tables } = mk(seed({ pay_periods: [MAY, DEC] }));
    await addBenefitRunLines(
      onDec('thirteenth', { lines: [{ workerId: 'w-ana', amountPhp: 10000 }] }),
      deps,
    );
    await addBenefitRunLines(
      onDec('ha', { lines: [{ workerId: 'w-ana', amountPhp: 20000 }] }),
      deps,
    );
    const t13 = tables.off_cycle_pay_items.find((r) => r.basis === 'thirteenth');

    await removeOffCycleEntry(
      { companyId: COMPANY, itemId: String(t13?.id), reason: 'Paid in January instead' },
      deps,
    );
    // The stored 13th must not survive the rebuild just because the engine's is ₱0.
    expect(decRow(tables, 'w-ana')).toMatchObject({
      thirteenth_month_php: 0,
      health_allowance_php: 20000,
      net_php: 20000,
    });
  });

  it('the 13th tick pays only what the year still owes — ₱0 for someone already paid in full', async () => {
    // Rate ₱10,000 → the year's 13th is ₱20,000; one Dec 1–15 tick accrues ₱9,555.56.
    const { deps, tables } = mk(
      seed({
        workers: [worker('w-ana'), worker('w-ben'), worker('w-cai')],
        worker_companies: [link('w-ana'), link('w-ben'), link('w-cai')],
        rates: [rate('w-ana', 10000), rate('w-ben', 10000), rate('w-cai', 10000)],
        pay_periods: [MAY, { ...DEC, include_13: true }],
        payments: [
          paidRow('w-ana', { thirteenth_month_php: 20000 }), // advanced in full
          paidRow('w-cai', { thirteenth_month_php: 15000 }), // ₱5,000 still owed
        ],
      }),
    );
    // A bonus line is what puts each of them on the (timeless) test batch.
    await addBenefitRunLines(
      onDec('bonus', {
        lines: ['w-ana', 'w-ben', 'w-cai'].map((workerId) => ({
          workerId,
          amountPhp: 1000,
          reason: 'Year-end',
        })),
      }),
      deps,
    );
    const t13 = (w: string) => decRow(tables, w)?.thirteenth_month_php;
    expect([t13('w-ana'), t13('w-ben'), t13('w-cai')]).toEqual([0, 9555.56, 5000]);
  });

  it('refuses a bonus line over a hand-typed bonus, and any line on a closed batch', async () => {
    const { deps, tables } = mk(
      seed({
        pay_periods: [MAY, DEC],
        payments: [
          {
            id: 'pay-ben-dec',
            company_id: COMPANY,
            pay_period_id: DEC.id,
            worker_id: 'w-ben',
            gross_php: 10000,
            bonus_php: 3000,
            net_php: 13000,
            status: 'draft',
          },
        ],
      }),
    );
    await expect(
      addBenefitRunLines(
        onDec('bonus', { lines: [{ workerId: 'w-ben', amountPhp: 5000, reason: 'Q4' }] }),
        deps,
      ),
    ).rejects.toThrow(/already has a ₱3,000 bonus typed/);
    await expect(quoteBenefitRun(run('ha', { periodId: MAY.id }), deps)).rejects.toThrow(/paid/i);
    expect(tables.off_cycle_pay_items).toHaveLength(0);
  });
});

describe('part-time: no standing 13th / HA, given only with a reason (owner rule 2026-12-08)', () => {
  // Flags ON and hired 3 days ago: neither the flag nor the 180 days is what decides.
  const pt = () =>
    mk(
      seed({
        workers: [worker('w-ana'), worker('w-pat', { hire_date: '2026-11-27' })],
        worker_companies: [link('w-ana'), link('w-pat', 'PT')],
        rates: [rate('w-ana', 10000), rate('w-pat', 10000)],
      }),
    );

  it('the roster reads a part-timer as not entitled, whatever the flags say', async () => {
    const { deps } = pt();
    const roster = await fetchRosterForPeriod(deps.db, COMPANY, '2026-12-01');
    const pat = roster.find((r) => r.workerId === 'w-pat')?.worker;
    expect(pat).toMatchObject({ thirteenthMonthEligible: false, healthAllowanceEligible: false });
    const ana = roster.find((r) => r.workerId === 'w-ana')?.worker;
    expect(ana).toMatchObject({ thirteenthMonthEligible: true, healthAllowanceEligible: true });
  });

  it('13th and HA runs list them at ₱0, and paying one needs a reason', async () => {
    const { deps, tables } = pt();
    for (const type of ['thirteenth', 'ha'] as const) {
      const q = await quoteBenefitRun(run(type), deps);
      expect(q.candidates.find((c) => c.workerId === 'w-pat')).toMatchObject({
        prefillPhp: 0,
        partTime: true,
      });
    }
    // Run indicators: contract + the standing benefits payroll applies.
    const tags = Object.fromEntries(
      (await quoteBenefitRun(run('bonus'), deps)).candidates.map((c) => [c.workerId, c.tags]),
    );
    expect(tags).toEqual({
      'w-ana': { contract: 'FT', ha: true, thirteenth: true, ptoDays: 12 },
      'w-pat': { contract: 'PT', ha: false, thirteenth: false, ptoDays: 0 },
    });
    await expect(
      addBenefitRunLines(
        run('thirteenth', { lines: [{ workerId: 'w-pat', amountPhp: 5000 }] }),
        deps,
      ),
    ).rejects.toThrow('part-time — give a reason');
    const res = await addBenefitRunLines(
      run('thirteenth', {
        lines: [{ workerId: 'w-pat', amountPhp: 5000, reason: 'owner approved' }],
      }),
      deps,
    );
    expect(tables.payments.find((p) => p.pay_period_id === res.batchId)).toMatchObject({
      worker_id: 'w-pat',
      thirteenth_month_php: 5000,
      net_php: 5000,
    });
  });
});
