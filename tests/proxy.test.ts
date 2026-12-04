import { NextRequest } from 'next/server';
import { describe, expect, it, vi } from 'vitest';

// A contractor (no admin_users row, has a contractor_logins row) whose auth
// user carries whatever user_metadata the test sets.
const state = { metadata: {} as Record<string, unknown> };
vi.mock('@supabase/ssr', () => ({
  createServerClient: () => ({
    auth: {
      getUser: async () => ({ data: { user: { id: 'u1', user_metadata: state.metadata } } }),
    },
    from: (table: string) => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => ({
            data: table === 'contractor_logins' ? { worker_id: 'w1' } : null,
          }),
        }),
      }),
    }),
  }),
}));

const { proxy } = await import('@/proxy');
const visit = async (path: string) =>
  (await proxy(new NextRequest(`http://app.test${path}`))).headers.get('location');

describe('proxy — temp-password gate', () => {
  it('sends a contractor on a temp password to set their own', async () => {
    state.metadata = { must_set_password: true };
    expect(await visit('/portal')).toBe('http://app.test/portal/reset-password');
    expect(await visit('/portal/statements')).toBe('http://app.test/portal/reset-password');
    expect(await visit('/portal/reset-password')).toBeNull(); // no redirect loop
  });

  it('lets everyone else through', async () => {
    state.metadata = { must_set_password: false };
    expect(await visit('/portal')).toBeNull();
    state.metadata = {};
    expect(await visit('/portal')).toBeNull();
  });
});
