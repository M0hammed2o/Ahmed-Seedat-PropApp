import { beforeAll, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

// TD-100 (migration 239) through the real route handlers against a real local Supabase: start a
// cutover, enter lines, preview, approve, post, refuse cross-organisation access, reverse.
// Fictional data only.

vi.setConfig({ testTimeout: 60_000, hookTimeout: 90_000 });

let mockAuthorizationHeader: string | null = null;
vi.mock('next/headers', () => ({
  headers: async () => ({
    get: (name: string) =>
      name.toLowerCase() === 'authorization' ? mockAuthorizationHeader : null,
  }),
  cookies: async () => ({ get: () => undefined, set: () => undefined, getAll: () => [] }),
}));

process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://127.0.0.1:54321';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6ImFub24iLCJleHAiOjE5ODM4MTI5OTZ9.CRXP1A7WOeoJeXxjNni43kdQwgnWNReilDMblYTn_I0';
process.env.SUPABASE_SERVICE_ROLE_KEY =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU';

const cutovers = await import('../route');
const cutoverItem = await import('../[cutoverId]/route');
const cutoverAction = await import('../[cutoverId]/[action]/route');

const SUPABASE_URL = 'http://127.0.0.1:54321';
let supabaseReachable = false;
try {
  supabaseReachable = (await fetch(`${SUPABASE_URL}/auth/v1/health`)).ok;
} catch {
  supabaseReachable = false;
}
const describeIfSupabase = supabaseReachable ? describe : describe.skip;

const service: SupabaseClient = createClient(SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
  auth: { autoRefreshToken: false, persistSession: false },
});
const password = 'TestPassw0rd!23';
const stamp = Date.now();

async function makeUserWithOrg(label: string) {
  const email = `aco-${label}-${stamp}@test.propertyvault.example`;
  const { data: created, error } = await service.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
  });
  if (error) throw error;
  const client = createClient(SUPABASE_URL, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  const { data: session, error: signInError } = await client.auth.signInWithPassword({
    email,
    password,
  });
  if (signInError) throw signInError;
  const { data: orgId, error: orgError } = await client.rpc('create_organization', {
    p_legal_name: `ACO ${label} ${stamp}`,
    p_org_type: 'owner_managed',
  });
  if (orgError) throw orgError;
  await service.rpc('activate_trial_after_payment', { p_org_id: orgId });
  return { userId: created.user!.id, token: session.session!.access_token, orgId: orgId as string };
}

