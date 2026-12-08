import { NextResponse, type NextRequest } from 'next/server';
import { parseJson } from '@/lib/smartUtility/http';
import { requireCemeteryApi, cemeteryNotFound, UUID } from '@/lib/cemetery/http';
import { cemeteryDbError } from '@/lib/cemetery/errors';
import { setPayerSchema } from '@/lib/cemetery/collections';

type RouteParams = { params: Promise<{ id: string }> };

/** POST /api/v1/cemetery/maintenance-plans/:id/payer — confirm who pays for a plot from now on: the current rights
 * holder or another customer on record who agreed to pay (manager+, note required). */
export async function POST(request: NextRequest, { params }: RouteParams) {
  const { id } = await params;
  if (!UUID.test(id)) return cemeteryNotFound('Maintenance plan');
  const auth = await requireCemeteryApi('manage');
  if ('response' in auth) return auth.response;
  const parsed = await parseJson(request, setPayerSchema);
  if ('response' in parsed) return parsed.response;
  const { error } = await auth.supabase.rpc('cemetery_set_maintenance_payer', {
    p_plan_id: id,
    p_purchaser_id: parsed.data.purchaserId,
    p_note: parsed.data.note,
  });
  if (error) return cemeteryDbError(error, 'Could not set the payer.', 'maintenance.payer');
  return NextResponse.json({ ok: true });
}
