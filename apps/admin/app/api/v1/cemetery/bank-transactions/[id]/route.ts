import { NextResponse, type NextRequest } from 'next/server';
import { z } from 'zod';
import { parseJson } from '@/lib/smartUtility/http';
import { requireCemeteryApi, cemeteryNotFound, UUID } from '@/lib/cemetery/http';
import { cemeteryDbError } from '@/lib/cemetery/errors';

type RouteParams = { params: Promise<{ id: string }> };

const schema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('confirm'),
    purchaserId: z.guid(),
    allocations: z
      .array(z.object({ invoiceId: z.guid(), amount: z.number().gt(0) }))
      .max(50)
      .optional()
      .nullable(),
  }),
  z.object({ action: z.literal('ignore'), reason: z.string().trim().min(3).max(500) }),
]);

/** POST /api/v1/cemetery/bank-transactions/:id — confirm a bank credit as a customer payment (recorded with the
 * statement line as evidence) or ignore a line with a reason (accountant+). */
export async function POST(request: NextRequest, { params }: RouteParams) {
  const { id } = await params;
  if (!UUID.test(id)) return cemeteryNotFound('Bank line');
  const auth = await requireCemeteryApi('payments');
  if ('response' in auth) return auth.response;
  const parsed = await parseJson(request, schema);
  if ('response' in parsed) return parsed.response;
  const d = parsed.data;
  if (d.action === 'ignore') {
    const { error } = await auth.supabase.rpc('cemetery_ignore_bank_transaction', {
      p_tx_id: id,
      p_reason: d.reason,
    });
    if (error) return cemeteryDbError(error, 'Could not ignore the line.', 'bank.ignore');
    return NextResponse.json({ status: 'ignored' });
  }
  const { data, error } = await auth.supabase.rpc('cemetery_confirm_bank_match', {
    p_tx_id: id,
    p_purchaser_id: d.purchaserId,
    p_allocations: d.allocations?.length
      ? d.allocations.map((a) => ({ invoice_id: a.invoiceId, amount: a.amount }))
      : null,
  });
  if (error) return cemeteryDbError(error, 'Could not record the payment.', 'bank.confirm');
  return NextResponse.json({ payment: data }, { status: 201 });
}
