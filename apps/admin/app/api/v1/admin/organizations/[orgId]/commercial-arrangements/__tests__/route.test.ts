import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { isRoleAtLeast } from '@/lib/roleRank';

// TD-112 (migration 244): the real route handler against the real database function on the local stack.
// The admin session is mocked (MFA and cookies are covered elsewhere); the database re-checks the actor
// against platform_admin_users itself, which this test relies on. Fictional data only.

type Role = 'super_admin' | 'support_admin' | 'operations_admin' | 'read_only_admin';
let mockSession: { authUserId: string; role: Role } | null = null;

vi.mock('@/lib/auth', () => ({
  requireRole: async (minRole: Role) => {
    if (!mockSession || !isRoleAtLeast(mockSession.role, minRole)) throw new Error('FORBIDDEN');
    return { ...mockSession, adminUserId: 'mock', displayName: 'Mock Admin' };
  },
}));

process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://127.0.0.1:54321';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6ImFub24iLCJleHAiOjE5ODM4MTI5OTZ9.CRXP1A7WOeoJeXxjNni43kdQwgnWNReilDMblYTn_I0';
process.env.SUPABASE_SERVICE_ROLE_KEY =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU';

const { GET, POST } = await import('../route');

const SUPABASE_URL = 'http://127.0.0.1:54321';
const SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY!;

let supabaseReachable = false;
try {
  supabaseReachable = (await fetch(`${SUPABASE_URL}/auth/v1/health`)).ok;
} catch {
  supabaseReachable = false;
}
const describeIfSupabase = supabaseReachable ? describe : describe.skip;

