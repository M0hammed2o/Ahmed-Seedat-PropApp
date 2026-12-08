import { NextResponse, type NextRequest } from 'next/server';
import { jsonError, parseJson, requireUser, serverError } from '@/lib/smartUtility/http';
import { accountAccess, maskAccount } from '@/lib/municipal/access';
import { integrationStatus } from '@/lib/municipal/integrationStatus';
import { accountUpdateSchema } from '@/lib/municipal/schemas';

type RouteParams = { params: Promise<{ accountId: string }> };

/** GET — everything the reconciliation screen shows for one account (all reads RLS-scoped). */
export async function GET(_request: NextRequest, { params }: RouteParams) {
  const { accountId } = await params;
  const auth = await requireUser();
  if ('response' in auth) return auth.response;
  const access = await accountAccess(auth.supabase, accountId, { write: false });
  if (!access.ok) return jsonError(access.status, access.code, access.message);
  const sb = auth.supabase;
  const [statements, payments, findings, disputes, runs, inbound] = await Promise.all([
    sb
      .from('municipal_statements')
      .select(
        'id, source, document_id, statement_date, period_start, period_end, due_date, opening_balance, closing_balance, credit_brought_forward, credit_carried_forward, status, extraction_confidence, review_issues, supersedes_id, superseded_by_id, confirmed_at, created_at',
      )
      .eq('account_id', accountId)
      .order('period_end', { ascending: false, nullsFirst: true })
      .order('created_at', { ascending: false })
      .limit(120),
    sb
      .from('municipal_account_payments')
      .select('id, paid_on, amount, reference, method, source, created_at')
      .eq('account_id', accountId)
      .order('paid_on', { ascending: false })
      .limit(200),
    sb
      .from('municipal_findings')
      .select(
        'id, finding_type, classification, certainty, service, amount, title, explanation, recommended_action, calculation, evidence, tenant_impact, status, statement_id, related_statement_id, first_detected_at, last_detected_at, decided_at, decision_note',
      )
      .eq('account_id', accountId)
      .order('last_detected_at', { ascending: false })
      .limit(300),
    sb
      .from('municipal_disputes')
      .select(
        'id, status, subject, amount_disputed, finding_ids, approved_at, submitted_at, submission_channel, municipal_reference, acknowledged_at, resolved_at, agreed_credit_amount, outcome_note, created_at, updated_at',
      )
      .eq('account_id', accountId)
      .order('created_at', { ascending: false }),
    sb
      .from('municipal_reconciliation_runs')
      .select(
        'id, engine_version, statements_considered, findings_open, findings_new, findings_cleared, created_at',
      )
      .eq('account_id', accountId)
      .order('created_at', { ascending: false })
      .limit(10),
    sb
      .from('municipal_inbound_messages')
      .select('id, from_address, subject, received_at, status, detail')
      .eq('account_id', accountId)
      .order('received_at', { ascending: false })
      .limit(20),
  ]);
  const err =
    statements.error ??
    payments.error ??
    findings.error ??
    disputes.error ??
    runs.error ??
    inbound.error;
  if (err)
    return serverError(
      'account_detail_failed',
      'Could not load this municipal account.',
      'municipal_accounts.detail',
      err,
    );

  // Tenant credits already given from each finding (RLS-scoped read).
  const findingIds = (findings.data ?? []).map((x) => x.id as string);
  const { data: credits } = findingIds.length
    ? await sb
        .from('utility_credits')
        .select('source_finding_id, amount, status')
        .in('source_finding_id', findingIds)
        .neq('status', 'cancelled')
    : { data: [] };
  const allocations: Record<string, string> = {};
  for (const c of credits ?? []) {
    const k = c.source_finding_id as string;
    allocations[k] = (Number(allocations[k] ?? 0) + Number(c.amount)).toFixed(2);
  }

  // Month-by-month balance and credit history from CONFIRMED statements only.
  const history = (statements.data ?? [])
    .filter((s) => s.status === 'confirmed')
    .map((s) => ({
      periodEnd: s.period_end,
      closingBalance: s.closing_balance,
      inCredit: Number(s.closing_balance) < 0,
      creditBroughtForward: s.credit_brought_forward,
      creditCarriedForward: s.credit_carried_forward,
    }))
    .reverse();

  return NextResponse.json({
    account: {
      ...access.account,
      accountNumberMasked: maskAccount(access.account.account_number_last4),
    },
    canManage: access.canWrite,
    statements: statements.data,
    payments: payments.data,
    findings: findings.data,
    disputes: disputes.data,
    runs: runs.data,
    inbound: inbound.data,
    history,
    allocations,
    integration: await integrationStatus(access.account, access.canWrite),
  });
}

/** PATCH — account settings and reconciliation tolerances (utility writers; RLS enforces it too). */
export async function PATCH(request: NextRequest, { params }: RouteParams) {
  const { accountId } = await params;
  const auth = await requireUser();
  if ('response' in auth) return auth.response;
  const parsed = await parseJson(request, accountUpdateSchema);
  if ('response' in parsed) return parsed.response;
  const access = await accountAccess(auth.supabase, accountId, { write: true });
  if (!access.ok) return jsonError(access.status, access.code, access.message);
  const d = parsed.data;
  const patch: Record<string, unknown> = {};
  if (d.municipalityName !== undefined) patch.municipality_name = d.municipalityName;
  if (d.accountHolder !== undefined) patch.account_holder = d.accountHolder;
  if (d.serviceAddress !== undefined) patch.service_address = d.serviceAddress;
  if (d.services !== undefined) patch.services = d.services;
  if (d.responsibility !== undefined) patch.responsibility = d.responsibility;
  if (d.balanceTolerance !== undefined) patch.balance_tolerance = d.balanceTolerance;
  if (d.consumptionTolerancePct !== undefined)
    patch.consumption_tolerance_pct = d.consumptionTolerancePct;
  if (d.highUsageRatio !== undefined) patch.high_usage_ratio = d.highUsageRatio;
  if (d.paymentLagDays !== undefined) patch.payment_lag_days = d.paymentLagDays;
  if (d.statementSenderDomains !== undefined)
    patch.statement_sender_domains = [...new Set(d.statementSenderDomains)];
  if (d.active !== undefined) patch.active = d.active;
  if (Object.keys(patch).length === 0)
    return jsonError(400, 'nothing_to_update', 'No changes were sent.');
  const { error } = await auth.supabase
    .from('municipal_accounts')
    .update(patch)
    .eq('id', accountId);
  if (error)
    return serverError(
      'account_update_failed',
      'Could not update the account.',
      'municipal_accounts.update',
      error,
    );
  return NextResponse.json({ ok: true });
}
