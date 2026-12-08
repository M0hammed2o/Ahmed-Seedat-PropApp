import { NextResponse, type NextRequest } from 'next/server';
import { getServerSupabaseClient } from '@/lib/supabase/server';
import { apiError, rentalAgreementCreateSchema, rpcErrorResponse } from '@/lib/occupancy';

type RouteParams = { params: Promise<{ id: string }> };

/**
 * POST /api/v1/occupancies/:id/rental-agreement (TD-99, migration 238)
 *
 * Turns a VERIFIED occupancy into a rental agreement that can be billed although no signed lease
 * exists: utility and other recoverable invoices then use the ordinary invoice flow. The caller needs
 * operations AND finance rights on the property (create_rental_agreement_from_occupancy re-checks).
 * Recurring rent invoicing stays off unless recurringRentFrom is given. Creates no invoice, payment,
 * ledger entry or message.
 */
export async function POST(request: NextRequest, { params }: RouteParams) {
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
  const parsed = rentalAgreementCreateSchema.safeParse(body);
  if (!parsed.success) {
    return apiError(
      400,
      'validation_failed',
      'Check the highlighted fields.',
      parsed.error.flatten().fieldErrors,
    );
  }
  const { data: occ } = await supabase
    .from('unit_occupancies')
    .select('id')
    .eq('id', id)
    .maybeSingle();
  if (!occ) return apiError(404, 'not_found', 'Occupancy not found.');
  const { data, error } = await supabase.rpc('create_rental_agreement_from_occupancy', {
    p_occupancy_id: id,
    p_billing_starts_on: parsed.data.billingStartsOn,
    p_rent_invoicing_from: parsed.data.recurringRentFrom ?? null,
    p_rent_vat_percent: parsed.data.rentVatPercent ?? null,
  });
  if (error)
    return rpcErrorResponse(
      error,
      'Could not set up billing for this occupancy.',
      'occupancies.rental-agreement',
    );
  return NextResponse.json({ agreement: data }, { status: 201 });
}
