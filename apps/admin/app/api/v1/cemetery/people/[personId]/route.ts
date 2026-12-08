import { NextResponse, type NextRequest } from 'next/server';
import { parseJson } from '@/lib/smartUtility/http';
import { requireCemeteryApi, cemeteryNotFound, UUID } from '@/lib/cemetery/http';
import { cemeteryDbError } from '@/lib/cemetery/errors';
import { personRow, personUpdateSchema } from '@/lib/cemetery/customers';

type RouteParams = { params: Promise<{ personId: string }> };

/** PATCH /api/v1/cemetery/people/:personId — edit or archive / restore a family member (manager+). People are never
 * deleted: their consent records and history stay linked. */
export async function PATCH(request: NextRequest, { params }: RouteParams) {
  const { personId } = await params;
  if (!UUID.test(personId)) return cemeteryNotFound('Person');
  const auth = await requireCemeteryApi('manage');
  if ('response' in auth) return auth.response;
  const parsed = await parseJson(request, personUpdateSchema);
  if ('response' in parsed) return parsed.response;
  const { archived, ...fields } = parsed.data;
  const row = personRow(fields);
  if (archived !== undefined) row.archived_at = archived ? new Date().toISOString() : null;
  if (Object.keys(row).length === 0) return cemeteryNotFound('Change');
  const { data, error } = await auth.supabase
    .from('cemetery_people')
    .update(row)
    .eq('id', personId)
    .select('id')
    .maybeSingle();
  if (error) return cemeteryDbError(error, 'Could not update the person.', 'people.update');
  if (!data) return cemeteryNotFound('Person');
  return NextResponse.json({ person: data });
}
