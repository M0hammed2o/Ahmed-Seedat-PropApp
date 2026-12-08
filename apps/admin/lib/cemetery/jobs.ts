import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import { sastDate } from '@/lib/cemetery/data';
import { runOutbox, runReminders } from '@/lib/cemetery/messaging/service';

// Daily cemetery operations (run by /api/v1/system/daily-jobs with the service role). Every step is idempotent in the
// database, so a retried or doubled run creates nothing twice. Each organisation is processed independently: one
// organisation's failure is reported and does not stop the others.

export interface CemeteryDailyResult {
  organisations: number;
  maintenanceInvoices: number;
  remindersQueued: number;
  statementFallbacks: number;
  statementProposals: number;
  outbox: { claimed: number; sent: number; failed: number } | null;
  failures: { orgId: string; step: string; error: string }[];
}

/** Cemetery organisations processed at the same time by the daily job. */
const CEMETERY_ORG_CONCURRENCY = 4;

export async function runCemeteryDailyJob(
  serviceClient: SupabaseClient,
): Promise<CemeteryDailyResult> {
  const { data: orgs, error } = await serviceClient
    .from('organizations')
    .select('id')
    .eq('cemetery_enabled', true);
  if (error) throw new Error(`cemetery orgs: ${error.message}`);
  const period = `${sastDate().slice(0, 7)}-01`;
  const result: CemeteryDailyResult = {
    organisations: 0,
    maintenanceInvoices: 0,
    remindersQueued: 0,
    statementFallbacks: 0,
    statementProposals: 0,
    outbox: null,
    failures: [],
  };
  // Organisations are independent, so up to CEMETERY_ORG_CONCURRENCY run at once (sliding pool, as
  // in portfolio intelligence); each organisation's own steps stay in order. Before 2026-11-24 they
  // ran one at a time and the job's run time grew with every cemetery organisation (6.9 s for 5 on
  // the local test database).
  const queue = [...(orgs ?? [])];
  const processOrg = async (org: { id: string }) => {
    result.organisations += 1;
    const { data, error: runError } = await serviceClient.rpc('cemetery_run_maintenance_billing', {
      p_org_id: org.id,
      p_period: period,
    });
    if (runError) {
      result.failures.push({
        orgId: org.id,
        step: 'maintenance',
        error: runError.message.slice(0, 200),
      });
    } else {
      result.maintenanceInvoices += Number(data ?? 0);
    }
    // Scheduled monthly statements (migration 214): propose last month's run on the chosen day; with approval
    // required nothing is sent until a manager approves it.
    const { data: proposal, error: proposalError } = await serviceClient.rpc(
      'cemetery_propose_statements',
      { p_org_id: org.id },
    );
    if (proposalError) {
      result.failures.push({
        orgId: org.id,
        step: 'statement_schedule',
        error: proposalError.message.slice(0, 200),
      });
    } else if (
      ['proposed', 'sent_automatically'].includes(
        (proposal as { status?: string } | null)?.status ?? '',
      )
    ) {
      result.statementProposals += 1;
    }
    // Monthly statements whose message ended failed / blocked get one alternative channel (migration 207).
    const { data: fb, error: fbError } = await serviceClient.rpc(
      'cemetery_queue_statement_fallbacks',
      { p_org_id: org.id },
    );
    if (fbError) {
      result.failures.push({
        orgId: org.id,
        step: 'statement_fallbacks',
        error: fbError.message.slice(0, 200),
      });
    } else {
      result.statementFallbacks += Number((fb as { queued?: number } | null)?.queued ?? 0);
    }
    try {
      const r = await runReminders(serviceClient, org.id);
      result.remindersQueued += r.queued;
    } catch (err) {
      result.failures.push({
        orgId: org.id,
        step: 'reminders',
        error: (err instanceof Error ? err.message : 'failed').slice(0, 200),
      });
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(CEMETERY_ORG_CONCURRENCY, queue.length) }, async () => {
      for (let org = queue.shift(); org; org = queue.shift()) await processOrg(org);
    }),
  );
  // Send what is due now (the outbox also runs on its own cron every few minutes).
  try {
    result.outbox = await runOutbox(serviceClient, 500);
  } catch (err) {
    result.failures.push({
      orgId: '-',
      step: 'outbox',
      error: (err instanceof Error ? err.message : 'failed').slice(0, 200),
    });
  }
  if (result.failures.length) {
    throw Object.assign(
      new Error(`${result.failures.length} cemetery organisation step(s) failed`),
      { result },
    );
  }
  return result;
}