async function rest(path: string, init: { method?: string; body?: unknown } = {}) {
  const res = await fetch(`${SUPABASE_URL}${path}`, {
    method: init.method ?? 'GET',
    headers: {
      apikey: SERVICE_ROLE_KEY,
      Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
      'Content-Type': 'application/json',
      Prefer: 'return=representation',
    },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

function today(offsetDays = 0): string {
  const d = new Date(Date.now() + offsetDays * 86_400_000);
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Johannesburg' }).format(d);
}

function post(orgId: string, body: unknown) {
  return POST(
    new NextRequest(
      `http://localhost/api/v1/admin/organizations/${orgId}/commercial-arrangements`,
      {
        method: 'POST',
        body: JSON.stringify(body),
        headers: { 'Content-Type': 'application/json' },
      },
    ),
    { params: Promise.resolve({ orgId }) },
  );
}

describeIfSupabase('admin commercial arrangements route (real handler, local Supabase)', () => {
  const stamp = Date.now();
  let superId: string;
  let supportId: string;
  let orgId: string;
  let planId: string;

  beforeAll(async () => {
    const superUser = await rest('/auth/v1/admin/users', {
      method: 'POST',
      body: { email: `arr-super-${stamp}@propertyvault.example`, email_confirm: true },
    });
    const supportUser = await rest('/auth/v1/admin/users', {
      method: 'POST',
      body: { email: `arr-support-${stamp}@propertyvault.example`, email_confirm: true },
    });
    superId = superUser.id;
    supportId = supportUser.id;
    await rest('/rest/v1/platform_admin_users', {
      method: 'POST',
      body: [
        { auth_user_id: superId, role: 'super_admin', display_name: 'Arr Super', is_active: true },
        {
          auth_user_id: supportId,
          role: 'support_admin',
          display_name: 'Arr Support',
          is_active: true,
        },
      ],
    });
    const [plan] = await rest('/rest/v1/plans?code=eq.professional_monthly&select=id');
    planId = plan.id;
  });

  beforeEach(async () => {
    mockSession = null;
    const [org] = await rest('/rest/v1/organizations', {
      method: 'POST',
      body: {
        legal_name: `Arrangement Route Org ${Date.now()}`,
        org_type: 'agency',
        commercial_setup_required: true,
      },
    });
    orgId = org.id;
  });

  afterAll(async () => {
    await rest(`/rest/v1/organizations?legal_name=like.Arrangement%20Route%20Org*`, {
      method: 'DELETE',
    });
    await rest(`/rest/v1/platform_admin_users?auth_user_id=in.(${superId},${supportId})`, {
      method: 'DELETE',
    });
    for (const id of [superId, supportId]) {
      await rest(`/auth/v1/admin/users/${id}`, { method: 'DELETE' });
    }
  });

  const valid = () => ({
    kind: 'offline_billing',
    planId,
    endsOn: today(30),
    approvalReference: 'FICTIONAL-APPROVAL-ROUTE-1',
    notes: 'Invoice and EFT',
  });

  it('refuses a caller who is not signed in as a platform administrator', async () => {
    const res = await post(orgId, valid());
    expect(res.status).toBe(403);
  });

  it('refuses a support_admin (approval is super_admin only)', async () => {
    mockSession = { authUserId: supportId, role: 'support_admin' };
    const res = await post(orgId, valid());
    expect(res.status).toBe(403);
    const rows = await rest(`/rest/v1/organization_commercial_arrangements?org_id=eq.${orgId}`);
    expect(rows).toEqual([]);
  });

  it('the database refuses a session whose user is not an active super_admin, even if the app says so', async () => {
    mockSession = { authUserId: supportId, role: 'super_admin' };
    const res = await post(orgId, valid());
    expect(res.status).toBe(403);
  });

  it('validates the body and maps database refusals to client errors', async () => {
    mockSession = { authUserId: superId, role: 'super_admin' };
    expect((await post(orgId, { ...valid(), approvalReference: 'x' })).status).toBe(400);
    const impossible = await post(orgId, { ...valid(), endsOn: '2027-02-30' });
    expect(impossible.status).toBe(400);
    expect((await impossible.json()).error.code).toBe('validation_failed');
    const past = await post(orgId, { ...valid(), endsOn: today(-1) });
    expect(past.status).toBe(400);
    expect((await past.json()).error.code).toBe('invalid_end_date');
    const missing = await post('00000000-0000-4000-8000-000000000000', valid());
    expect(missing.status).toBe(404);
  });

  it('a super_admin records the arrangement: commercial setup completes, the plan applies, nothing is charged', async () => {
    mockSession = { authUserId: superId, role: 'super_admin' };
    const res = await post(orgId, valid());
    expect(res.status).toBe(201);
    const { arrangement } = await res.json();
    expect(arrangement).toMatchObject({
      kind: 'offline_billing',
      planId,
      endsOn: today(30),
      approvalReference: 'FICTIONAL-APPROVAL-ROUTE-1',
      current: true,
    });

    const [org] = await rest(
      `/rest/v1/organizations?id=eq.${orgId}&select=status,commercial_setup_completed_at`,
    );
    expect(org.status).toBe('active');
    expect(org.commercial_setup_completed_at).not.toBeNull();
    const subs = await rest(
      `/rest/v1/organization_subscriptions?org_id=eq.${orgId}&select=plan_id,status,next_payment_date`,
    );
    expect(subs).toEqual([{ plan_id: planId, status: 'active', next_payment_date: null }]);
    expect(await rest(`/rest/v1/subscription_payments?org_id=eq.${orgId}&select=id`)).toEqual([]);
    const audit = await rest(
      `/rest/v1/audit_events?org_id=eq.${orgId}&action=eq.organization.commercial_arrangement_approved&select=actor_user_id`,
    );
    expect(audit).toEqual([{ actor_user_id: superId }]);

    // A support_admin can read the history; an unsigned caller cannot.
    mockSession = { authUserId: supportId, role: 'support_admin' };
    const list = await GET(new NextRequest('http://localhost/x'), {
      params: Promise.resolve({ orgId }),
    });
    expect(list.status).toBe(200);
    expect((await list.json()).arrangements).toHaveLength(1);
    mockSession = null;
    expect(
      (await GET(new NextRequest('http://localhost/x'), { params: Promise.resolve({ orgId }) }))
        .status,
    ).toBe(403);
  });

  it('refuses an organisation billed by card (409)', async () => {
    await rest('/rest/v1/organization_subscriptions', {
      method: 'POST',
      body: {
        org_id: orgId,
        plan_id: planId,
        billing_cycle: 'monthly',
        current_period_start: today(),
        current_period_end: today(30),
        status: 'active',
        provider_subscription_token: 'fictional-card-token',
      },
    });
    mockSession = { authUserId: superId, role: 'super_admin' };
    const res = await post(orgId, valid());
    expect(res.status).toBe(409);
    expect((await res.json()).error.code).toBe('card_billing_active');
  });
});
