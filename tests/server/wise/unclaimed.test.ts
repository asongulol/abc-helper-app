import { describe, expect, it, vi } from 'vitest';
import { fakeSupabase, type Tables } from '../../fixtures/supabase-fake';
import { fakeWise, wiseDetail } from '../../fixtures/wise-fake';

vi.mock('@/server/env', () => ({ env: { WISE_API_TOKEN: 'test-token' } }));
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

const { syncUnrecorded, listUnrecorded, importUnclaimedTransfer, linkUnrecorded } = await import(
  '@/server/wise/unclaimed'
);
const { setUnrecordedIgnored } = await import('@/db/queries/wise');
const { recommendFor } = await import('@/lib/wise/recommend');
const { centavos } = await import('@/lib/money');
const { referenceDesignation } = await import('@/lib/wise/reference');

const COMPANY = 'c-1';
const NOW = Date.parse('2026-12-08T15:00:00Z');

const worker = (id: string, recipientId: number | null) => ({
  id,
  first_name: id,
  middle_name: null,
  last_name: 'Test',
  hire_date: '2020-04-15',
  status: 'active',
  payout_method: 'wise',
  health_allowance_eligible: true,
  health_allowance_date: null,
  thirteenth_month_eligible: true,
  wise_recipient_id: recipientId,
  wise_recipient_uuid: null,
  wise_recipients: null,
});
const link = (workerId: string) => ({
  worker_id: workerId,
  company_id: COMPANY,
  contract: 'FT',
  pay_basis: null,
  hubstaff_name: null,
  status: 'active',
});

const seed = (over: Partial<Tables> = {}): Tables => ({
  companies: [{ id: COMPANY, holidays_config: {} }],
  workers: [worker('w-gio', 111), worker('w-ana', 222)],
  worker_companies: [link('w-gio'), link('w-ana')],
  pay_periods: [
    {
      id: 'pp-nov',
      company_id: COMPANY,
      period_start: '2026-11-01',
      period_end: '2026-11-15',
      pay_date: '2026-11-30',
      state: 'paid',
      kind: 'regular',
    },
  ],
  payments: [
    // Linked: transfer 501 is claimed.
    pay('p-gio-nov', 'w-gio', 18207, { wise_transfer_id: '501' }),
    // Paid but never linked: transfer 502 is almost certainly this row.
    pay('p-ana-nov', 'w-ana', 9000),
  ],
  ...over,
});
const pay = (id: string, workerId: string, net: number, over: Record<string, unknown> = {}) => ({
  id,
  company_id: COMPANY,
  worker_id: workerId,
  pay_period_id: 'pp-nov',
  net_php: net,
  status: 'sent',
  wise_transfer_id: null,
  note: null,
  ...over,
});

const sent = (
  id: number,
  account: number,
  value: number,
  over: Record<string, unknown> = {},
  day = '2026-12-04',
) =>
  wiseDetail({
    id,
    targetAccount: account,
    targetValue: value,
    created: `${day}T14:00:00Z`,
    dates: { created: `${day}T14:00:00.000Z`, dateFunded: null, dateSent: `${day}T14:05:00.000Z` },
    ...over,
  });

const transfers = () => [
  sent(501, 111, 18207, {}, '2026-11-27'), // claimed
  sent(502, 222, 9000, { reference: 'Payroll 2026-11-15' }, '2026-11-27'),
  sent(503, 111, 36414, { reference: '13th month pay advance' }), // the advance
  sent(504, 999, 50000, { reference: 'August Avida' }), // nobody's saved recipient
  sent(505, 111, 5000, { status: 'cancelled' }), // never paid anyone
];

describe('referenceDesignation', () => {
  it('reads what the money was for, or nothing', () => {
    expect(referenceDesignation('13th month pay advance')).toBe('thirteenth_month');
    expect(referenceDesignation('Health Allowance 2024')).toBe('health_allowance');
    expect(referenceDesignation('Lunch')).toBe('lunch');
    expect(referenceDesignation('Payroll 2026-07-15')).toBeNull();
    expect(referenceDesignation(null)).toBeNull();
  });
});

