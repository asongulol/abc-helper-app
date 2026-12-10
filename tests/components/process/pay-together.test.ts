import { describe, expect, it, vi } from 'vitest';
import type { ProcessPayment } from '@/db/queries/payroll';

// The component imports server actions, which validate Supabase env at module load.
vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'http://localhost:54321');
vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', 'test-anon-key-0000000000000000');
vi.stubEnv('SUPABASE_SERVICE_KEY', 'test-service-key-0000000000000000');

const { planCombinedBatch } = await import('@/components/process/PayTogether');

const row = (id: string, over: Partial<ProcessPayment> = {}) =>
  ({
    paymentId: id,
    workerId: `w-${id}`,
    name: id,
    netPhp: 1000,
    payoutMethod: 'wise',
    paidAt: null,
    wiseTransferId: null,
    wiseRecipientId: 7,
    wiseRecipients: [],
    wiseRecipientUuid: null,
    holdReason: null,
    ...over,
  }) as ProcessPayment;

describe('planCombinedBatch — one Wise batch across locked runs', () => {
  it('drafts every waiting Wise row from both runs and sums the nets', () => {
    const plan = planCombinedBatch([row('a'), row('b', { netPhp: 2500.5 })]);
    expect(plan.items).toEqual([{ paymentId: 'a' }, { paymentId: 'b' }]);
    expect(plan.totalPhp).toBe(3500.5);
    expect(plan).toMatchObject({ leftOut: 0, notWise: 0, onSeveralRuns: 0 });
  });

  it('never re-drafts a drafted or paid row, and reports what it leaves behind', () => {
    const plan = planCombinedBatch([
      row('ok'),
      row('drafted', { wiseTransferId: '123' }),
      row('paid', { paidAt: '2026-12-09T00:00:00Z' }),
      row('held', { holdReason: 're-sign pending' }),
      row('norecipient', { wiseRecipientId: null }),
      row('zero', { netPhp: 0 }),
      row('bpi', { payoutMethod: 'bpi' }),
    ]);
    expect(plan.items).toEqual([{ paymentId: 'ok' }]);
    expect(plan.leftOut).toBe(3); // held, no recipient, zero
    expect(plan.notWise).toBe(1);
  });

  it('counts a contractor who is on two runs (two transfers in the one batch)', () => {
    const plan = planCombinedBatch([row('a', { workerId: 'w1' }), row('b', { workerId: 'w1' })]);
    expect(plan.items).toHaveLength(2);
    expect(plan.onSeveralRuns).toBe(1);
  });

  it('names who failed and why, in plain words for a Wise-account recipient', async () => {
    const { failedDraftLines } = await import('@/lib/wise/draft-error');
    const names: Record<string, string> = { a: 'Lea' };
    expect(
      failedDraftLines(
        [
          { paymentId: 'ok' },
          { paymentId: 'a', error: 'wisetag_unsupported' },
          { paymentId: 'b', error: 'quote: boom' },
        ],
        (id) => names[id],
      ),
    ).toBe(
      'Lea: is paid to a Wise account, which the API cannot draft — send it by hand in Wise; b: quote: boom',
    );
  });
});
