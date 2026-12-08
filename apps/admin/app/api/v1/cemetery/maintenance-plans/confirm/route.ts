import { NextResponse, type NextRequest } from 'next/server';
import { parseJson } from '@/lib/smartUtility/http';
import { requireCemeteryApi } from '@/lib/cemetery/http';
import { cemeteryDbError } from '@/lib/cemetery/errors';
import { confirmPlansSchema } from '@/lib/cemetery/collections';

/** POST /api/v1/cemetery/maintenance-plans/confirm — confirm the responsible account of pending plans (manager+,
 * note required). Plans whose plot changed hands since enrolment are skipped, not confirmed. */
export async function POST(request: NextRequest) {
  const auth = await requireCemeteryApi('manage');
  if ('response' in auth) return auth.response;
  const parsed = await parseJson(request, confirmPlansSchema);
  if ('response' in parsed) return parsed.response;
  const { data, error } = await auth.supabase.rpc('cemetery_confirm_maintenance_plans', {
    p_plan_ids: parsed.data.planIds,
    p_note: parsed.data.note,
  });
  if (error) return cemeteryDbError(error, 'Could not confirm the plans.', 'maintenance.confirm');
  return NextResponse.json({ result: data });
}
