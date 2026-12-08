import { NextResponse, type NextRequest } from 'next/server';
import { parseJson } from '@/lib/smartUtility/http';
import { requireCemeteryApi, cemeteryNotFound, UUID } from '@/lib/cemetery/http';
import { cemeteryDbError } from '@/lib/cemetery/errors';
import { allocationSchema } from '@/lib/cemetery/ledger';

type RouteParams = { params: Promise<{ id: string }> };

/** POST /api/v1/cemetery/payments/:id/allocate — allocate unallocated money of a payment to an invoice of the same
 * holder (accountant+); never above either amount. */
export async function POST(request: NextRequest, { params }: RouteParams) {
  const { id } = await params;
  if (!UUID.test(id)) return cemeteryNotFound('Payment');
  const auth = await requireCemeteryApi('payments');
  if ('response' in auth) return auth.response;
  const parsed = await parseJson(request, allocationSchema);
  if ('response' in parsed) return parsed.response;
  const { error } = await auth.supabase.rpc('cemetery_allocate_payment', {
    p_payment_id: id,
    p_invoice_id: parsed.data.invoiceId,
    p_amount: parsed.data.amount,
  });
  if (error) return cemeteryDbError(error, 'Could not allocate the payment.', 'payments.allocate');
  return NextResponse.json({ result: 'allocated' });
}
