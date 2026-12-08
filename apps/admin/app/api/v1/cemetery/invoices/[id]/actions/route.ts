import { NextResponse, type NextRequest } from 'next/server';
import { parseJson } from '@/lib/smartUtility/http';
import { requireCemeteryApi, cemeteryNotFound, UUID } from '@/lib/cemetery/http';
import { cemeteryDbError } from '@/lib/cemetery/errors';
import { invoiceActionSchema } from '@/lib/cemetery/ledger';

type RouteParams = { params: Promise<{ id: string }> };

/** POST /api/v1/cemetery/invoices/:id/actions — void (no payments or credits linked), credit (up to the outstanding
 * amount) or set up an instalment plan (manager+). Reasons are required and audited. */
export async function POST(request: NextRequest, { params }: RouteParams) {
  const { id } = await params;
  if (!UUID.test(id)) return cemeteryNotFound('Invoice');
  const auth = await requireCemeteryApi('manage');
  if ('response' in auth) return auth.response;
  const parsed = await parseJson(request, invoiceActionSchema);
  if ('response' in parsed) return parsed.response;
  const d = parsed.data;
  const { supabase } = auth;
  if (d.action === 'void') {
    const { error } = await supabase.rpc('cemetery_void_invoice', {
      p_invoice_id: id,
      p_reason: d.reason,
    });
    if (error) return cemeteryDbError(error, 'Could not void the invoice.', 'invoices.void');
    return NextResponse.json({ result: { status: 'void' } });
  }
  if (d.action === 'credit') {
    const { data, error } = await supabase.rpc('cemetery_credit_invoice', {
      p_invoice_id: id,
      p_amount: d.amount,
      p_reason: d.reason,
      p_idempotency_key: d.idempotencyKey ?? null,
    });
    if (error) return cemeteryDbError(error, 'Could not issue the credit note.', 'invoices.credit');
    return NextResponse.json({ creditNote: { id: data } }, { status: 201 });
  }
  const { data, error } = await supabase.rpc('cemetery_create_payment_plan', {
    p_invoice_id: id,
    p_deposit: d.deposit,
    p_instalments: d.instalments,
    p_frequency: d.frequency,
    p_first_due: d.firstDue,
    p_fee_total: d.feeTotal,
  });
  if (error) return cemeteryDbError(error, 'Could not create the plan.', 'invoices.plan');
  return NextResponse.json({ plan: { id: data } }, { status: 201 });
}
