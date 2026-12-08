import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import { captureServerError } from '@/lib/errorTracking';
import { notifyPropertyStaff } from '@/lib/notify';

// Scheduled-job monitoring (migration 221, system_job_runs). Every run of a scheduled job is
// recorded with its outcome; checkJobHealth() raises an alert (captureServerError -> app_error_events
// + ERROR_ALERT_EMAIL) when the daily run has not succeeded recently, and notifies an org's managers
// when its WhatsApp messages were dead-lettered. Recording never throws: monitoring must not turn
// into a second failure.

export type JobRunHandle = { id: string | null; jobName: string; startedAt: number };

export async function startJobRun(svc: SupabaseClient, jobName: string): Promise<JobRunHandle> {
  const startedAt = Date.now();
  try {
    const { data } = await svc
      .from('system_job_runs')
      .insert({ job_name: jobName, status: 'running' })
      .select('id')
      .single();
    return { id: (data as { id: string } | null)?.id ?? null, jobName, startedAt };
  } catch {
    return { id: null, jobName, startedAt };
  }
}

export async function finishJobRun(
  svc: SupabaseClient,
  run: JobRunHandle,
  outcome: { ok: boolean; summary?: unknown; error?: string | null },
): Promise<void> {
  if (!run.id) return;
  try {
    await svc
      .from('system_job_runs')
      .update({
        status: outcome.ok ? 'succeeded' : 'failed',
        finished_at: new Date().toISOString(),
        summary: (outcome.summary ?? null) as never,
        error: outcome.error ? outcome.error.slice(0, 1000) : null,
      })
      .eq('id', run.id);
  } catch {
    // best effort
  }
}

/** Run fn as a recorded job. A thrown error is recorded, reported, and rethrown. */
export async function withJobRun<T>(
  svc: SupabaseClient,
  jobName: string,
  fn: () => Promise<T>,
): Promise<T> {
  const run = await startJobRun(svc, jobName);
  try {
    const result = await fn();
    await finishJobRun(svc, run, { ok: true, summary: result });
    return result;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await finishJobRun(svc, run, { ok: false, error: message });
    await captureServerError(err instanceof Error ? err : new Error(message), {
      source: 'job',
      route: jobName,
    });
    throw err;
  }
}

/** Hours after which a missing successful daily run is an incident. */
export const DAILY_JOB_STALE_HOURS = 26;

export interface JobHealth {
  dailyJobsLastSuccessAt: string | null;
  dailyJobsStale: boolean;
  deadLettersNotified: number;
}

/**
 * Health check, run by the frequent outbox job. Alerts once per check while stale (the error
 * tracker de-duplicates by fingerprint and rate-limits e-mail to one per 24 h).
 */
export async function checkJobHealth(
  svc: SupabaseClient,
  now: Date = new Date(),
): Promise<JobHealth> {
  const { data: runs } = await svc
    .from('system_job_runs')
    .select('status, started_at, finished_at')
    .eq('job_name', 'daily-jobs')
    .order('started_at', { ascending: false })
    .limit(20);
  const list = (runs ?? []) as { status: string; started_at: string; finished_at: string | null }[];
  const lastSuccess = list.find((r) => r.status === 'succeeded');
  const lastSuccessAt = lastSuccess ? (lastSuccess.finished_at ?? lastSuccess.started_at) : null;
  // No run recorded at all = monitoring not yet started (fresh deploy): not an incident.
  const stale =
    list.length > 0 &&
    (!lastSuccessAt ||
      now.getTime() - new Date(lastSuccessAt).getTime() > DAILY_JOB_STALE_HOURS * 3_600_000);
  if (stale) {
    await captureServerError(
      new Error(`daily jobs have not succeeded in ${DAILY_JOB_STALE_HOURS} hours`),
      { source: 'job', route: 'health/daily-jobs' },
    );
  }

  // Dead letters since the last check (15-minute window, the outbox job's cadence plus margin):
  // one notification per org to its managers, never the message content.
  const since = new Date(now.getTime() - 15 * 60_000).toISOString();
  const { data: dead } = await svc
    .from('whatsapp_messages')
    .select('org_id, failure_reason')
    .not('dead_lettered_at', 'is', null)
    .gte('dead_lettered_at', since)
    .limit(500);
  const byOrg = new Map<string, number>();
  for (const row of (dead ?? []) as { org_id: string; failure_reason: string | null }[]) {
    if (row.failure_reason === 'opted_out') continue; // the tenant's choice, not a fault
    byOrg.set(row.org_id, (byOrg.get(row.org_id) ?? 0) + 1);
  }
  for (const [orgId, count] of byOrg) {
    await notifyPropertyStaff(svc, {
      orgId,
      minRole: 'manager',
      type: 'whatsapp_delivery_failed',
      title: `${count} WhatsApp message${count === 1 ? '' : 's'} could not be delivered`,
      body: 'Open Conversations > Delivery to see which, and re-queue or contact the tenant another way.',
      relatedEntityType: 'whatsapp_messages',
      relatedEntityId: null,
    });
  }
  return {
    dailyJobsLastSuccessAt: lastSuccessAt,
    dailyJobsStale: stale,
    deadLettersNotified: byOrg.size,
  };
}
