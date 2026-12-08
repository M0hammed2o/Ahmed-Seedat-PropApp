import { NextResponse, type NextRequest } from 'next/server';
import { parseJson } from '@/lib/smartUtility/http';
import { requireCemeteryApi, UUID, cemeteryNotFound } from '@/lib/cemetery/http';
import { cemeteryDbError } from '@/lib/cemetery/errors';
import { mapSettingsSchema } from '@/lib/cemetery/locations';

type RouteParams = { params: Promise<{ id: string }> };

/** PUT /api/v1/cemetery/cemeteries/:id/map — map centre, radius (for the coordinate sanity check) and the public
 * entrance point used for visitor directions (manager+). */
export async function PUT(request: NextRequest, { params }: RouteParams) {
  const auth = await requireCemeteryApi('manage');
  if ('response' in auth) return auth.response;
  const { id } = await params;
  if (!UUID.test(id)) return cemeteryNotFound('Cemetery');
  const parsed = await parseJson(request, mapSettingsSchema);
  if ('response' in parsed) return parsed.response;
  const d = parsed.data;
  const { error } = await auth.supabase.rpc('cemetery_set_map_settings', {
    p_cemetery_id: id,
    p_center_lat: d.centerLat,
    p_center_lng: d.centerLng,
    p_radius_m: d.radiusM,
    p_entrance_lat: d.entranceLat,
    p_entrance_lng: d.entranceLng,
  });
  if (error) return cemeteryDbError(error, 'Could not save the map settings.', 'cemeteries.map');
  return NextResponse.json({ saved: true });
}
