import { NextResponse, type NextRequest } from 'next/server';
import { parseJson, jsonError } from '@/lib/smartUtility/http';
import { requireCemeteryApi } from '@/lib/cemetery/http';
import { cemeteryDbError } from '@/lib/cemetery/errors';
import { resourceSchema } from '@/lib/cemetery/scheduling';

/** POST /api/v1/cemetery/resources — add a crew, equipment item or venue that bookings can reserve (manager+). */
export async function POST(request: NextRequest) {
  const auth = await requireCemeteryApi('manage');
  if ('response' in auth) return auth.response;
  const parsed = await parseJson(request, resourceSchema);
  if ('response' in parsed) return parsed.response;
  const d = parsed.data;
  const { data, error } = await auth.supabase
    .from('cemetery_resources')
    .insert({ org_id: auth.ctx.orgId, cemetery_id: d.cemeteryId, name: d.name, kind: d.kind })
    .select('id')
    .single();
  if (error) {
    if (error.code === '23505')
      return jsonError(409, 'duplicate_name', 'That name is already used.');
    if (error.code === '23503') return jsonError(404, 'not_found', 'Cemetery not found.');
    return cemeteryDbError(error, 'Could not add the resource.', 'resources.create');
  }
  return NextResponse.json({ resource: data }, { status: 201 });
}
