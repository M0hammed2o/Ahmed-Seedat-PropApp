import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

// Real local Supabase. runDueSubmissions (Smart Utility daily job): during each property's submission window it
// generates the period's reading pack once. Profiling 2026-11-24 showed it called generateSubmission -- three
// lookups -- for EVERY property in its window on EVERY run, even when the pack already existed (the common case
// after the window's first day), so its cost grew with the portfolio: 41 requests for 13 properties locally.
// Behaviour must stay the same: a missing pack is generated once, an existing one is never touched or replaced.

process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://127.0.0.1:54321';
process.env.SUPABASE_SERVICE_ROLE_KEY =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU';
delete process.env.RESEND_API_KEY;

const { runDueSubmissions } = await import('../jobs');
const { duePeriod } = await import('../submissions');
const { sastInstant } = await import('../consumption');

const URL_ = 'http://127.0.0.1:54321';
let reachable = false;
try {
  reachable = (await fetch(`${URL_}/auth/v1/health`)).ok;
} catch {
  reachable = false;
}
const d = reachable ? describe : describe.skip;

d('runDueSubmissions (real local Supabase)', () => {
  const requested: string[] = [];
  const counting: typeof fetch = (input, init) => {
    requested.push(
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
    );
    return fetch(input, init);
  };
  const svc: SupabaseClient = createClient(URL_, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: counting },
  });
  const sfx = randomUUID().slice(0, 8);
  // 3 days before the 17th: inside the default 5-day lead window of the period ending on 17 September.
  const now = sastInstant(2026, 9, 14, 3);
  let orgId = '';
  let done = '';
  let missing = '';
  let existingId = '';
  let periodStart = '';

  beforeAll(async () => {
    const org = await svc
      .from('organizations')
      .insert({ legal_name: `Due subs ${sfx}`, org_type: 'agency', utilities_enabled: true })
      .select('id')
      .single();
    if (org.error) throw org.error;
    orgId = org.data.id;
    const ids: string[] = [];
    for (const n of ['done', 'missing']) {
      const p = await svc
        .from('properties')
        .insert({ org_id: orgId, nickname: `Due ${n} ${sfx}`, address_line1: '1', city: 'Durban' })
        .select('id')
        .single();
      if (p.error) throw p.error;
      ids.push(p.data.id);
      const s = await svc.from('municipal_submission_settings').insert({
        property_id: p.data.id,
        org_id: orgId,
        billing_day: 17,
        lead_days: 5,
        mode: 'approval_required',
        enabled: true,
      });
      if (s.error) throw s.error;
    }
    [done, missing] = ids as [string, string];
    const period = duePeriod(now, 17, 5);
    expect(period).not.toBeNull();
    periodStart = period!.start.toISOString().slice(0, 10);
    const sub = await svc
      .from('municipal_submissions')
      .insert({
        org_id: orgId,
        property_id: done,
        period_start: periodStart,
        period_end: period!.end.toISOString().slice(0, 10),
        status: 'pending_approval',
        mode: 'approval_required',
        report: { existing: true },
      })
      .select('id')
      .single();
    if (sub.error) throw sub.error;
    existingId = sub.data.id;
  }, 60_000);

  const submissionsOf = async (propertyId: string) =>
    (
      await svc
        .from('municipal_submissions')
        .select('id, report')
        .eq('property_id', propertyId)
        .eq('period_start', periodStart)
    ).data ?? [];
  const perPropertyLookups = (propertyIds: string[]) =>
    requested.filter((u) => propertyIds.some((p) => u.includes(`eq.${p}`))).length;

  it('generates the missing pack once and leaves the existing one untouched', async () => {
    requested.length = 0;
    await runDueSubmissions(svc, now);
    const lookups = perPropertyLookups([done]); // counted before the checks below make their own requests
    const existing = await submissionsOf(done);
    expect(existing).toHaveLength(1);
    expect(existing[0]!.id).toBe(existingId);
    expect(existing[0]!.report).toEqual({ existing: true });
    expect(await submissionsOf(missing)).toHaveLength(1);
    expect(lookups).toBe(0);
  }, 120_000);

  it('a later run in the same window generates nothing and makes no per-property lookups', async () => {
    requested.length = 0;
    await runDueSubmissions(svc, now);
    const lookups = perPropertyLookups([done, missing]);
    expect(await submissionsOf(done)).toHaveLength(1);
    expect(await submissionsOf(missing)).toHaveLength(1);
    expect(lookups).toBe(0);
  }, 120_000);
});
