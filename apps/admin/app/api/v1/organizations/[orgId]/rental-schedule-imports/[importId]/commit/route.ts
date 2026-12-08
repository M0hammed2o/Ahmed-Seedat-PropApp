import { NextResponse, type NextRequest } from 'next/server';
import { apiError, rpcErrorResponse } from '@/lib/occupancy';
import { UUID_RE, commitPlanSchema, requireImportAccess } from '@/lib/rentalScheduleImport/http';

type RouteParams = { params: Promise<{ orgId: string; importId: string }> };

/**
 * POST /api/v1/organizations/:orgId/rental-schedule-imports/:importId/commit  { plan }
 *
 * One database transaction (commit_rental_schedule_import, migration 234): creates or links the
 * properties named in the plan, then units, tenants and occupancies AWAITING VERIFICATION. It never
 * creates a lease, rent schedule, invoice, payment, ledger entry or message. Any error rolls the
 * whole commit back.
 */
export async function POST(request: NextRequest, { params }: RouteParams) {
  const { orgId, importId } = await params;
  const ctx = await requireImportAccess(orgId);
  if ('response' in ctx) return ctx.response;
  if (!UUID_RE.test(importId)) return apiError(404, 'not_found', 'Import not found.');
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return apiError(400, 'invalid_json', 'Send a JSON body.');
  }
  const parsed = commitPlanSchema.safeParse((body as { plan?: unknown })?.plan);
  if (!parsed.success) {
    return apiError(
      422,
      'invalid_plan',
      parsed.error.issues[0]?.message ?? 'Check the import plan.',
      parsed.error.issues,
    );
  }
  const { data: imp } = await ctx.supabase
    .from('rental_schedule_imports')
    .select('id')
    .eq('id', importId)
    .eq('org_id', orgId)
    .maybeSingle();
  if (!imp) return apiError(404, 'not_found', 'Import not found.');
  const { data, error } = await ctx.supabase.rpc('commit_rental_schedule_import', {
    p_import_id: importId,
    p_plan: parsed.data,
  });
  if (error)
    return rpcErrorResponse(
      error,
      'Could not commit this import; nothing was changed.',
      'rental-schedule-imports.commit',
    );
  return NextResponse.json({ result: data });
}
