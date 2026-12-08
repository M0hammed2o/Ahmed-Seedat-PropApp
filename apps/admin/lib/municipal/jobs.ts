import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import { notifyPropertyStaff } from '@/lib/notify';
import { MAX_INBOUND_ATTEMPTS } from './inbound';
import { ReconcileBusyError, runMunicipalReconciliation } from './reconcile';

// Daily municipal job (part of /api/v1/system/daily-jobs, utilities lane). Idempotent and resumable:
//  1. Re-reconcile accounts whose CONFIRMED inputs changed since their last successful run
//     (migration 226: `municipal_due_accounts` -- triggers stamp the change, the list is ordered
//     least-recently-attempted first and interleaved across organisations, accounts in failure
//     backoff are skipped and accounts that failed 8 times in a row are parked). Work stops at the
//     time budget; whatever is left is first in line tomorrow, so no account is starved.
//  2. Report parked accounts and inbound statement e-mails that keep failing, once each, to the
//     property's managers.

export interface MunicipalJobResult {
  due: number;
  accountsChecked: number;
  reconciled: number;
  skippedUnchanged: number;
  busy: number;
  failed: number;
  newFindings: number;
  inboundFailuresReported: number;
  deadLettersReported: number;
  /** Due accounts left for the next run because the time budget ran out. */
  deferred: number;
}

/** Due accounts fetched per run (one bounded batch). */
export const MUNICIPAL_JOB_BATCH = 200;
/** Wall-clock budget for re-reconciliation inside the daily HTTP job; the rest waits for tomorrow. */
export const MUNICIPAL_JOB_BUDGET_MS = 60_000;

export async function runMunicipalDailyJob(
  svc: SupabaseClient,
  opts: { budgetMs?: number; batch?: number } = {},
): Promise<MunicipalJobResult> {
  const started = Date.now();
  const budget = opts.budgetMs ?? MUNICIPAL_JOB_BUDGET_MS;
  const result: MunicipalJobResult = {
    due: 0,
    accountsChecked: 0,
    reconciled: 0,
    skippedUnchanged: 0,
    busy: 0,
    failed: 0,
    newFindings: 0,
    inboundFailuresReported: 0,
    deadLettersReported: 0,
    deferred: 0,
  };
  const { data: due, error } = await svc.rpc('municipal_due_accounts', {
    p_limit: opts.batch ?? MUNICIPAL_JOB_BATCH,
  });
  if (error) throw new Error(`municipal due accounts lookup failed: ${error.message}`);
  const ids = ((due ?? []) as { account_id: string }[]).map((d) => d.account_id);
  result.due = ids.length;
  for (const id of ids) {
    if (Date.now() - started > budget) {
      result.deferred = ids.length - result.accountsChecked;
      break;
    }
    result.accountsChecked++;
    try {
      const r = await runMunicipalReconciliation(svc, id, {
        actorUserId: null,
        skipIfUnchanged: true,
      });
      if (r.skipped) result.skippedUnchanged++;
      else {
        result.reconciled++;
        result.newFindings += r.findingsNew;
      }
    } catch (err) {
      if (err instanceof ReconcileBusyError) result.busy++;
      else {
        result.failed++;
        console.error('[municipal/job] reconciliation failed', {
          accountId: id,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  // Accounts parked after repeated failures: tell the property's managers once.
  const { data: dead, error: dErr } = await svc.rpc('municipal_reconcile_dead_letters');
  if (dErr) throw new Error(`dead letter lookup failed: ${dErr.message}`);
  for (const d of (dead ?? []) as {
    account_id: string;
    org_id: string;
    property_id: string;
    failures: number;
  }[]) {
    await notifyPropertyStaff(svc, {
      orgId: d.org_id,
      propertyId: d.property_id,
      type: 'municipal_reconcile_failed',
      title: 'Municipal reconciliation keeps failing for an account',
      body: `Automatic reconciliation failed ${d.failures} times in a row and has been paused. Open the account and press "Reconcile now"; if it fails again, report it to support.`,
      relatedEntityType: 'municipal_account',
      relatedEntityId: d.account_id,
      minRole: 'manager',
      onceOnly: true,
    });
    result.deadLettersReported++;
  }

  // Inbound e-mails still failing after the relay's retries, or failing for over a day.
  const dayAgo = new Date(Date.now() - 24 * 3_600_000).toISOString();
  const { data: stuck, error: sErr } = await svc
    .from('municipal_inbound_messages')
    .select('id, org_id, property_id, subject, attempts, last_attempt_at, received_at, detail')
    .eq('status', 'failed')
    .or(`attempts.gte.${MAX_INBOUND_ATTEMPTS},received_at.lt.${dayAgo}`)
    .limit(200);
  if (sErr) throw new Error(`inbound messages lookup failed: ${sErr.message}`);
  for (const m of stuck ?? []) {
    await notifyPropertyStaff(svc, {
      orgId: m.org_id as string,
      propertyId: m.property_id as string,
      type: 'municipal_inbound_failed',
      title: 'A municipal statement e-mail could not be processed',
      body:
        `"${String(m.subject ?? 'Statement e-mail').slice(0, 120)}" failed ${m.attempts} time(s) because a ` +
        'service was unavailable. Nothing was lost: upload the statement manually, or it will be imported ' +
        'if the sender resends it.',
      relatedEntityType: 'municipal_inbound_message',
      relatedEntityId: m.id as string,
      minRole: 'manager',
      onceOnly: true,
    });
    result.inboundFailuresReported++;
  }
  return result;
}
