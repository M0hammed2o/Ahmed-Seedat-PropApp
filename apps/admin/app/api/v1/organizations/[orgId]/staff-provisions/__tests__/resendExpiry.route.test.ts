import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

// Resending an activation must restart its 7-day window: the route says resending is how a
// principal recovers from an expired link, but activation also requires expires_at > now(). Fictional data.

let mockAuthorizationHeader: string | null = null;

vi.mock('next/headers', () => ({
  headers: async () => ({
    get: (name: string) =>
      name.toLowerCase() === 'authorization' ? mockAuthorizationHeader : null,
  }),
  cookies: async () => ({
    get: () => undefined,
    set: () => {},
    getAll: () => [],
  }),
}));

process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://127.0.0.1:54321';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6ImFub24iLCJleHAiOjE5ODM4MTI5OTZ9.CRXP1A7WOeoJeXxjNni43kdQwgnWNReilDMblYTn_I0';
process.env.SUPABASE_SERVICE_ROLE_KEY =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU';

const { POST: postStaffProvisions } = await import('../route');
const { POST: postActivate } = await import('@/app/api/v1/staff/activate/route');
const { POST: postActivateFinish } = await import('@/app/api/v1/staff/activate/finish/route');
const { POST: postRevoke } =
  await import('@/app/api/v1/organizations/[orgId]/staff-provisions/[id]/revoke/route');
const { POST: postResend } =
  await import('@/app/api/v1/organizations/[orgId]/staff-provisions/[id]/resend/route');

const SUPABASE_URL = 'http://127.0.0.1:54321';
const ANON_KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!;
const SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY!;

let supabaseReachable = false;
try {
  const res = await fetch(`${SUPABASE_URL}/auth/v1/health`);
  supabaseReachable = res.ok;
} catch {
  supabaseReachable = false;
}
const describeIfSupabase = supabaseReachable ? describe : describe.skip;

async function adminFetch(path: string, body: unknown, method = 'POST') {
  const res = await fetch(`${SUPABASE_URL}${path}`, {
    method,
    headers: {
      apikey: SERVICE_ROLE_KEY,
      Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
      'Content-Type': 'application/json',
      Prefer: 'return=representation',
    },
    ...(method === 'GET' ? {} : { body: JSON.stringify(body) }),
  });
  return res.json();
}

