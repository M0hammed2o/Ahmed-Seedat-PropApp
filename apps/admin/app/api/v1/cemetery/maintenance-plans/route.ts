import { NextResponse, type NextRequest } from 'next/server';
import { parseJson } from '@/lib/smartUtility/http';
import { requireCemeteryApi } from '@/lib/cemetery/http';
import { cemeteryDbError } from '@/lib/cemetery/errors';
import { maintenancePlanSchema } from '@/lib/cemetery/ledger';

/** POST /api/v1/cemetery/maintenance-plans — add a maintenance charge for one sold plot (manager+). It starts
 * pending; the billing run invoices it only after the payer is confirmed on the Plot maintenance page (migration 205). */
export async function POST(request: NextRequest) {
  const auth = await requireCemeteryApi('manage');
  if ('response' in auth) return auth.response;
  const parsed = await parseJson(request, maintenancePlanSchema);
  if ('response' in parsed) return parsed.response;
  const d = parsed.data;
  const { data, error } = await auth.supabase.rpc('cemetery_create_maintenance_plan', {
    p_purchaser_id: d.purchaserId,
    p_description: d.description,
    p_amount: d.amount,
    p_frequency: d.frequency,
    p_start_date: d.startDate,
    p_sale_id: d.saleId,
    p_tax_treatment: d.taxTreatment,
    p_end_date: d.endDate ?? null,
  });
  if (error)
    return cemeteryDbError(error, 'Could not create the maintenance plan.', 'maintenance.create');
  return NextResponse.json({ plan: { id: data } }, { status: 201 });
}
