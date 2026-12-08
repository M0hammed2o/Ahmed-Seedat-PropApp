import { NextResponse, type NextRequest } from 'next/server';
import { z } from 'zod';
import { parseJson } from '@/lib/smartUtility/http';
import { requireCemeteryApi, UUID, cemeteryNotFound } from '@/lib/cemetery/http';
import { cemeteryDbError } from '@/lib/cemetery/errors';

const schema = z.object({ publish: z.boolean() });

type RouteParams = { params: Promise<{ id: string }> };

/** PUT /api/v1/cemetery/cemeteries/:id/location-publishing — show verified grave locations to their holders in the
 * customer portal, or stop (signed-in manager; migration 215). Unverified locations are never shown. */
export async function PUT(request: NextRequest, { params }: RouteParams) {
  const auth = await requireCemeteryApi('manage');
  if ('response' in auth) return auth.response;
  const { id } = await params;
  if (!UUID.test(id)) return cemeteryNotFound('Cemetery');
  const parsed = await parseJson(request, schema);
  if ('response' in parsed) return parsed.response;
  const { error } = await auth.supabase.rpc('cemetery_set_location_publishing', {
    p_cemetery_id: id,
    p_publish: parsed.data.publish,
  });
  if (error)
    return cemeteryDbError(error, 'The setting was not saved.', 'cemeteries.location_publishing');
  return NextResponse.json({ ok: true });
}
