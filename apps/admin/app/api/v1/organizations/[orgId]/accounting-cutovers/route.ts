import { NextResponse, type NextRequest } from 'next/server';
import { apiError, rpcErrorResponse } from '@/lib/occupancy';
import { cutoverCreateSchema } from '@/lib/accountingCutover';
import { requireCutoverAccess } from '@/lib/accountingCutoverHttp';

type RouteParams = { params: Promise<{ orgId: string }> };

/** GET /api/v1/organizations/:orgId/accounting-cutovers -- cutover batches, newest first. */
export async function GET(_request: NextRequest, { params }: RouteParams) {
  const { orgId } = await params;
  const ctx = await requireCutoverAccess(orgId);
  if ('response' in ctx) return ctx.response;
  const { data, error } = await ctx.supabase
    .from('accounting_cutovers')
    .select(
      'id, cutover_date, label, status, source_description, import_id, prepared_at, approved_at, posted_at, reversed_at',
    )
    .eq('org_id', orgId)
    .order('created_at', { ascending: false })
    .limit(100);
  if (error) return apiError(500, 'cutovers_fetch_failed', 'Could not load opening balances.');
  return NextResponse.json({ cutovers: data ?? [] });
}

/** POST /api/v1/organizations/:orgId/accounting-cutovers -- starts a DRAFT cutover at an agreed
 *  date (TD-100, migration 239). Nothing is posted until it is approved and posted. */
export async function POST(request: NextRequest, { params }: RouteParams) {
  const { orgId } = await params;
  const ctx = await requireCutoverAccess(orgId);
  if ('response' in ctx) return ctx.response;
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return apiError(400, 'invalid_json', 'Request body must be valid JSON.');
  }
  const parsed = cutoverCreateSchema.safeParse(body);
  if (!parsed.success)
    return apiError(
      400,
      'validation_failed',
      'Check the highlighted fields.',
      parsed.error.flatten().fieldErrors,
    );
  const { data, error } = await ctx.supabase.rpc('create_accounting_cutover', {
    p_org_id: orgId,
    p_cutover_date: parsed.data.cutoverDate,
    p_label: parsed.data.label,
    p_source_description: parsed.data.sourceDescription ?? null,
    p_source_reference: parsed.data.sourceReference ?? null,
    p_import_id: parsed.data.importId ?? null,
  });
  if (error)
    return rpcErrorResponse(error, 'Could not start the cutover.', 'accounting-cutovers.create');
  return NextResponse.json({ cutoverId: data }, { status: 201 });
}
