import { NextResponse, type NextRequest } from 'next/server';
import { apiError } from '@/lib/occupancy';
import { UUID_RE, requireImportAccess } from '@/lib/rentalScheduleImport/http';

type RouteParams = { params: Promise<{ orgId: string; importId: string }> };

/** GET /api/v1/organizations/:orgId/rental-schedule-imports/:importId -- the staged import with
 *  every source record, its displayed and recalculated figures, issues and (after commit) outcome. */
export async function GET(_request: NextRequest, { params }: RouteParams) {
  const { orgId, importId } = await params;
  const ctx = await requireImportAccess(orgId);
  if ('response' in ctx) return ctx.response;
  if (!UUID_RE.test(importId)) return apiError(404, 'not_found', 'Import not found.');
  const { data: imp } = await ctx.supabase
    .from('rental_schedule_imports')
    .select('*')
    .eq('id', importId)
    .eq('org_id', orgId)
    .maybeSingle();
  if (!imp) return apiError(404, 'not_found', 'Import not found.');
  const { data: rows, error } = await ctx.supabase
    .from('rental_schedule_import_rows')
    .select('*')
    .eq('import_id', importId)
    .order('source_row', { ascending: true });
  if (error) return apiError(500, 'import_rows_fetch_failed', 'Could not load the imported rows.');
  return NextResponse.json({ import: imp, rows: rows ?? [] });
}
