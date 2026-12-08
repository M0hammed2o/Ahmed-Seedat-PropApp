import { cronSecretMatches } from '@/lib/cronSecret';
import { NextResponse, type NextRequest } from 'next/server';
import { getServiceRoleClient, getAdminServerEnv } from '@/lib/supabase/server';
import { requireAdminRoleOrRespond } from '@/lib/adminApiAuth';
import { writeAuditEvent } from '@/lib/audit';
import { captureServerError } from '@/lib/errorTracking';
import { finishJobRun, startJobRun } from '@/lib/systemJobRuns';
import {
  runSubscriptionLifecycleJob,
  runStaleCheckoutExpiryJob,
  runCemeteryReservationExpiryJob,
  runRentScheduleJob,
  runComplianceReminderJob,
  runPaymentAndLeaseReminderJob,
  runOwnerMonthlySummaryJob,
  runPortfolioIntelligenceJob,
} from '@/lib/systemJobs';
import { jobFailed, runSmartUtilityJob } from '@/lib/smartUtility/jobs';
import { runMunicipalDailyJob } from '@/lib/municipal/jobs';
import { runConversationRetentionJob } from '@/lib/conversationRetention';
import { runCemeteryDailyJob } from '@/lib/cemetery/jobs';

/**
 * POST /api/v1/system/daily-jobs (daily-job consolidation pass, WORKLOG.md this date). Single
 * orchestration endpoint replacing 3 separate Render Cron Jobs with 1 -- runs the exact same
 * lib/systemJobs.ts functions POST /api/v1/system/{check-subscriptions,generate-rent-schedules,
 * check-compliance-requirements} each already call individually (those routes are UNCHANGED and
 * stay available for manual admin use, independent testing, and any future need to run one job in
 * isolation -- this route never duplicates their logic, only sequences it).
 *
 * Same dual-auth as every other system-job route: a signed-in super_admin session, or
 * `Authorization: Bearer <CRON_JOB_SECRET>`.
 *
 * Since 2026-11-23 the jobs run in PHASES (see the orchestration comment in POST): phase 1 serial,
 * three concurrent lanes (tenancy / cemetery / utilities), then portfolioIntelligence. The ordering
 * below is still guaranteed WITHIN each lane; independent lanes no longer wait for each other.
 * Each job is independently transactional (no cross-job database transaction):
 * 1. subscriptions -- trial/overdue transitions + scheduled plan-change (downgrade) application.
 *    Evaluated first so an org's paid status/entitlement is current before anything downstream
 *    reads it.
 * 1c. cemeteryReservations (TD-83) -- releases lapsed, unprotected cemetery reservations; held and
 *    occupied ones are only counted (lib/systemJobs.ts runCemeteryReservationExpiryJob).
 * 2. rentSchedules -- so upcoming rent obligations exist before any notification/reporting logic
 *    that might depend on them.
 * 3. compliance -- reminder sweep.
 * 4. paymentAndLeaseReminders -- rent payment reminder / overdue notice / lease expiry reminder,
 *    run after rent-schedule generation so a schedule created earlier in this same run is
 *    reminder-eligible immediately.
 * 5. ownerMonthlySummary -- reads rent_schedules/payment_reports/maintenance_tickets/leases as
 *    they stand at the end of this run.
 * 6. portfolioIntelligence (final pre-UAT engineering pass, Part 4) -- reconciles the deterministic
 *    rules-engine feed (portfolio_insights) for every org, run LAST so it reflects the day's
 *    already-settled state rather than a pre-sweep snapshot.
 *
 * Each job is caught independently: a failure in one does not stop the others (each is genuinely
 * independent of the others' own success/failure -- so skipping the remaining jobs after one
 * failure would only delay unrelated, unaffected work). The overall HTTP response is 200 only if
 * every job succeeded; any failure returns 500 with a structured per-job breakdown, never a 200
 * that silently hides a partial failure.
 */
