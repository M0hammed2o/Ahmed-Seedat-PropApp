import { NextResponse, type NextRequest } from 'next/server';
import { apiError, rpcErrorResponse } from '@/lib/occupancy';
import { cutoverLinesSchema } from '@/lib/accountingCutover';
import { requireCutoverAccess } from '@/lib/accountingCutoverHttp';
import { UUID_RE } from '@/lib/rentalScheduleImport/http';

type RouteParams = { params: Promise<{ orgId: string; cutoverId: string }> };

/** GET .../accounting-cutovers/:cutoverId -- the batch, its lines and the reconciliation preview. */
export async function GET(_request: NextRequest, { params }: RouteParams) {
  const { orgId, cutoverId } = await params;
  const ctx = await requireCutoverAccess(orgId);
  if ('response' in ctx) return ctx.response;
  if (!UUID_RE.test(cutoverId)) return apiError(404, 'not_found', 'Cutover not found.');
  const [{ data: cutover }, { data: lines }, preview] = await Promise.all([
    ctx.supabase
      .from('accounting_cutovers')
      .select('*')
      .eq('id', cutoverId)
      .eq('org_id', orgId)
      .maybeSingle(),
    ctx.supabase
      .from('accounting_cutover_lines')
      .select('*')
      .eq('cutover_id', cutoverId)
      .order('line_no'),
    ctx.supabase.rpc('accounting_cutover_preview', { p_cutover_id: cutoverId }),
  ]);
  if (!cutover) return apiError(404, 'not_found', 'Cutover not found.');
  if (preview.error)
    return rpcErrorResponse(
      preview.error,
      'Could not build the preview.',
      'accounting-cutovers.preview',
    );
  return NextResponse.json({ cutover, lines: lines ?? [], preview: preview.data });
}

/** PUT .../accounting-cutovers/:cutoverId -- replaces the lines of a DRAFT cutover. */
export async function PUT(request: NextRequest, { params }: RouteParams) {
  const { orgId, cutoverId } = await params;
  const ctx = await requireCutoverAccess(orgId);
  if ('response' in ctx) return ctx.response;
  if (!UUID_RE.test(cutoverId)) return apiError(404, 'not_found', 'Cutover not found.');
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return apiError(400, 'invalid_json', 'Request body must be valid JSON.');
  }
  const parsed = cutoverLinesSchema.safeParse(body);
  if (!parsed.success)
    return apiError(
      400,
      'validation_failed',
      'Check the lines.',
      parsed.error.flatten().fieldErrors,
    );
  const { data: owned } = await ctx.supabase
    .from('accounting_cutovers')
    .select('id')
    .eq('id', cutoverId)
    .eq('org_id', orgId)
    .maybeSingle();
  if (!owned) return apiError(404, 'not_found', 'Cutover not found.');
  const { data, error } = await ctx.supabase.rpc('set_accounting_cutover_lines', {
    p_cutover_id: cutoverId,
    p_lines: parsed.data.lines,
  });
  if (error)
    return rpcErrorResponse(error, 'Could not save the lines.', 'accounting-cutovers.lines');
  return NextResponse.json({ lines: data });
}
