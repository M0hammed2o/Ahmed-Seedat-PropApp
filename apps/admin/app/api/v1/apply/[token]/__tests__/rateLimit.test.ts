import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { RATE_LIMITS } from '@propvault/config';

// Phase 0 (TD-82): the public applicant routes had no rate limit. Real integration test against
// the local Supabase instance (check_rate_limit is real): one application link hammered from one
// address is cut off with 429 after the per-application limit; a different link is unaffected.

vi.mock('next/headers', () => ({
  headers: async () => ({ get: () => null }),
  cookies: async () => ({ get: () => undefined, set: () => undefined, getAll: () => [] }),
}));

process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://127.0.0.1:54321';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6ImFub24iLCJleHAiOjE5ODM4MTI5OTZ9.CRXP1A7WOeoJeXxjNni43kdQwgnWNReilDMblYTn_I0';
process.env.SUPABASE_SERVICE_ROLE_KEY =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU';

const { GET } = await import('../route');

let supabaseReachable = false;
try {
  const res = await fetch('http://127.0.0.1:54321/auth/v1/health');
  supabaseReachable = res.ok;
} catch {
  supabaseReachable = false;
}
const describeIfSupabase = supabaseReachable ? describe : describe.skip;

function get(token: string, ip: string) {
  const req = new NextRequest(`http://localhost/api/v1/apply/${token}`, {
    headers: { 'x-forwarded-for': ip },
  });
  return GET(req, { params: Promise.resolve({ token }) });
}

describeIfSupabase('apply routes rate limit (real local Supabase integration)', () => {
  it('cuts one application link off with 429 after the per-application limit', async () => {
    const token = `t-${randomUUID()}`;
    // A fresh, unique address per run (non-production honours X-Forwarded-For).
    const ip = `10.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`;
    const limit = RATE_LIMITS.publicApplicationRequestsPerMinutePerToken;

    const statuses: number[] = [];
    for (let i = 0; i < limit; i += 1) statuses.push((await get(token, ip)).status);
    // An unknown link is answered normally (not found) while under the limit...
    expect(statuses.every((s) => s !== 429)).toBe(true);
    // ...and refused once over it.
    const over = await get(token, ip);
    expect(over.status).toBe(429);
    expect((await over.json()).error.code).toBe('rate_limited');

    // A different application link from the same address still works.
    expect((await get(`t-${randomUUID()}`, ip)).status).not.toBe(429);
  }, 60_000);
});
