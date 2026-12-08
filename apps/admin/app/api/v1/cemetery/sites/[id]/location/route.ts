import { NextResponse, type NextRequest } from 'next/server';
import { parseJson } from '@/lib/smartUtility/http';
import { requireCemeteryApi, UUID, cemeteryNotFound } from '@/lib/cemetery/http';
import { cemeteryDbError } from '@/lib/cemetery/errors';
import { siteLocationSchema } from '@/lib/cemetery/locations';

type RouteParams = { params: Promise<{ id: string }> };

/** PUT /api/v1/cemetery/sites/:id/location — record a grave's coordinates with their source and accuracy (manager+).
 * The database refuses a point outside the cemetery's configured radius (swapped or mistyped values); audited. */
export async function PUT(request: NextRequest, { params }: RouteParams) {
  const auth = await requireCemeteryApi('manage');
  if ('response' in auth) return auth.response;
  const { id } = await params;
  if (!UUID.test(id)) return cemeteryNotFound('Grave site');
  const parsed = await parseJson(request, siteLocationSchema);
  if ('response' in parsed) return parsed.response;
  const d = parsed.data;
  const { error } = await auth.supabase.rpc('cemetery_set_site_location', {
    p_site_id: id,
    p_latitude: d.latitude,
    p_longitude: d.longitude,
    p_source: d.source,
    p_accuracy_m: d.accuracyM ?? null,
  });
  if (error) return cemeteryDbError(error, 'Could not save the location.', 'sites.location');
  return NextResponse.json({ saved: true });
}
