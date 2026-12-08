import { NextResponse, type NextRequest } from 'next/server';
import { parseJson } from '@/lib/smartUtility/http';
import { requireCemeteryApi, cemeteryNotFound, UUID } from '@/lib/cemetery/http';
import { cemeteryDbError } from '@/lib/cemetery/errors';
import { designationSchema } from '@/lib/cemetery/collections';

type RouteParams = { params: Promise<{ id: string }> };

/** POST /api/v1/cemetery/sites/:id/designation — designate a plot internal (park-maintained) or exempt, or end its
 * designation with kind null (manager+, reason required). A designated plot is never customer-billed. */
export async function POST(request: NextRequest, { params }: RouteParams) {
  const { id } = await params;
  if (!UUID.test(id)) return cemeteryNotFound('Grave site');
  const auth = await requireCemeteryApi('manage');
  if ('response' in auth) return auth.response;
  const parsed = await parseJson(request, designationSchema);
  if ('response' in parsed) return parsed.response;
  const { error } = await auth.supabase.rpc('cemetery_set_plot_designation', {
    p_site_id: id,
    p_kind: parsed.data.kind,
    p_reason: parsed.data.reason,
  });
  if (error)
    return cemeteryDbError(error, 'Could not save the designation.', 'maintenance.designation');
  return NextResponse.json({ ok: true });
}
