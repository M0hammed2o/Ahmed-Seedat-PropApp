import { NextResponse } from 'next/server';
import { requireUser, serverError } from '@/lib/smartUtility/http';
import { ACCOUNT_COLUMNS, maskAccount } from '@/lib/municipal/access';

/**
 * GET /api/v1/utilities/municipal — portfolio view of municipal accounts the caller can read (RLS):
 * latest confirmed balance, statements awaiting review, open findings by classification and open
 * disputes. Confirmed credit and estimates are reported separately and never added together.
 */
export async function GET() {
  const auth = await requireUser();
  if ('response' in auth) return auth.response;
  const sb = auth.supabase;
  const { data: accounts, error } = await sb
    .from('municipal_accounts')
    .select(
      `${ACCOUNT_COLUMNS}, properties(nickname, full_address, organizations(utilities_enabled))`,
    )
    .eq('active', true)
    .limit(500);
  if (error)
    return serverError(
      'portfolio_failed',
      'Could not load municipal accounts.',
      'municipal.portfolio',
      error,
    );
  const visible = (accounts ?? []).filter(
    (a) =>
      (
        a as unknown as {
          properties: { organizations: { utilities_enabled?: boolean } | null } | null;
        }
      ).properties?.organizations?.utilities_enabled === true,
  );
  const ids = visible.map((a) => a.id as string);
  if (ids.length === 0) return NextResponse.json({ accounts: [], totals: null });
  const [{ data: stmts }, { data: findings }, { data: disputes }] = await Promise.all([
    sb
      .from('municipal_statements')
      .select('account_id, period_end, closing_balance, status')
      .in('account_id', ids)
      .in('status', ['confirmed', 'needs_review'])
      .order('period_end', { ascending: false }),
    sb
      .from('municipal_findings')
      .select('account_id, classification, certainty, amount, status')
      .in('account_id', ids)
      .in('status', ['open', 'investigating', 'disputed']),
    sb
      .from('municipal_disputes')
      .select('account_id, status')
      .in('account_id', ids)
      .in('status', ['approved', 'submitted', 'acknowledged']),
  ]);
  const cents = (v: unknown) => Math.round(Number(v ?? 0) * 100);
  const totals = {
    confirmedCreditCents: 0,
    unappliedPaymentCents: 0,
    estimatedOverchargeCents: 0,
    refundDueCents: 0,
    suspectedErrors: 0,
    awaitingReview: 0,
    openDisputes: 0,
  };
  const rows = visible.map((a) => {
    const prop = (
      a as unknown as {
        properties: { nickname: string | null; full_address: string | null } | null;
      }
    ).properties;
    const latest = (stmts ?? []).find((s) => s.account_id === a.id && s.status === 'confirmed');
    const open = (findings ?? []).filter((f) => f.account_id === a.id);
    const sum = (cls: string) =>
      open.filter((f) => f.classification === cls).reduce((t, f) => t + cents(f.amount), 0);
    const row = {
      id: a.id,
      propertyId: a.property_id,
      propertyName: prop?.nickname ?? prop?.full_address ?? 'Property',
      municipality: a.municipality_name ?? a.municipality_code,
      accountNumberMasked: maskAccount(a.account_number_last4 as string),
      services: a.services,
      latestPeriodEnd: latest?.period_end ?? null,
      latestClosingBalance: latest?.closing_balance ?? null,
      awaitingReview: (stmts ?? []).filter(
        (s) => s.account_id === a.id && s.status === 'needs_review',
      ).length,
      confirmedCreditCents: sum('confirmed_credit'),
      unappliedPaymentCents: sum('unapplied_payment'),
      estimatedOverchargeCents: sum('estimated_overcharge'),
      refundDueCents: sum('refund_due'),
      suspectedErrors: open.filter((f) => f.classification === 'suspected_error').length,
      openFindings: open.length,
      openDisputes: (disputes ?? []).filter((d) => d.account_id === a.id).length,
    };
    totals.confirmedCreditCents += row.confirmedCreditCents;
    totals.unappliedPaymentCents += row.unappliedPaymentCents;
    totals.estimatedOverchargeCents += row.estimatedOverchargeCents;
    totals.refundDueCents += row.refundDueCents;
    totals.suspectedErrors += row.suspectedErrors;
    totals.awaitingReview += row.awaitingReview;
    totals.openDisputes += row.openDisputes;
    return row;
  });
  return NextResponse.json({ accounts: rows, totals });
}
