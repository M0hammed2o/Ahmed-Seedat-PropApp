import { NextResponse, type NextRequest } from 'next/server';
import { apiError, rpcErrorResponse } from '@/lib/occupancy';
import { UUID_RE, requireImportAccess } from '@/lib/rentalScheduleImport/http';

type RouteParams = { params: Promise<{ orgId: string; importId: string }> };

/** POST .../rental-schedule-imports/:importId/revert -- compensating operation: removes what the
 *  commit created (unconfirmed occupancies, unused units and tenants; archives empty properties) and
 *  keeps anything confirmed or used since (revert_rental_schedule_import, migration 234). */
export async function POST(_request: NextRequest, { params }: RouteParams) {
  const { orgId, importId } = await params;
  const ctx = await requireImportAccess(orgId);
  if ('response' in ctx) return ctx.response;
  if (!UUID_RE.test(importId)) return apiError(404, 'not_found', 'Import not found.');
  const { data: imp } = await ctx.supabase
    .from('rental_schedule_imports')
    .select('id')
    .eq('id', importId)
    .eq('org_id', orgId)
    .maybeSingle();
  if (!imp) return apiError(404, 'not_found', 'Import not found.');
  const { data, error } = await ctx.supabase.rpc('revert_rental_schedule_import', {
    p_import_id: importId,
  });
  if (error)
    return rpcErrorResponse(
      error,
      'Could not revert this import; nothing was changed.',
      'rental-schedule-imports.revert',
    );
  return NextResponse.json({ result: data });
}