describe('recommendFor', () => {
  const who = {
    unlinked: [],
    rate: centavos(1_820_700), // ₱18,207 a period
    hireDate: '2020-04-15',
    salaried: true,
    thirteenthEligible: true,
    healthAllowanceEligible: true,
  };
  const t = (amountPhp: number, reference: string | null = null, paidOn = '2026-12-04') => ({
    amountPhp,
    paidOn,
    reference,
  });

  it('links before it records: same amount as an unlinked row is the same money', () => {
    const row = {
      paymentId: 'p-1',
      netPhp: 9000,
      periodStart: '2026-11-01',
      periodEnd: '2026-11-15',
    };
    // Even though the reference says payroll — recording it would count it twice.
    expect(
      recommendFor(t(9000, 'Payroll 2026-11-15', '2026-11-27'), { ...who, unlinked: [row] }),
    ).toMatchObject({ action: 'link', paymentId: 'p-1' });
    // A row from long before the transfer is not what it paid.
    expect(
      recommendFor(t(9000, null, '2026-11-27'), {
        ...who,
        unlinked: [{ ...row, periodStart: '2026-06-01', periodEnd: '2026-06-15' }],
      }).action,
    ).not.toBe('link');
  });

  it('reads the purpose from the reference, then the period, then the amount', () => {
    expect(recommendFor(t(36414, '13th month pay advance'), who)).toMatchObject({
      action: 'record',
      kind: 'thirteenth_month',
      periodStart: '2026-12-01',
      periodEnd: '2026-12-15',
    });
    expect(recommendFor(t(5000, 'Xmas bonus'), who)).toMatchObject({
      kind: 'other',
      label: 'Bonus',
    });
    // The named date is a period end: that period.
    expect(recommendFor(t(17000, 'Payroll 2026-11-15'), who)).toMatchObject({
      kind: 'payroll',
      periodStart: '2026-11-01',
      periodEnd: '2026-11-15',
    });
    // No reference: the amount says it. Paid Dec 4 in arrears = Nov 16–30.
    expect(recommendFor(t(20000), who)).toMatchObject({ kind: 'health_allowance' });
    expect(recommendFor(t(36414), who)).toMatchObject({ kind: 'thirteenth_month' });
    expect(recommendFor(t(18207), who)).toMatchObject({
      kind: 'payroll',
      periodStart: '2026-11-16',
      periodEnd: '2026-11-30',
    });
    // Not eligible → the same amount is not called a 13th.
    expect(recommendFor(t(36414), { ...who, thirteenthEligible: false }).action).toBe('review');
    expect(recommendFor(t(1234.5, 'thanks'), who).action).toBe('review');
  });
});

describe('syncUnrecorded + listUnrecorded', () => {
  it('stores what Wise shows and the app lacks, once, each with a recommendation', async () => {
    const { client, tables } = fakeSupabase(seed({ wise_unrecorded_transfers: [] }));
    const api = fakeWise({ transfers: transfers() });
    expect(await syncUnrecorded(client, COMPANY, { nowMs: NOW }, api)).toEqual({
      found: 2,
      open: 2,
    });
    // The next scheduled run finds the same two — nothing is "new" twice.
    expect(await syncUnrecorded(client, COMPANY, { nowMs: NOW }, api)).toEqual({
      found: 0,
      open: 2,
    });
    expect(tables.wise_unrecorded_transfers).toHaveLength(2);

    expect(await listUnrecorded(client, COMPANY)).toMatchObject([
      {
        transferId: '503',
        workerId: 'w-gio',
        name: 'w-gio Test',
        amountPhp: 36414,
        paidOn: '2026-12-04',
        status: 'new',
        recommendation: { action: 'record', kind: 'thirteenth_month' },
      },
      {
        transferId: '502',
        workerId: 'w-ana',
        // Same amount as her unlinked Nov row — link it there, don't record it again.
        recommendation: { action: 'link', paymentId: 'p-ana-nov' },
      },
    ]);
  });

  it('drops a finding once the transfer is on a payment, and keeps an ignored one ignored', async () => {
    const { client, tables } = fakeSupabase(seed({ wise_unrecorded_transfers: [] }));
    const api = fakeWise({ transfers: transfers() });
    await syncUnrecorded(client, COMPANY, { nowMs: NOW }, api);
    expect(
      await setUnrecordedIgnored(client, COMPANY, '503', { by: 'a@b.c', reason: 'loan' }),
    ).toBe(true);

    // Linked by hand elsewhere in the app since the last check.
    const ana = tables.payments?.find((p) => p.id === 'p-ana-nov');
    if (ana) ana.wise_transfer_id = '502';
    expect(await syncUnrecorded(client, COMPANY, { nowMs: NOW }, api)).toEqual({
      found: 0,
      open: 0,
    });
    expect(tables.wise_unrecorded_transfers).toMatchObject([
      { transfer_id: '503', status: 'ignored', ignore_reason: 'loan' },
    ]);
  });
});

