import { describe, expect, it, vi } from 'vitest';

// The modal imports server actions, which validate Supabase env at module load.
vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'http://localhost:54321');
vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', 'test-anon-key-0000000000000000');
vi.stubEnv('SUPABASE_SERVICE_KEY', 'test-service-key-0000000000000000');

const { benefitPickProblem } = await import('@/components/payroll/BenefitRunModal');

const pick = (amount: string, reason = '') => ({ on: true, amount, reason });

describe('benefitPickProblem — what blocks a ticked row (mirrors addBenefitRunLines)', () => {
  it('passes the untouched pre-fill with no reason', () => {
    expect(benefitPickProblem(20000, pick('20000'))).toBeNull();
    expect(benefitPickProblem(1234.5, pick('1234.50'))).toBeNull();
  });

  it('asks for a reason once the amount differs from the pre-fill', () => {
    expect(benefitPickProblem(20000, pick('15000'))).toMatch(/reason/);
    expect(benefitPickProblem(20000, pick('15000', '  '))).toMatch(/reason/);
    expect(benefitPickProblem(20000, pick('15000', 'pro-rated'))).toBeNull();
  });

  it('a bonus (pre-fill ₱0) always needs a note', () => {
    expect(benefitPickProblem(0, pick('5000'))).toMatch(/note/);
    expect(benefitPickProblem(0, pick('5000', 'Q4 bonus'))).toBeNull();
  });

  it('refuses ₱0, blank and negative amounts — a ₱0 line would reach lock and Wise', () => {
    for (const a of ['', '0', '-5', 'abc'])
      expect(benefitPickProblem(0, pick(a, 'x'))).toMatch(/above/);
  });
});
