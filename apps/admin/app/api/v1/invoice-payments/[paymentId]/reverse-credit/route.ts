import { NextResponse, type NextRequest } from 'next/server';
import { z } from 'zod';
import { getServerSupabaseClient } from '@/lib/supabase/server';
import { apiError, rpcErrorResponse } from '@/lib/occupancy';
import { UUID_RE } from '@/lib/rentalScheduleImport/http';

type RouteParams = { params: Promise<{ paymentId: string }> };
const schema = z.object({ reason: z.string().trim().min(1).max(500) }).strict();

/** POST /api/v1/invoice-payments/:paymentId/reverse-credit {reason} -- reverses an opening-credit
 *  application (Dr 1100 / Cr 2200) and makes the credit available again. */
export async function POST(request: NextRequest, { params }: RouteParams) {
  const { paymentId } = await params;
  if (!UUID_RE.test(paymentId)) return apiError(404, 'not_found', 'Credit application not found.');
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
  const parsed = schema.safeParse(body);
  if (!parsed.success) return apiError(400, 'validation_failed', 'Give a reason.');
  const { error } = await supabase.rpc('reverse_opening_credit_application', {
    p_payment_id: paymentId,
    p_reason: parsed.data.reason,
  });
  if (error)
    return rpcErrorResponse(
      error,
      'Could not reverse the credit application.',
      'invoice-payments.reverse-credit',
    );
  return NextResponse.json({ reversed: true });
}
