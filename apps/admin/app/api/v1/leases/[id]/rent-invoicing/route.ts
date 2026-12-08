import { NextResponse, type NextRequest } from 'next/server';
import { getServerSupabaseClient } from '@/lib/supabase/server';
import { apiError, rentInvoicingSchema, rpcErrorResponse } from '@/lib/occupancy';

type RouteParams = { params: Promise<{ id: string }> };

/** PATCH /api/v1/leases/:id/rent-invoicing (TD-99, migration 238) -- switches recurring rent
 *  invoicing of an unsigned rental agreement on (from a date not before this month; VAT must be
 *  known) or off (from: null). Utility and manual billing are unaffected either way. */
export async function PATCH(request: NextRequest, { params }: RouteParams) {
  const { id } = await params;
  const supabase = await getServerSupabaseClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return apiError(401, 'unauthenticated', 'Sign in required.');
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return apiError(400, 'invalid_json', 'Request body must be valid JSON.');
  }
  const parsed = rentInvoicingSchema.safeParse(body);
  if (!parsed.success) {
    return apiError(
      400,
      'validation_failed',
      'Check the highlighted fields.',
      parsed.error.flatten().fieldErrors,
    );
  }
  const { data: lease } = await supabase.from('leases').select('id').eq('id', id).maybeSingle();
  if (!lease) return apiError(404, 'not_found', 'Agreement not found.');
  const { data, error } = await supabase.rpc('set_rental_agreement_rent_invoicing', {
    p_lease_id: id,
    p_from: parsed.data.from,
    p_rent_vat_percent: parsed.data.rentVatPercent ?? null,
  });
  if (error)
    return rpcErrorResponse(error, 'Could not change rent invoicing.', 'leases.rent-invoicing');
  return NextResponse.json({ result: data });
}
