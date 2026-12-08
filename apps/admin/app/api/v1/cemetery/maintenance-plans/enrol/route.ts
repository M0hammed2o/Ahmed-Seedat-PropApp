import { NextResponse, type NextRequest } from 'next/server';
import { parseJson } from '@/lib/smartUtility/http';
import { requireCemeteryApi } from '@/lib/cemetery/http';
import { cemeteryDbError } from '@/lib/cemetery/errors';
import { enrolSchema } from '@/lib/cemetery/collections';

/** POST /api/v1/cemetery/maintenance-plans/enrol — propose one pending maintenance plan per sold plot of a cemetery
 * (manager+). `dryRun` (default true) only reports what would happen. Nothing is billed until the payer is confirmed. */
export async function POST(request: NextRequest) {
  const auth = await requireCemeteryApi('manage');
  if ('response' in auth) return auth.response;
  const parsed = await parseJson(request, enrolSchema);
  if ('response' in parsed) return parsed.response;
  const d = parsed.data;
  const { data, error } = await auth.supabase.rpc('cemetery_enrol_maintenance', {
    p_cemetery_id: d.cemeteryId,
    p_amount: d.amount,
    p_start_date: d.startDate,
    p_description: d.description,
    p_dry_run: d.dryRun,
  });
  if (error) return cemeteryDbError(error, 'Could not enrol the plots.', 'maintenance.enrol');
  return NextResponse.json({ summary: data });
}