const as = (token: string) => {
  mockAuthorizationHeader = `Bearer ${token}`;
};
const json = (url: string, method: string, body?: unknown) =>
  new NextRequest(url, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const params = <T extends Record<string, string>>(p: T) => ({ params: Promise.resolve(p) });
/** Route handlers must always answer; a missing response fails the test instead of being masked. */
async function must(res: Promise<Response | undefined> | Response | undefined): Promise<Response> {
  const r = await res;
  if (!r) throw new Error('route handler returned no response');
  return r;
}

describeIfSupabase('accounting cutover routes', () => {
  let a: Awaited<ReturnType<typeof makeUserWithOrg>>;
  let b: Awaited<ReturnType<typeof makeUserWithOrg>>;
  let tenantId: string;
  let leaseId: string;
  let cutoverId: string;

  beforeAll(async () => {
    a = await makeUserWithOrg('a');
    b = await makeUserWithOrg('b');
    as(a.token);
    const client = createClient(SUPABASE_URL, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, {
      global: { headers: { Authorization: `Bearer ${a.token}` } },
      auth: { autoRefreshToken: false, persistSession: false },
    });
    const { data: propertyId, error } = await client.rpc('create_property', {
      p_org_id: a.orgId,
      p_nickname: 'Cutover Test Centre',
      p_address_line1: '1 Example Road',
      p_city: 'Example Town',
      p_country: 'ZA',
      p_property_type: 'retail',
    });
    if (error) throw error;
    const { data: unit } = await service
      .from('units')
      .insert({ property_id: propertyId, org_id: a.orgId, unit_label: 'C1', status: 'vacant' })
      .select('id')
      .single();
    const { data: tenant } = await service
      .from('tenants')
      .insert({ org_id: a.orgId, full_name: 'Cutover Example Tenant' })
      .select('id')
      .single();
    const { data: lease } = await service
      .from('leases')
      .insert({
        org_id: a.orgId,
        unit_id: unit!.id,
        start_date: '2026-01-01',
        rent_amount: 4000,
        status: 'active',
        source: 'manual',
      })
      .select('id')
      .single();
    await service
      .from('lease_tenants')
      .insert({ lease_id: lease!.id, tenant_id: tenant!.id, is_primary: true });
    tenantId = tenant!.id;
    leaseId = lease!.id;
  });

  it('starts, fills, previews, approves and posts a cutover', async () => {
    as(a.token);
    const future = await must(
      cutovers.POST(
        json('http://localhost/x', 'POST', { cutoverDate: '2999-01-01', label: 'x' }),
        params({ orgId: a.orgId }),
      ),
    );
    expect(future.status).toBe(422);
    const created = await must(
      cutovers.POST(
        json('http://localhost/x', 'POST', {
          cutoverDate: '2026-11-30',
          label: 'Route cutover',
          sourceDescription: 'Fictional',
        }),
        params({ orgId: a.orgId }),
      ),
    );
    expect(created.status).toBe(201);
    cutoverId = (await created.json()).cutoverId;

    const noImport = await must(
      cutoverAction.POST(
        json('http://localhost/x', 'POST'),
        params({ orgId: a.orgId, cutoverId, action: 'prefill' }),
      ),
    );
    expect(noImport.status).toBe(422);

    const lines = await must(
      cutoverItem.PUT(
        json('http://localhost/x', 'PUT', {
          lines: [
            {
              kind: 'tenant_debit',
              category: 'rent',
              tenantId,
              leaseId,
              amount: 2500.5,
              description: 'Arrears',
            },
            { kind: 'deposit_held', tenantId, leaseId, amount: 8000, description: 'Deposit held' },
            {
              kind: 'historical_receipt',
              tenantId,
              amount: 4000,
              description: 'October receipt',
              evidenceDate: '2026-10-28',
            },
          ],
        }),
        params({ orgId: a.orgId, cutoverId }),
      ),
    );
    expect(lines.status).toBe(200);

    const detail = await must(
      cutoverItem.GET(json('http://localhost/x', 'GET'), params({ orgId: a.orgId, cutoverId })),
    );
    const { preview } = await detail.json();
    expect(preview.totals).toMatchObject({
      openingReceivables: 2500.5,
      depositsHeld: 8000,
      historicalReceiptsEvidence: 4000,
    });
    expect(preview.blocking).toBe(0);

    const approved = await must(
      cutoverAction.POST(
        json('http://localhost/x', 'POST', { note: 'ok' }),
        params({ orgId: a.orgId, cutoverId, action: 'approve' }),
      ),
    );
    expect(approved.status).toBe(200);
    const posted = await must(
      cutoverAction.POST(
        json('http://localhost/x', 'POST'),
        params({ orgId: a.orgId, cutoverId, action: 'post' }),
      ),
    );
    expect(posted.status).toBe(200);
    expect((await posted.json()).result).toMatchObject({
      invoices: 1,
      deposits: 1,
      evidenceOnly: 1,
    });
    const { data: opening } = await service
      .from('invoices')
      .select('amount, status, source, period')
      .eq('org_id', a.orgId)
      .eq('source', 'opening_balance');
    expect(opening).toEqual([
      { amount: 2500.5, status: 'issued', source: 'opening_balance', period: '2026-11-30' },
    ]);
  });

  it('refuses another organisation', async () => {
    as(b.token);
    const res = await must(
      cutoverItem.GET(json('http://localhost/x', 'GET'), params({ orgId: a.orgId, cutoverId })),
    );
    expect(res.status).toBe(403);
    const crossPost = await must(
      cutoverAction.POST(
        json('http://localhost/x', 'POST'),
        params({ orgId: b.orgId, cutoverId, action: 'reverse' }),
      ),
    );
    expect(crossPost.status).toBe(404);
  });

  it('reverses only with a reason, voiding rather than deleting', async () => {
    as(a.token);
    const noReason = await must(
      cutoverAction.POST(
        json('http://localhost/x', 'POST'),
        params({ orgId: a.orgId, cutoverId, action: 'reverse' }),
      ),
    );
    expect(noReason.status).toBe(400);
    const reversed = await must(
      cutoverAction.POST(
        json('http://localhost/x', 'POST', { reason: 'Wrong date' }),
        params({ orgId: a.orgId, cutoverId, action: 'reverse' }),
      ),
    );
    expect(reversed.status).toBe(200);
    const { data: opening } = await service
      .from('invoices')
      .select('voided_at')
      .eq('org_id', a.orgId)
      .eq('source', 'opening_balance');
    expect(opening).toHaveLength(1);
    expect(opening![0]!.voided_at).not.toBeNull();
  });
});
