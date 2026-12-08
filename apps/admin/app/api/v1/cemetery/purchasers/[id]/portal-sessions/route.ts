import { NextResponse } from 'next/server';
import { requireCemeteryApi, UUID, cemeteryNotFound } from '@/lib/cemetery/http';
import { cemeteryDbError } from '@/lib/cemetery/errors';

type RouteParams = { params: Promise<{ id: string }> };

/** DELETE /api/v1/cemetery/purchasers/:id/portal-sessions — sign a rights holder out of the portal everywhere
 * (manager+; audited). Use after a lost phone or a change of contact details. */
export async function DELETE(_request: Request, { params }: RouteParams) {
  const auth = await requireCemeteryApi('manage');
  if ('response' in auth) return auth.response;
  const { id } = await params;
  if (!UUID.test(id)) return cemeteryNotFound('Rights holder');
  const { data, error } = await auth.supabase.rpc('cemetery_portal_revoke_sessions', {
    p_purchaser_id: id,
  });
  if (error) return cemeteryDbError(error, 'Could not sign the holder out.', 'portal.revoke');
  return NextResponse.json({ revoked: data });
}