async function passwordGrantToken(email: string, password: string): Promise<string> {
  const res = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=password`, {
    method: 'POST',
    headers: { apikey: ANON_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  const body = await res.json();
  if (!body.access_token) throw new Error(`password grant failed: ${JSON.stringify(body)}`);
  return body.access_token as string;
}

function jsonRequest(url: string, body: unknown): NextRequest {
  return new NextRequest(url, {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json' },
  });
}

describeIfSupabase(
  'staff activation resend after expiry (real route handlers, local Supabase)',
  () => {
    const password = 'TestPassw0rd!23';
    const created: string[] = [];
    let orgId: string;
    let principalEmail: string;

    beforeEach(async () => {
      mockAuthorizationHeader = null;
      principalEmail = `resend-principal-${Date.now()}@propertyvault.example`;
      const principal = await adminFetch('/auth/v1/admin/users', {
        email: principalEmail,
        password,
        email_confirm: true,
      });
      created.push(principal.id);
      const orgRows = await adminFetch('/rest/v1/organizations', {
        legal_name: `Resend Expiry Vitest Org ${Date.now()}`,
        org_type: 'agency',
      });
      orgId = orgRows[0].id;
      await adminFetch('/rest/v1/organization_members', {
        org_id: orgId,
        user_id: principal.id,
        role: 'principal',
        status: 'active',
        joined_at: new Date().toISOString(),
      });
    });

    afterEach(async () => {
      mockAuthorizationHeader = null;
      for (const table of ['organization_staff_provisions', 'organization_members']) {
        await fetch(`${SUPABASE_URL}/rest/v1/${table}?org_id=eq.${orgId}`, {
          method: 'DELETE',
          headers: { apikey: SERVICE_ROLE_KEY, Authorization: `Bearer ${SERVICE_ROLE_KEY}` },
        });
      }
      for (const id of created) {
        await fetch(`${SUPABASE_URL}/auth/v1/admin/users/${id}`, {
          method: 'DELETE',
          headers: { apikey: SERVICE_ROLE_KEY, Authorization: `Bearer ${SERVICE_ROLE_KEY}` },
        });
      }
      created.length = 0;
    });

    it('a resent activation can be completed after the original link expired', async () => {
      const employeeEmail = `resend-employee-${Date.now()}@propertyvault.example`;
      mockAuthorizationHeader = `Bearer ${await passwordGrantToken(principalEmail, password)}`;
      const add = await postStaffProvisions(
        jsonRequest(`http://localhost/api/v1/organizations/${orgId}/staff-provisions`, {
          fullName: 'Resend Expiry Employee',
          email: employeeEmail,
          role: 'agent',
          propertyAccessMode: 'all',
          selectedProperties: [],
        }),
        { params: Promise.resolve({ orgId }) },
      );
      expect(add.status).toBe(201);
      const { provisionId } = await add.json();

      // The original link has expired (eight days later).
      await adminFetch(
        `/rest/v1/organization_staff_provisions?id=eq.${provisionId}`,
        { expires_at: new Date(Date.now() - 24 * 3600 * 1000).toISOString() },
        'PATCH',
      );

      const resend = await postResend(new NextRequest('http://localhost/x', { method: 'POST' }), {
        params: Promise.resolve({ orgId, id: provisionId }),
      });
      expect(resend.status).toBe(200);
      const [row] = await adminFetch(
        `/rest/v1/organization_staff_provisions?id=eq.${provisionId}&select=auth_user_id,token_hash,expires_at`,
        {},
        'GET',
      );
      created.push(row.auth_user_id);
      expect(new Date(row.expires_at).getTime()).toBeGreaterThan(Date.now() + 6 * 24 * 3600 * 1000);

      // The employee can now set a password and finish activation.
      mockAuthorizationHeader = null;
      const employeePassword = 'EmployeeResendPassw0rd!1';
      const activate = await postActivate(
        jsonRequest('http://localhost/api/v1/staff/activate', {
          tokenHash: row.token_hash,
          password: employeePassword,
          confirmPassword: employeePassword,
        }),
      );
      expect(activate.status).toBe(200);
      mockAuthorizationHeader = `Bearer ${await passwordGrantToken(employeeEmail, employeePassword)}`;
      const finish = await postActivateFinish();
      expect(finish.status).toBe(200);
      expect((await finish.json()).orgId).toBe(orgId);
    });

    it('a revoke that lands while a resend is in flight wins (twelfth review)', async () => {
      const employeeEmail = `resend-race-${Date.now()}@propertyvault.example`;
      mockAuthorizationHeader = `Bearer ${await passwordGrantToken(principalEmail, password)}`;
      const add = await postStaffProvisions(
        jsonRequest(`http://localhost/api/v1/organizations/${orgId}/staff-provisions`, {
          fullName: 'Resend Race Employee',
          email: employeeEmail,
          role: 'manager',
          propertyAccessMode: 'all',
          selectedProperties: [],
        }),
        { params: Promise.resolve({ orgId }) },
      );
      expect(add.status).toBe(201);
      const { provisionId } = await add.json();

      // When the resend reaches GoTrue's generate_link, the principal's revoke runs first.
      const realFetch = globalThis.fetch;
      let revokeStatus: number | 'running' | null = null;
      globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.includes('/auth/v1/admin/generate_link') && revokeStatus === null) {
          revokeStatus = 'running';
          const revoked = await postRevoke(
            new NextRequest('http://localhost/x', { method: 'POST' }),
            {
              params: Promise.resolve({ orgId, id: provisionId }),
            },
          );
          revokeStatus = revoked.status;
        }
        return realFetch(input, init);
      };
      try {
        await postResend(new NextRequest('http://localhost/x', { method: 'POST' }), {
          params: Promise.resolve({ orgId, id: provisionId }),
        });
      } finally {
        globalThis.fetch = realFetch;
      }
      expect(revokeStatus).toBe(200);
      const [row] = await adminFetch(
        `/rest/v1/organization_staff_provisions?id=eq.${provisionId}&select=status,auth_user_id,token_hash`,
        {},
        'GET',
      );
      if (row.auth_user_id) created.push(row.auth_user_id);
      expect(row.status).toBe('revoked');

      // The revoked person cannot activate with whatever token the resend produced.
      mockAuthorizationHeader = null;
      const pw = 'ResendRacePassw0rd!1';
      const activate = await postActivate(
        jsonRequest('http://localhost/api/v1/staff/activate', {
          tokenHash: row.token_hash,
          password: pw,
          confirmPassword: pw,
        }),
      );
      expect(activate.status).not.toBe(200);
      const members = await adminFetch(
        `/rest/v1/organization_members?org_id=eq.${orgId}&role=eq.manager&select=user_id`,
        {},
        'GET',
      );
      expect(members).toEqual([]);
    });
  },
);
