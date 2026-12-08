import { NextResponse, type NextRequest } from 'next/server';
import { parseJson } from '@/lib/smartUtility/http';
import { requireCemeteryApi, cemeteryNotFound, UUID } from '@/lib/cemetery/http';
import { cemeteryDbError } from '@/lib/cemetery/errors';
import { personRow, personSchema } from '@/lib/cemetery/customers';

type RouteParams = { params: Promise<{ id: string }> };

/** POST /api/v1/cemetery/purchasers/:id/people — add a family member, beneficiary, authorised representative or next
 * of kin to a rights holder (manager+). */
export async function POST(request: NextRequest, { params }: RouteParams) {
  const { id } = await params;
  if (!UUID.test(id)) return cemeteryNotFound('Rights holder');
  const auth = await requireCemeteryApi('manage');
  if ('response' in auth) return auth.response;
  const parsed = await parseJson(request, personSchema);
  if ('response' in parsed) return parsed.response;
  const { data, error } = await auth.supabase
    .from('cemetery_people')
    .insert({
      org_id: auth.ctx.orgId,
      purchaser_id: id,
      ...personRow(parsed.data),
      created_by: auth.user.id,
    })
    .select('id')
    .single();
  if (error) {
    if (error.code === '23503') return cemeteryNotFound('Rights holder');
    return cemeteryDbError(error, 'Could not add the person.', 'people.create');
  }
  return NextResponse.json({ person: data }, { status: 201 });
}
