import { NextResponse, type NextRequest } from 'next/server';
import { parseJson } from '@/lib/smartUtility/http';
import { requireCemeteryApi } from '@/lib/cemetery/http';
import { cemeteryDbError, registerCemeteryErrorCodes } from '@/lib/cemetery/errors';
import { publicSettingsPayload, publicSettingsSchema } from '@/lib/cemetery/publicSite';

registerCemeteryErrorCodes({
  cemetery_invalid_settings: 400,
  cemetery_public_not_configured: 404,
});

/** GET /api/v1/cemetery/public-settings — the organisation's website and portal switches (accountant+ can read). */
export async function GET() {
  const auth = await requireCemeteryApi('read');
  if ('response' in auth) return auth.response;
  const { data, error } = await auth.supabase
    .from('cemetery_public_settings')
    .select('*')
    .eq('org_id', auth.ctx.orgId)
    .maybeSingle();
  if (error)
    return cemeteryDbError(error, 'Could not load the website settings.', 'public_settings.get');
  return NextResponse.json({ settings: data });
}

/** PUT /api/v1/cemetery/public-settings — save them (manager+; audited). Everything defaults to off. */
export async function PUT(request: NextRequest) {
  const auth = await requireCemeteryApi('manage');
  if ('response' in auth) return auth.response;
  const parsed = await parseJson(request, publicSettingsSchema);
  if ('response' in parsed) return parsed.response;
  const { data, error } = await auth.supabase.rpc('cemetery_save_public_settings', {
    p_org_id: auth.ctx.orgId,
    p_settings: publicSettingsPayload(parsed.data),
  });
  if (error)
    return cemeteryDbError(error, 'Could not save the website settings.', 'public_settings.put');
  return NextResponse.json({ settings: data });
}
