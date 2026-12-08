import { NextResponse, type NextRequest } from 'next/server';
import { parseJson } from '@/lib/smartUtility/http';
import { requireCemeteryApi } from '@/lib/cemetery/http';
import { cemeteryDbError } from '@/lib/cemetery/errors';
import { loadPricingSettings, pricingSettingsSchema } from '@/lib/cemetery/pricing';

/** GET /api/v1/cemetery/pricing/settings — the organisation's VAT treatment (accountant+). No row = not registered. */
export async function GET() {
  const auth = await requireCemeteryApi('read');
  if ('response' in auth) return auth.response;
  const settings = await loadPricingSettings(auth.supabase, auth.ctx.orgId);
  return NextResponse.json({ settings });
}

/** PUT /api/v1/cemetery/pricing/settings — set the VAT treatment (manager+). Active price books keep the treatment
 * frozen when they were activated; only drafts and books activated later use the new settings. */
export async function PUT(request: NextRequest) {
  const auth = await requireCemeteryApi('manage');
  if ('response' in auth) return auth.response;
  const parsed = await parseJson(request, pricingSettingsSchema);
  if ('response' in parsed) return parsed.response;
  const d = parsed.data;
  // Update the existing row, or insert the first one. Not an upsert: PostgREST's ON CONFLICT DO UPDATE sets every sent
  // column, including org_id, which authenticated may insert but not update (column grants, migration 193).
  const values = {
    vat_registered: d.vatRegistered,
    vat_rate: d.vatRate,
    prices_include_vat: d.pricesIncludeVat,
    updated_by: auth.user.id,
  };
  const updated = await auth.supabase
    .from('cemetery_pricing_settings')
    .update(values)
    .eq('org_id', auth.ctx.orgId)
    .select('org_id');
  let error = updated.error;
  if (!error && (updated.data ?? []).length === 0) {
    ({ error } = await auth.supabase
      .from('cemetery_pricing_settings')
      .insert({ org_id: auth.ctx.orgId, ...values }));
  }
  if (error) return cemeteryDbError(error, 'Could not save the VAT settings.', 'pricing.settings');
  return NextResponse.json({ settings: await loadPricingSettings(auth.supabase, auth.ctx.orgId) });
}
