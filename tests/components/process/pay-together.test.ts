import { describe, expect, it, vi } from 'vitest';
import type { ProcessPayment } from '@/db/queries/payroll';

// The component imports server actions, which validate Supabase env at module load.
vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'http://localhost:54321');
vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', 'test-anon-key-0000000000000000');
vi.stubEnv('SUPABASE_SERVICE_KEY', 'test-service-key-0000000000000000');

const { planCombinedBatch, summarizeCombined } = await import('@/components/process/PayTogether');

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

  it('leaves out, by name and reason, whoever the Wise pre-check says cannot be drafted', () => {
    const plan = planCombinedBatch(
      [row('ok'), row('lea', { netPhp: 900 }), row('held', { holdReason: 'x', workerId: 'w-lea' })],
      { 'w-lea': 'is paid to a Wise account' },
    );
    expect(plan.items).toEqual([{ paymentId: 'ok' }]);
    expect(plan.totalPhp).toBe(1000);
    expect(plan.blocked).toEqual([
      { paymentId: 'lea', name: 'lea', reason: 'is paid to a Wise account' },
    ]);
    expect(plan.leftOut).toBe(1); // the held row is counted once, not as blocked too
  });

  it('the import file takes everyone still waiting — also who the API cannot draft', () => {
    const plan = planCombinedBatch(
      [
        row('ok'),
        row('lea'),
        row('uuidonly', { wiseRecipientId: null, wiseRecipientUuid: 'u-1' }),
        row('drafted', { wiseTransferId: '123' }),
        row('paid', { paidAt: '2026-12-09T00:00:00Z' }),
        row('held', { holdReason: 're-sign pending' }),
        row('bpi', { payoutMethod: 'bpi' }),
      ],
      { 'w-lea': 'is paid to a Wise account' },
    );
    // Drafted / paid would pay twice; held is withheld; BPI is not a Wise row.
    expect(plan.fileRows.map((p) => p.paymentId)).toEqual(['ok', 'lea', 'uuidonly']);
    // The one with a draft is reported, so the owner knows why it is in neither route.
    expect(plan.drafted.map((p) => p.paymentId)).toEqual(['drafted']);
  });

  it('summarizeCombined: the runs read as one pay list, one line per contractor', () => {
    const rows = summarizeCombined(
      [
        row('b1', { workerId: 'w1', name: 'Ana', netPhp: 1000, wiseTransferId: '9' }),
        row('t1', { workerId: 'w1', name: 'Ana', netPhp: 2500.5, wiseTransferId: '8' }),
        row('b2', { workerId: 'w2', name: 'Zed', netPhp: 700 }),
        row('t3', { workerId: 'w3', name: 'Bea', netPhp: 50, paidAt: '2026-12-09T00:00:00Z' }),
        row('b3', { workerId: 'w3', name: 'Bea', netPhp: 60 }),
      ],
      { b1: 'bonus', b2: 'bonus', b3: 'bonus', t1: '13th', t3: '13th' },
    );
    expect(rows.map((r) => [r.name, r.byRun, r.total, r.status])).toEqual([
      ['Ana', { bonus: 1000, '13th': 2500.5 }, 3500.5, 'drafted'],
      ['Bea', { '13th': 50, bonus: 60 }, 110, 'paid + waiting'], // never rounded up to "paid"
      ['Zed', { bonus: 700 }, 700, 'waiting'],
    ]);
  });

  it('draftBlocker: blocked only when NO saved recipient can take an API draft', async () => {
    const { draftBlocker, WISE_ACCOUNT_REASON } = await import('@/lib/wise/draft-error');
    const bank = { id: 1, status: 'ok', wiseAccount: false, detail: 'PHP 123' };
    const tag = { id: 2, status: 'ok', wiseAccount: true, detail: 'Wisetag contact' };
    const gone = { id: 3, status: 'missing', wiseAccount: false, detail: '#3 is not on Wise.' };
    const uuidOnly = { id: null, status: 'unverified', wiseAccount: false, detail: 'UUID only' };

    expect(draftBlocker([bank])).toBeNull();
    expect(draftBlocker([tag, bank])).toBeNull(); // the draft fails over to the bank
    expect(draftBlocker([tag])).toBe(WISE_ACCOUNT_REASON);
    expect(draftBlocker([gone, tag])).toBe('#3 is not on Wise.');
    expect(draftBlocker([uuidOnly])).toBe('has no Wise recipient ID saved');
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