export async function POST(request: NextRequest) {
  const env = getAdminServerEnv();
  const authHeader = request.headers.get('authorization');
  const bearerSecret = authHeader?.toLowerCase().startsWith('bearer ')
    ? authHeader.slice(7).trim()
    : null;
  const secretAuthorized = cronSecretMatches(bearerSecret, env.CRON_JOB_SECRET);

  let actorUserId: string | null = null;
  if (!secretAuthorized) {
    const guard = await requireAdminRoleOrRespond('super_admin');
    if ('response' in guard) return guard.response;
    actorUserId = guard.session.authUserId;
  }

  const serviceClient = getServiceRoleClient();
  const runStartedAt = Date.now();
  // Run log for monitoring (migration 221): the outbox job alerts when no run has succeeded in 26 h.
  const jobRun = await startJobRun(serviceClient, 'daily-jobs');

  console.warn('[daily-jobs] run started', { startedAt: new Date(runStartedAt).toISOString() });

  const jobs: Record<
    | 'subscriptions'
    | 'staleCheckouts'
    | 'cemeteryReservations'
    | 'cemeteryOperations'
    | 'rentSchedules'
    | 'compliance'
    | 'paymentAndLeaseReminders'
    | 'ownerMonthlySummary'
    | 'portfolioIntelligence'
    | 'smartUtility'
    | 'municipalReconciliation'
    | 'conversationRetention',
    { success: boolean; durationMs: number; result?: unknown; error?: string }
  > = {
    subscriptions: { success: false, durationMs: 0 },
    staleCheckouts: { success: false, durationMs: 0 },
    cemeteryReservations: { success: false, durationMs: 0 },
    cemeteryOperations: { success: false, durationMs: 0 },
    rentSchedules: { success: false, durationMs: 0 },
    compliance: { success: false, durationMs: 0 },
    paymentAndLeaseReminders: { success: false, durationMs: 0 },
    ownerMonthlySummary: { success: false, durationMs: 0 },
    portfolioIntelligence: { success: false, durationMs: 0 },
    smartUtility: { success: false, durationMs: 0 },
    municipalReconciliation: { success: false, durationMs: 0 },
    conversationRetention: { success: false, durationMs: 0 },
  };

  type JobName = keyof typeof jobs;
  /** Times one job and records success or the error; never throws (one job never stops another). */
  const runJob = async <T>(
    name: JobName,
    fn: () => Promise<T>,
    succeeded: (result: T) => boolean = () => true,
  ): Promise<void> => {
    const start = Date.now();
    try {
      const result = await fn();
      jobs[name] = { success: succeeded(result), durationMs: Date.now() - start, result };
    } catch (err) {
      jobs[name] = {
        success: false,
        durationMs: Date.now() - start,
        error: err instanceof Error ? err.message : 'Unknown error',
      };
    }
    console.warn(`[daily-jobs] ${name} job complete`, {
      success: jobs[name].success,
      durationMs: jobs[name].durationMs,
    });
  };

  // Orchestration (2026-11-23): the jobs used to run strictly one after another, so the run time was
  // the SUM of every job and grew with each new job and organisation (22 s on the local test
  // database; the route test's 20 s limit failed). They now run in three phases. Every ordering
  // dependency documented on the individual jobs is preserved:
  //
  //   Phase 1 (serial): subscription lifecycle, then stale checkouts -- organisation status changes
  //            land before anything else reads it.
  //   Phase 2 (three independent lanes, concurrently; each lane keeps its internal order):
  //     tenancy:   rent schedules -> compliance -> payment/lease reminders -> owner monthly summary
  //                (reminders and summaries must see the schedules generated in this same run)
  //     cemetery:  reservation expiry -> operations (cemetery_* tables only, cemetery-enabled orgs)
  //     utilities: Smart Utility monitoring -> municipal reconciliation (utility_* / municipal_* tables)
  //   Phase 3: Portfolio Intelligence LAST, so it still reflects the settled state of every lane.
  //
  // The lanes write disjoint tables; shared side effects (notifications, email/WhatsApp outbox) are
  // idempotent per entity. A failure in one lane never stops another.

  // Phase 1
  await runJob('subscriptions', () => runSubscriptionLifecycleJob(serviceClient, actorUserId));
  // Final hardening pass, "Payment history UX": sweep stale (>24h, no webhook ever received) pending
  // checkouts to expired -- display hygiene, not a billing outcome change.
  await runJob('staleCheckouts', () => runStaleCheckoutExpiryJob(serviceClient));

  // Phase 2
  await Promise.all([
    (async () => {
      await runJob('rentSchedules', () => runRentScheduleJob(serviceClient, actorUserId));
      await runJob('compliance', () => runComplianceReminderJob(serviceClient));
      // WhatsApp V1 Phase E reminders: after rent-schedule generation so a schedule generated in this
      // same run is eligible. dispatchWhatsApp's template-approval gate still applies.
      await runJob('paymentAndLeaseReminders', () => runPaymentAndLeaseReminderJob(serviceClient));
      // owner_monthly_property_summary reads rent/payment/maintenance state as it stands after the
      // jobs above in this lane.
      await runJob('ownerMonthlySummary', () => runOwnerMonthlySummaryJob(serviceClient));
      // Migration 228 (TD-92): only organisations that configured a retention period are affected.
      await runJob('conversationRetention', () => runConversationRetentionJob(serviceClient));
    })(),
    (async () => {
      // TD-83 / migration 189 reservation expiry, then migrations 193+ maintenance billing.
      await runJob('cemeteryReservations', () => runCemeteryReservationExpiryJob(serviceClient));
      await runJob('cemeteryOperations', () => runCemeteryDailyJob(serviceClient));
    })(),
    (async () => {
      // docs/SMART_UTILITY_ARCHITECTURE.md §9; any failed step marks the job failed.
      await runJob(
        'smartUtility',
        () => runSmartUtilityJob(serviceClient),
        (r) => !jobFailed(r),
      );
      // Migrations 223-226: fair, resumable re-reconciliation of accounts whose confirmed inputs
      // changed, plus stuck inbound statement e-mails. Bounded by its own time budget.
      await runJob(
        'municipalReconciliation',
        () => runMunicipalDailyJob(serviceClient),
        (r) => r.failed === 0,
      );
    })(),
  ]);

  // Phase 3: Portfolio Intelligence reconciliation -- writes only portfolio_insights.
  await runJob('portfolioIntelligence', () => runPortfolioIntelligenceJob(serviceClient));

  const overallSuccess =
    jobs.subscriptions.success &&
    jobs.staleCheckouts.success &&
    jobs.cemeteryReservations.success &&
    jobs.cemeteryOperations.success &&
    jobs.rentSchedules.success &&
    jobs.compliance.success &&
    jobs.paymentAndLeaseReminders.success &&
    jobs.ownerMonthlySummary.success &&
    jobs.portfolioIntelligence.success &&
    jobs.smartUtility.success &&
    jobs.municipalReconciliation.success &&
    jobs.conversationRetention.success;
  const totalDurationMs = Date.now() - runStartedAt;

  // Phase 0 (TD-82): a failed job is a tracked error (grouped per job, optional alert), not just a
  // line in the response body nobody reads.
  for (const [name, job] of Object.entries(jobs)) {
    if (!job.success) {
      await captureServerError(new Error(job.error ?? 'job reported failure'), {
        source: 'job',
        route: `daily-jobs/${name}`,
      });
    }
  }

  console.warn('[daily-jobs] run complete', {
    success: overallSuccess,
    totalDurationMs,
    subscriptions: jobs.subscriptions.success,
    rentSchedules: jobs.rentSchedules.success,
    compliance: jobs.compliance.success,
  });

  // Reuses the existing audit_events table (governance_audit_triggers/writeAuditEvent, same
  // "system-run, org_id: null" shape rent-schedule generation already uses) rather than building
  // a new logging table for this -- only safe counts/durations/booleans, never headers, tokens,
  // or any customer-identifying data. entityId is a fresh random UUID per run, not the literal
  // string "daily" -- audit_events.entity_id is `uuid not null` (see lib/systemJobs.ts's matching
  // comment on the identical pre-existing bug found in rent_schedules.generate's own audit write).
  await writeAuditEvent(serviceClient, {
    orgId: null,
    actorUserId,
    actorType: actorUserId ? 'user' : 'system',
    action: 'system_jobs.daily_run',
    entityType: 'system_jobs',
    entityId: crypto.randomUUID(),
    after: {
      success: overallSuccess,
      totalDurationMs,
      subscriptions: {
        success: jobs.subscriptions.success,
        durationMs: jobs.subscriptions.durationMs,
      },
      rentSchedules: {
        success: jobs.rentSchedules.success,
        durationMs: jobs.rentSchedules.durationMs,
      },
      cemeteryReservations: {
        success: jobs.cemeteryReservations.success,
        durationMs: jobs.cemeteryReservations.durationMs,
      },
      cemeteryOperations: {
        success: jobs.cemeteryOperations.success,
        durationMs: jobs.cemeteryOperations.durationMs,
      },
      compliance: { success: jobs.compliance.success, durationMs: jobs.compliance.durationMs },
      paymentAndLeaseReminders: {
        success: jobs.paymentAndLeaseReminders.success,
        durationMs: jobs.paymentAndLeaseReminders.durationMs,
      },
      ownerMonthlySummary: {
        success: jobs.ownerMonthlySummary.success,
        durationMs: jobs.ownerMonthlySummary.durationMs,
      },
      portfolioIntelligence: {
        success: jobs.portfolioIntelligence.success,
        durationMs: jobs.portfolioIntelligence.durationMs,
      },
    },
  });

  await finishJobRun(serviceClient, jobRun, {
    ok: overallSuccess,
    summary: Object.fromEntries(
      Object.entries(jobs).map(([name, job]) => [
        name,
        { success: job.success, durationMs: job.durationMs },
      ]),
    ),
    error: overallSuccess
      ? null
      : Object.entries(jobs)
          .filter(([, job]) => !job.success)
          .map(([name]) => name)
          .join(', '),
  });

  return NextResponse.json(
    { success: overallSuccess, jobs },
    { status: overallSuccess ? 200 : 500 },
  );
}
