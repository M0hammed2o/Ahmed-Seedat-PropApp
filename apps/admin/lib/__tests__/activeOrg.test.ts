import { beforeEach, describe, expect, it, vi } from 'vitest';

// visibleOrgIds() scopes list reads explicitly (TD-96). It must return exactly the organisations RLS lets the
// caller see: every ACTIVE membership (a member of several organisations keeps seeing all of them on
// consolidated screens) plus open platform-support sessions, and never an invited or revoked membership.
// When there is nothing, it returns NO_ORG so `.in('org_id', ...)` matches nothing (never an empty list,
// which PostgREST would reject, and never "no filter").

vi.mock('server-only', () => ({}));
const resolvePortalSession = vi.fn();
vi.mock('@/lib/orgSession', () => ({ resolvePortalSession: () => resolvePortalSession() }));
// The caller's own tenant rows (RLS self-access): { data, error } for .from('tenants').select('org_id').eq('user_id', ...).
const tenantLookup = vi.fn();
vi.mock('@/lib/supabase/server', () => ({
  getServerSupabaseClient: async () => ({
    from: (table: string) => ({
      select: () => ({ eq: async (col: string, value: string) => tenantLookup(table, col, value) }),
    }),
  }),
}));

const { visibleOrgIds, NO_ORG } = await import('../activeOrg');

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const C = '33333333-3333-4333-8333-333333333333';
const D = '44444444-4444-4444-8444-444444444444';
const membership = (orgId: string, status: 'invited' | 'active' | 'revoked') => ({
  orgId,
  role: 'manager',
  status,
  orgStatus: 'active',
});

describe('visibleOrgIds', () => {
  beforeEach(() => {
    resolvePortalSession.mockReset();
    tenantLookup.mockReset();
    tenantLookup.mockResolvedValue({ data: [], error: null });
  });

  it('returns every active membership of a multi-organisation member, and only those', async () => {
    resolvePortalSession.mockResolvedValue({
      organizations: [
        membership(A, 'active'),
        membership(B, 'active'),
        membership(C, 'revoked'),
        membership(D, 'invited'),
      ],
      supportSessions: [],
      ownerIdentities: [],
      userId: 'u1',
    });
    expect((await visibleOrgIds()).sort()).toEqual([A, B].sort());
  });

  it('adds organisations reached through an open support session, without duplicates', async () => {
    resolvePortalSession.mockResolvedValue({
      organizations: [membership(A, 'active'), membership(D, 'active')],
      supportSessions: [
        { id: 's1', orgId: D, startedAt: '2026-11-24T08:00:00Z' },
        { id: 's2', orgId: C, startedAt: '2026-11-24T08:00:00Z' },
      ],
      ownerIdentities: [],
      userId: 'u1',
    });
    expect((await visibleOrgIds()).sort()).toEqual([A, C, D].sort());
  });

  it('matches nothing for a caller with no session or no active membership', async () => {
    resolvePortalSession.mockResolvedValue(null);
    expect(await visibleOrgIds()).toEqual([NO_ORG]);
    resolvePortalSession.mockResolvedValue({
      organizations: [membership(A, 'revoked')],
      supportSessions: [],
      ownerIdentities: [],
      userId: 'u1',
    });
    expect(await visibleOrgIds()).toEqual([NO_ORG]);
  });

  it('adds organisations where the caller owns property or rents, so the filter never narrows RLS', async () => {
    resolvePortalSession.mockResolvedValue({
      organizations: [membership(A, 'active')],
      supportSessions: [],
      ownerIdentities: [{ ownerId: 'o1', orgId: B }],
      userId: 'u1',
    });
    tenantLookup.mockResolvedValue({ data: [{ org_id: C }, { org_id: A }], error: null });
    expect((await visibleOrgIds()).sort()).toEqual([A, B, C].sort());
    expect(tenantLookup).toHaveBeenCalledWith('tenants', 'user_id', 'u1');
  });

  it('raises rather than silently narrowing when the tenancy lookup fails', async () => {
    resolvePortalSession.mockResolvedValue({
      organizations: [membership(A, 'active')],
      supportSessions: [],
      ownerIdentities: [],
      userId: 'u1',
    });
    tenantLookup.mockResolvedValue({ data: null, error: { message: 'boom' } });
    await expect(visibleOrgIds()).rejects.toThrow('visible organisations (tenancies): boom');
  });
});
