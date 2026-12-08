import { afterEach, describe, expect, it, vi } from 'vitest';

// Phase 0 (TD-82): GET /api/health is 200 only when the database answers, 503 otherwise, never
// cached, and exposes nothing beyond the status. The database call is the dependency and is
// stubbed per case.

const rpc = vi.fn();
vi.mock('@/lib/supabase/server', () => ({ getServiceRoleClient: () => ({ rpc }) }));

const { GET } = await import('../route');

afterEach(() => rpc.mockReset());

describe('GET /api/health', () => {
  it('is 200 with status ok when the database answers', async () => {
    rpc.mockResolvedValue({ data: { ok: true }, error: null });
    const res = await GET();
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    const body = await res.json();
    expect(body).toMatchObject({ status: 'ok', checks: { database: 'ok' } });
    expect(Object.keys(body).sort()).toEqual(['checks', 'responseMs', 'status', 'time']);
    expect(rpc).toHaveBeenCalledWith('health_check');
  });

  it('is 503 when the database returns an error', async () => {
    rpc.mockResolvedValue({ data: null, error: { message: 'connection refused' } });
    const res = await GET();
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body).toMatchObject({ status: 'degraded', checks: { database: 'unavailable' } });
    expect(JSON.stringify(body)).not.toContain('connection refused');
  });

  it('is 503 when the database call throws', async () => {
    rpc.mockRejectedValue(new Error('boom'));
    expect((await GET()).status).toBe(503);
  });
});
