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

const { serviceUnclaimedTransfers, importUnclaimedTransfer } = await import(
  '@/server/wise/unclaimed'
);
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

describe('serviceUnclaimedTransfers', () => {
  it('lists paid transfers to saved recipients that no payment row holds', async () => {
    const { client } = fakeSupabase(seed());
    const rows = await serviceUnclaimedTransfers(
      client,
      COMPANY,
      { nowMs: NOW },
      fakeWise({ transfers: transfers() }),
    );
    expect(rows).toMatchObject([
      {
        transferId: '503',
        workerId: 'w-gio',
        amountPhp: 36414,
        paidOn: '2026-12-04',
        reference: '13th month pay advance',
        suggestedKind: 'thirteenth_month',
        likelyRow: null,
      },
      {
        transferId: '502',
        workerId: 'w-ana',
        suggestedKind: null,
        // Same amount as her unlinked Nov row — link it there, don't import.
        likelyRow: { periodStart: '2026-11-01', periodEnd: '2026-11-15' },
      },
    ]);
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
    const { client, tables } = fakeSupabase(seed());
    const deps = { db: client, serviceDb: client };
    // The browser's amount is never read — Wise's is.
    const res = await importUnclaimedTransfer(input(), deps, fakeWise({ transfers: transfers() }));
    expect(res).toMatchObject({ amountPhp: 36414, paidOn: '2026-12-04' });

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
