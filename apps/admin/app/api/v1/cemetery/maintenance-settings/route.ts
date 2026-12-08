import { NextResponse, type NextRequest } from 'next/server';
import { parseJson } from '@/lib/smartUtility/http';
import { requireCemeteryApi } from '@/lib/cemetery/http';
import { cemeteryDbError } from '@/lib/cemetery/errors';
import { maintenanceStandardSchema } from '@/lib/cemetery/collections';

/** POST /api/v1/cemetery/maintenance-settings — set a cemetery's standard monthly maintenance amount, used to value
 * every register category in reports (manager+). It does not bill anyone. */
export async function POST(request: NextRequest) {
  const auth = await requireCemeteryApi('manage');
  if ('response' in auth) return auth.response;
  const parsed = await parseJson(request, maintenanceStandardSchema);
  if ('response' in parsed) return parsed.response;
  const { error } = await auth.supabase.rpc('cemetery_set_maintenance_standard', {
    p_cemetery_id: parsed.data.cemeteryId,
    p_amount: parsed.data.amount,
  });
  if (error)
    return cemeteryDbError(error, 'Could not save the standard amount.', 'maintenance.standard');
  return NextResponse.json({ ok: true });
}
