import { describe, expect, it } from 'vitest';

describe('Wise API drafts — who cannot be drafted, and why a draft failed', () => {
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
