import { NextResponse } from 'next/server';
import { requireCemeteryApi } from '@/lib/cemetery/http';
import { cemeteryDbError, registerCemeteryErrorCodes } from '@/lib/cemetery/errors';

registerCemeteryErrorCodes({ cemetery_public_not_configured: 404 });

/** POST /api/v1/cemetery/public-settings/rotate-key — replace the website key; the old one stops working at once
 * (manager+; audited). */
export async function POST() {
  const auth = await requireCemeteryApi('manage');
  if ('response' in auth) return auth.response;
  const { data, error } = await auth.supabase.rpc('cemetery_rotate_public_key', {
    p_org_id: auth.ctx.orgId,
  });
  if (error)
    return cemeteryDbError(error, 'Could not replace the website key.', 'public_settings.rotate');
  return NextResponse.json({ publicKey: data });
}
