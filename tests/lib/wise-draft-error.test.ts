import { describe, expect, it } from 'vitest';

describe('Wise API drafts — who cannot be drafted, and why a draft failed', () => {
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
