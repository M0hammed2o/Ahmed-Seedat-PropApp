import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { runCemeteryDailyJob } from '@/lib/cemetery/jobs';
import { sastDate } from '@/lib/cemetery/data';

// Real local Supabase. Since 2026-11-24 the cemetery daily job processes up to four organisations at once
// (lib/cemetery/jobs.ts). Within one run each organisation is taken from the queue exactly once; this test
// covers the remaining risk: two daily runs overlapping (a retried cron, a manual run during the scheduled
// one). Each overlapping run must not produce a second maintenance invoice for the same plan and month, a
// second billing for the period, or two messages with the same idempotency key. The database guards that
// make this true are unique (maintenance_plan_id, billing_period) on invoices (193), the plot row lock and
// pending/active rules (205), and idempotency keys on every queued message (195/207). Providers are 'mock'
// on the local stack, so nothing is sent.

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

type JobOutcome = Awaited<ReturnType<typeof runCemeteryDailyJob>>;
/** The job throws when ANY cemetery organisation on the shared test database fails a step; the counts are on the error. */
async function runJob(svc: SupabaseClient): Promise<JobOutcome> {
  try {
    return await runCemeteryDailyJob(svc);
  } catch (err) {
    const result = (err as { result?: JobOutcome }).result;
    if (!result) throw err;
    return result;
  }
}

d('cemetery daily job under overlapping runs (real local Supabase)', () => {
  const svc: SupabaseClient = createClient(URL_, SERVICE_ROLE_KEY, opts);
  const session: SupabaseClient = createClient(URL_, ANON_KEY, opts);
  const sfx = randomUUID().slice(0, 8);
  const period = `${sastDate().slice(0, 7)}-01`;
  let orgId: string;
  let userId: string;
  const PLOTS = 3;

  const ownFailures = (r: JobOutcome) => r.failures.filter((f) => f.orgId === orgId);

  beforeAll(async () => {
    const email = `cem-conc-${sfx}@propertyvault.example`;
    const created = await svc.auth.admin.createUser({
      email,
      password: 'TestPassw0rd!23',
      email_confirm: true,
    });
    if (created.error) throw created.error;
    userId = created.data.user!.id;
    const org = await svc
      .from('organizations')
      .insert({
        legal_name: `Cemetery concurrency ${sfx}`,
        org_type: 'agency',
        status: 'active',
        cemetery_enabled: true,
      })
      .select('id')
      .single();
    if (org.error) throw org.error;
    orgId = org.data.id;
    const member = await svc.from('organization_members').insert({
      org_id: orgId,
      user_id: userId,
      role: 'manager',
      status: 'active',
      joined_at: new Date().toISOString(),
    });
    if (member.error) throw member.error;
    const signIn = await session.auth.signInWithPassword({ email, password: 'TestPassw0rd!23' });
    if (signIn.error) throw signIn.error;

    const cem = await svc
      .from('cemeteries')
      .insert({ org_id: orgId, name: 'Concurrency Park', is_demo: true })
      .select('id')
      .single();
    if (cem.error) throw cem.error;
    const sec = await svc
      .from('cemetery_sections')
      .insert({
        org_id: orgId,
        cemetery_id: cem.data.id,
        code: 'C',
        name: 'Section C',
        sites_per_row: PLOTS,
      })
      .select('id')
      .single();
    if (sec.error) throw sec.error;
    const gen = await svc.rpc('cemetery_generate_sites', {
      p_section_id: sec.data.id,
      p_count: PLOTS,
    });
    if (gen.error) throw gen.error;
    const { data: sites } = await svc
      .from('cemetery_sites')
      .select('id')
      .eq('section_id', sec.data.id)
      .order('reference');
    const saleDate = new Date(Date.now() - 120 * 86_400_000).toISOString().slice(0, 10);
    for (const [i, site] of (sites ?? []).entries()) {
      const holder = await svc
        .from('cemetery_purchasers')
        .insert({ org_id: orgId, full_name: `Holder ${i + 1}` })
        .select('id')
        .single();
      if (holder.error) throw holder.error;
      const sale = await session.rpc('cemetery_record_sale', {
        p_site_id: site.id,
        p_purchaser_id: holder.data.id,
        p_price: 5000,
        p_sale_date: saleDate,
        p_deposit: 0,
        p_method: 'eft',
        p_reference: null,
        p_notes: null,
      });
      if (sale.error) throw sale.error;
    }
    const enrol = await session.rpc('cemetery_enrol_maintenance', {
      p_cemetery_id: cem.data.id,
      p_amount: 150,
      p_start_date: period,
      p_description: 'Grave maintenance',
      p_dry_run: false,
    });
    if (enrol.error) throw enrol.error;
    const { data: plans } = await svc
      .from('cemetery_maintenance_plans')
      .select('id')
      .eq('org_id', orgId);
    expect(plans).toHaveLength(PLOTS);
    const confirm = await session.rpc('cemetery_confirm_maintenance_plans', {
      p_plan_ids: plans!.map((p) => p.id),
      p_note: 'Holders confirmed (test)',
    });
    if (confirm.error) throw confirm.error;
  }, 60_000);

  afterAll(async () => {
    if (userId) await svc.auth.admin.deleteUser(userId).catch(() => undefined);
  });

  it('two overlapping runs bill each plan once for the month, and a later run adds nothing', async () => {
    const [a, b] = await Promise.all([runJob(svc), runJob(svc)]);
    expect(ownFailures(a)).toEqual([]);
    expect(ownFailures(b)).toEqual([]);

    const { data: invoices, error } = await svc
      .from('cemetery_invoices')
      .select('id, maintenance_plan_id, billing_period')
      .eq('org_id', orgId)
      .not('maintenance_plan_id', 'is', null);
    if (error) throw error;
    expect(invoices).toHaveLength(PLOTS);
    expect(new Set(invoices!.map((i) => i.maintenance_plan_id)).size).toBe(PLOTS);
    expect(invoices!.every((i) => i.billing_period === period)).toBe(true);

    const { data: runs } = await svc
      .from('cemetery_billing_runs')
      .select('invoices_created')
      .eq('org_id', orgId)
      .eq('period', period);
    const billedAcrossRuns = (runs ?? []).reduce((s, r) => s + Number(r.invoices_created ?? 0), 0);
    expect(billedAcrossRuns).toBe(PLOTS);

    const c = await runJob(svc);
    expect(ownFailures(c)).toEqual([]);
    const { count } = await svc
      .from('cemetery_invoices')
      .select('id', { count: 'exact', head: true })
      .eq('org_id', orgId)
      .not('maintenance_plan_id', 'is', null);
    expect(count).toBe(PLOTS);
  }, 180_000);

  it('no two queued messages share an idempotency key and statement proposals are unique per period', async () => {
    const { data: messages, error } = await svc
      .from('cemetery_messages')
      .select('idempotency_key')
      .eq('org_id', orgId)
      .eq('direction', 'outbound');
    if (error) throw error;
    const keys = (messages ?? []).map((m) => m.idempotency_key).filter(Boolean);
    expect(new Set(keys).size).toBe(keys.length);

    const { data: proposals } = await svc
      .from('cemetery_statement_proposals')
      .select('period')
      .eq('org_id', orgId);
    const periods = (proposals ?? []).map((p) => p.period);
    expect(new Set(periods).size).toBe(periods.length);
  });
});
