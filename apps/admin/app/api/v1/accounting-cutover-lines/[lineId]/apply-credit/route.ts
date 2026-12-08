import { NextResponse, type NextRequest } from 'next/server';
import { getServerSupabaseClient } from '@/lib/supabase/server';
import { apiError, rpcErrorResponse } from '@/lib/occupancy';
import { applyCreditSchema } from '@/lib/accountingCutover';
import { UUID_RE } from '@/lib/rentalScheduleImport/http';

type RouteParams = { params: Promise<{ lineId: string }> };

/** POST /api/v1/accounting-cutover-lines/:lineId/apply-credit {invoiceId, amount} -- applies a
 *  posted opening credit to one of the same tenant's issued invoices (Dr 2200 / Cr 1100; recorded
 *  as a credit application, never as cash). apply_opening_credit re-checks everything. */
export async function POST(request: NextRequest, { params }: RouteParams) {
  const { lineId } = await params;
  if (!UUID_RE.test(lineId)) return apiError(404, 'not_found', 'Credit not found.');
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
  const parsed = applyCreditSchema.safeParse(body);
  if (!parsed.success)
    return apiError(
      400,
      'validation_failed',
      'Check the highlighted fields.',
      parsed.error.flatten().fieldErrors,
    );
  const { data, error } = await supabase.rpc('apply_opening_credit', {
    p_line_id: lineId,
    p_invoice_id: parsed.data.invoiceId,
    p_amount: parsed.data.amount,
  });
  if (error)
    return rpcErrorResponse(
      error,
      'Could not apply the credit.',
      'accounting-cutover-lines.apply-credit',
    );
  return NextResponse.json({ paymentId: data }, { status: 201 });
}
