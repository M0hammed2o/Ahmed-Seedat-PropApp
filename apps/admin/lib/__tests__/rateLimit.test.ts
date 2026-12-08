import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { rateLimitOrRespond } from '../rateLimit';
import { getServiceRoleClient } from '@/lib/supabase/server';

// SEC-03: with no injected client the limiter must use the service-role client, because
// check_rate_limit() is no longer executable by anon/authenticated (migration 220).
vi.mock('@/lib/supabase/server', () => ({
  getServiceRoleClient: vi.fn(() => ({ rpc: async () => ({ data: false, error: null }) })),
}));

// Phase 0 (TD-82): the limiter's three outcomes. The database function (check_rate_limit) is the
// dependency here, so it is replaced by a stub returning what the real RPC returns in each case;
// the decision logic under test is real. The real RPC end to end is covered by
// supabase/tests/rate_limiting.test.sql and app/api/v1/apply/[token]/__tests__/rateLimit.test.ts.

function stubClient(result: { data: unknown; error: { message: string } | null }): SupabaseClient {
  return { rpc: async () => result } as unknown as SupabaseClient;
}

describe('rateLimitOrRespond', () => {
  it('lets a request under the limit through', async () => {
    expect(
      await rateLimitOrRespond('k', 5, 60, { client: stubClient({ data: true, error: null }) }),
    ).toBeNull();
  });

  it('answers 429 over the limit', async () => {
    const res = await rateLimitOrRespond('k', 5, 60, {
      client: stubClient({ data: false, error: null }),
    });
    expect(res?.status).toBe(429);
    expect((await res!.json()).error.code).toBe('rate_limited');
  });

  it('fails open by default when the limiter itself errors (existing behaviour for signed webhooks)', async () => {
    const res = await rateLimitOrRespond('k', 5, 60, {
      client: stubClient({ data: null, error: { message: 'database unavailable' } }),
    });
    expect(res).toBeNull();
  });

  it('fails CLOSED with 503 for public routes when the limiter errors', async () => {
    const res = await rateLimitOrRespond('k', 5, 60, {
      failClosed: true,
      client: stubClient({ data: null, error: { message: 'database unavailable' } }),
    });
    expect(res?.status).toBe(503);
    expect(res?.headers.get('Retry-After')).toBe('30');
    expect((await res!.json()).error.code).toBe('rate_limit_unavailable');
  });

  it('uses the service-role client when no client is injected (SEC-03)', async () => {
    const res = await rateLimitOrRespond('k', 5, 60);
    expect(getServiceRoleClient).toHaveBeenCalled();
    expect(res?.status).toBe(429);
  });
});
