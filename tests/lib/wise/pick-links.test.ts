import { describe, expect, it } from 'vitest';
import { pickAll, togglePick } from '@/lib/wise/pick-links';

const row = (paymentId: string, candidates: string[], transferId: string | null = null) => ({
  paymentId,
  transferId,
  candidates: candidates.map((transfer_id) => ({ transfer_id })),
});

describe('pickAll', () => {
  it('takes single-suggestion unlinked rows, never the same transfer twice', () => {
    expect(
      pickAll([
        row('a', ['1']),
        row('b', ['1']), // same transfer as a — first row keeps it
        row('c', ['2', '3']), // several suggestions — operator decides
        row('d', ['4'], '9'), // already linked
        row('e', []),
        row('f', ['5']),
      ]),
    ).toEqual({ a: '1', f: '5' });
  });
});

describe('togglePick', () => {
  it('ticks, unticks, and moves a transfer off the row that held it', () => {
    expect(togglePick({}, 'a', '1')).toEqual({ a: '1' });
    expect(togglePick({ a: '1' }, 'a', '1')).toEqual({});
    expect(togglePick({ a: '1' }, 'a', '2')).toEqual({ a: '2' });
    expect(togglePick({ a: '1' }, 'b', '1')).toEqual({ b: '1' });
  });
});