describe('linkUnrecorded', () => {
  it('links the transfer to the row it paid and clears the finding', async () => {
    const { client, tables } = fakeSupabase(seed({ wise_unrecorded_transfers: [] }));
    const api = fakeWise({ transfers: transfers() });
    await syncUnrecorded(client, COMPANY, { nowMs: NOW }, api);

    // Someone else's row is refused before anything is written.
    await expect(
      linkUnrecorded(
        { companyId: COMPANY, transferId: '502', paymentId: 'p-gio-nov' },
        client,
        api,
      ),
    ).rejects.toThrow(/not this contractor/);

    await linkUnrecorded(
      { companyId: COMPANY, transferId: '502', paymentId: 'p-ana-nov' },
      client,
      api,
    );
    expect(tables.payments?.find((p) => p.id === 'p-ana-nov')).toMatchObject({
      wise_transfer_id: '502',
    });
    expect(tables.wise_unrecorded_transfers?.map((r) => r.transfer_id)).toEqual(['503']);
  });
});

describe('importUnclaimedTransfer', () => {
  const input = (over: Record<string, unknown> = {}) =>
    ({
      companyId: COMPANY,
      periodStart: '2026-12-01',
      periodEnd: '2026-12-15',
      workerId: 'w-gio',
      transferId: '503',
      designations: [{ kind: 'thirteenth_month', amountPhp: 36414 }],
      ...over,
    }) as Parameters<typeof importUnclaimedTransfer>[0];

  it('records the 13th advance as paid, on its own day batch, linked to the transfer', async () => {
    const { client, tables } = fakeSupabase(seed({ wise_unrecorded_transfers: [] }));
    const deps = { db: client, serviceDb: client };
    const api = fakeWise({ transfers: transfers() });
    await syncUnrecorded(client, COMPANY, { nowMs: NOW }, api);
    // The browser's amount is never read — Wise's is.
    const res = await importUnclaimedTransfer(input(), deps, api);
    expect(res).toMatchObject({ amountPhp: 36414, paidOn: '2026-12-04' });
    // Recorded = no longer waiting.
    expect(tables.wise_unrecorded_transfers?.map((r) => r.transfer_id)).toEqual(['502']);

    const row = tables.payments?.find((p) => p.id === res.paymentId);
    expect(row).toMatchObject({
      worker_id: 'w-gio',
      net_php: 36414,
      thirteenth_month_php: 36414,
      status: 'sent',
      wise_transfer_id: '503',
    });
    // Dec 1–15 has not been run yet, so the record must not take that slot.
    expect(tables.pay_periods?.find((p) => p.id === res.periodId)).toMatchObject({
      period_start: '2026-12-04',
      period_end: '2026-12-04',
      kind: 'off_cycle',
    });
  });

  it('refuses a transfer already on a payment, one sent to someone else, and one that never paid', async () => {
    const { client } = fakeSupabase(seed());
    const deps = { db: client, serviceDb: client };
    const api = fakeWise({ transfers: transfers() });
    await expect(importUnclaimedTransfer(input({ transferId: '501' }), deps, api)).rejects.toThrow(
      /already on/,
    );
    await expect(importUnclaimedTransfer(input({ workerId: 'w-ana' }), deps, api)).rejects.toThrow(
      /saved Wise recipients/,
    );
    await expect(importUnclaimedTransfer(input({ transferId: '505' }), deps, api)).rejects.toThrow(
      /has not paid anyone/,
    );
    await expect(
      importUnclaimedTransfer(
        input({ designations: [{ kind: 'thirteenth_month', amountPhp: 40000 }] }),
        deps,
        api,
      ),
    ).rejects.toThrow(/exceed the payment amount/);
  });
});
