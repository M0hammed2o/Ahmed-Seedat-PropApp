import { NextResponse, type NextRequest } from 'next/server';
import {
  canWriteUtilities,
  forbidden,
  jsonError,
  loadReadableProperty,
  notFound,
  parseJson,
  requireUser,
  serverError,
  utilitiesDisabled,
} from '@/lib/smartUtility/http';
import { ACCOUNT_COLUMNS, maskAccount } from '@/lib/municipal/access';
import { accountCreateSchema } from '@/lib/municipal/schemas';

type RouteParams = { params: Promise<{ id: string }> };

/** GET — municipal accounts of a property (RLS-scoped), with latest confirmed balance and open findings. */
export async function GET(_request: NextRequest, { params }: RouteParams) {
  const { id } = await params;
  const auth = await requireUser();
  if ('response' in auth) return auth.response;
  const property = await loadReadableProperty(auth.supabase, id);
  if (!property) return notFound();
  if (!property.utilities_enabled) return utilitiesDisabled();
  const { data: accounts, error } = await auth.supabase
    .from('municipal_accounts')
    .select(ACCOUNT_COLUMNS)
    .eq('property_id', id)
    .order('created_at');
  if (error)
    return serverError(
      'accounts_failed',
      'Could not load municipal accounts.',
      'municipal_accounts.list',
      error,
    );
  const ids = (accounts ?? []).map((a) => a.id as string);
  const [{ data: stmts }, { data: findings }] = await Promise.all([
    ids.length
      ? auth.supabase
          .from('municipal_statements')
          .select('account_id, period_end, closing_balance, status')
          .in('account_id', ids)
          .in('status', ['confirmed', 'needs_review'])
          .order('period_end', { ascending: false })
      : Promise.resolve({
          data: [] as {
            account_id: string;
            period_end: string | null;
            closing_balance: string | null;
            status: string;
          }[],
        }),
    ids.length
      ? auth.supabase
          .from('municipal_findings')
          .select('account_id, classification, amount, status')
          .in('account_id', ids)
          .in('status', ['open', 'investigating', 'disputed'])
      : Promise.resolve({
          data: [] as {
            account_id: string;
            classification: string;
            amount: string | null;
            status: string;
          }[],
        }),
  ]);
  return NextResponse.json({
    canManage: await canWriteUtilities(auth.supabase, property.org_id, property.id),
    accounts: (accounts ?? []).map((a) => {
      const latest = (stmts ?? []).find((s) => s.account_id === a.id && s.status === 'confirmed');
      const open = (findings ?? []).filter((f) => f.account_id === a.id);
      return {
        ...a,
        accountNumberMasked: maskAccount(a.account_number_last4 as string),
        latestConfirmed: latest
          ? { periodEnd: latest.period_end, closingBalance: latest.closing_balance }
          : null,
        awaitingReview: (stmts ?? []).filter(
          (s) => s.account_id === a.id && s.status === 'needs_review',
        ).length,
        openFindings: open.length,
      };
    }),
  });
}

/** POST — add a municipal account to the property (utility writers only; RLS enforces it too). */
export async function POST(request: NextRequest, { params }: RouteParams) {
  const { id } = await params;
  const auth = await requireUser();
  if ('response' in auth) return auth.response;
  const parsed = await parseJson(request, accountCreateSchema);
  if ('response' in parsed) return parsed.response;
  const property = await loadReadableProperty(auth.supabase, id);
  if (!property) return notFound();
  if (!property.utilities_enabled) return utilitiesDisabled();
  if (!(await canWriteUtilities(auth.supabase, property.org_id, property.id))) return forbidden();
  const d = parsed.data;
  const { data, error } = await auth.supabase
    .from('municipal_accounts')
    .insert({
      org_id: property.org_id,
      property_id: property.id,
      municipality_code: d.municipalityCode,
      municipality_name: d.municipalityName ?? null,
      account_number: d.accountNumber,
      account_holder: d.accountHolder ?? null,
      service_address: d.serviceAddress ?? property.full_address ?? null,
      services: d.services,
      responsibility: d.responsibility,
      created_by: auth.user.id,
    })
    .select('id')
    .single();
  if (error) {
    if (error.code === '23505')
      return jsonError(
        409,
        'duplicate_account',
        'This municipal account is already registered in your organisation.',
      );
    return serverError(
      'account_create_failed',
      'Could not add the municipal account.',
      'municipal_accounts.insert',
      error,
    );
  }
  return NextResponse.json({ id: data.id }, { status: 201 });
}
