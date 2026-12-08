import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

// Real local Supabase. TD-96 scopes list reads explicitly (`.in('org_id', visibleOrgIds())` on consolidated
// screens, `.eq('org_id', activeOrgId)` on selected-organisation screens such as the dashboard). For a member
// of several organisations this must return EXACTLY what RLS alone returns, and naming an organisation the
// caller does not belong to must never widen the result: RLS still applies on top of the filter.

const URL_ = 'http://127.0.0.1:54321';
// Local Supabase demo keys (public defaults for `supabase start`, not secrets).
const SERVICE_ROLE_KEY =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU';
const ANON_KEY =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6ImFub24iLCJleHAiOjE5ODM4MTI5OTZ9.CRXP1A7WOeoJeXxjNni43kdQwgnWNReilDMblYTn_I0';

let reachable = false;
try {
  reachable = (await fetch(`${URL_}/auth/v1/health`)).ok;
} catch {
  reachable = false;
}
const d = reachable ? describe : describe.skip;
const opts = { auth: { persistSession: false, autoRefreshToken: false } };

d('multi-organisation scope of explicit org filters (real local Supabase)', () => {
  const svc: SupabaseClient = createClient(URL_, SERVICE_ROLE_KEY, opts);
  const session: SupabaseClient = createClient(URL_, ANON_KEY, opts);
  const sfx = randomUUID().slice(0, 8);
  const org: Record<'A' | 'B' | 'C' | 'D', string> = { A: '', B: '', C: '', D: '' };
  const prop: Record<string, string> = {};
  let userId = '';

  beforeAll(async () => {
    const email = `multi-org-${sfx}@propertyvault.example`;
    const u = await svc.auth.admin.createUser({
      email,
      password: 'TestPassw0rd!23',
      email_confirm: true,
    });
    if (u.error) throw u.error;
    userId = u.data.user!.id;
    for (const k of ['A', 'B', 'C', 'D'] as const) {
      const o = await svc
        .from('organizations')
        .insert({ legal_name: `Multi ${k} ${sfx}`, org_type: 'agency', status: 'active' })
        .select('id')
        .single();
      if (o.error) throw o.error;
      org[k] = o.data.id;
      const p = await svc
        .from('properties')
        .insert({
          org_id: o.data.id,
          nickname: `Multi ${k} ${sfx}`,
          address_line1: '1 Test Road',
          city: 'Durban',
        })
        .select('id')
        .single();
      if (p.error) throw p.error;
      prop[k] = p.data.id;
    }
    // Active in A and B; REVOKED in C; never a member of D.
    const members = await svc.from('organization_members').insert([
      {
        org_id: org.A,
        user_id: userId,
        role: 'manager',
        status: 'active',
        joined_at: new Date().toISOString(),
      },
      {
        org_id: org.B,
        user_id: userId,
        role: 'viewer',
        status: 'active',
        joined_at: new Date().toISOString(),
      },
      {
        org_id: org.C,
        user_id: userId,
        role: 'manager',
        status: 'revoked',
        joined_at: new Date().toISOString(),
      },
    ]);
    if (members.error) throw members.error;
    const s = await session.auth.signInWithPassword({ email, password: 'TestPassw0rd!23' });
    if (s.error) throw s.error;
  }, 60_000);

  afterAll(async () => {
    if (userId) await svc.auth.admin.deleteUser(userId).catch(() => undefined);
  });

  const ids = () => Object.values(prop);
  const names = (rows: { nickname: string }[] | null) =>
    (rows ?? []).map((r) => r.nickname.split(' ')[1]).sort();

  it('RLS alone shows the two active organisations', async () => {
    const { data, error } = await session.from('properties').select('nickname').in('id', ids());
    if (error) throw error;
    expect(names(data)).toEqual(['A', 'B']);
  });

  it('the consolidated filter (active memberships) returns exactly the same rows', async () => {
    const { data, error } = await session
      .from('properties')
      .select('nickname')
      .in('id', ids())
      .in('org_id', [org.A, org.B]);
    if (error) throw error;
    expect(names(data)).toEqual(['A', 'B']);
  });

  it('naming a revoked or foreign organisation in the filter never widens the result', async () => {
    const { data, error } = await session
      .from('properties')
      .select('nickname')
      .in('id', ids())
      .in('org_id', [org.A, org.B, org.C, org.D]);
    if (error) throw error;
    expect(names(data)).toEqual(['A', 'B']);
  });

  it('a selected-organisation screen shows only that organisation', async () => {
    const a = await session
      .from('properties')
      .select('nickname')
      .in('id', ids())
      .eq('org_id', org.B);
    expect(names(a.data)).toEqual(['B']);
    const d2 = await session
      .from('properties')
      .select('nickname')
      .in('id', ids())
      .eq('org_id', org.D);
    expect(d2.data).toEqual([]);
  });
});
