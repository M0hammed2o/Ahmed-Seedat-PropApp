import { NextResponse, type NextRequest } from 'next/server';
import { parseJson } from '@/lib/smartUtility/http';
import { requireCemeteryApi } from '@/lib/cemetery/http';
import { cemeteryDbError } from '@/lib/cemetery/errors';
import { paymentCreateSchema } from '@/lib/cemetery/ledger';

/** POST /api/v1/cemetery/payments — record money already received, with its evidence, and allocate it (accountant+).
 * Without explicit allocations the oldest-due open invoices of the holder are settled first; any remainder stays as
 * credit. No money is collected or requested from anyone. */
export async function POST(request: NextRequest) {
  const auth = await requireCemeteryApi('payments');
  if ('response' in auth) return auth.response;
  const parsed = await parseJson(request, paymentCreateSchema);
  if ('response' in parsed) return parsed.response;
  const d = parsed.data;
  const { data, error } = await auth.supabase.rpc('cemetery_record_ledger_payment', {
    p_purchaser_id: d.purchaserId,
    p_amount: d.amount,
    p_received_on: d.receivedOn,
    p_method: d.method,
    p_evidence_type: d.evidenceType,
    p_evidence_ref: d.evidenceRef,
    p_reference: d.reference,
    p_allocations: d.allocations?.length
      ? d.allocations.map((a) => ({ invoice_id: a.invoiceId, amount: a.amount }))
      : null,
    p_notes: d.notes,
    p_idempotency_key: d.idempotencyKey ?? null,
    p_bank_transaction_id: null,
  });
  if (error) return cemeteryDbError(error, 'Could not record the payment.', 'payments.create');
  return NextResponse.json({ payment: data }, { status: 201 });
}
