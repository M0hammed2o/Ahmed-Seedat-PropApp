import { NextResponse, type NextRequest } from 'next/server';
import { z } from 'zod';
import { parseJson } from '@/lib/smartUtility/http';
import { requireCemeteryApi, cemeteryNotFound, UUID } from '@/lib/cemetery/http';
import { cemeteryDbError } from '@/lib/cemetery/errors';

type RouteParams = { params: Promise<{ id: string }> };
const schema = z.object({
  evidenceType: z.enum([
    'bank_statement_line',
    'proof_of_payment',
    'cash_receipt',
    'card_slip',
    'provider_reference',
  ]),
  evidenceRef: z.string().trim().min(3).max(300),
});

/** POST /api/v1/cemetery/sale-payments/:id/evidence — attach evidence to a recorded grave-sale payment (accountant+).
 * Only payments with evidence count toward the "fully paid" rule for final rights documents. One piece of evidence
 * per payment; the same evidence cannot back two payments. */
export async function POST(request: NextRequest, { params }: RouteParams) {
  const { id } = await params;
  if (!UUID.test(id)) return cemeteryNotFound('Payment');
  const auth = await requireCemeteryApi('payments');
  if ('response' in auth) return auth.response;
  const parsed = await parseJson(request, schema);
  if ('response' in parsed) return parsed.response;
  const { error } = await auth.supabase.rpc('cemetery_attach_payment_evidence', {
    p_payment_id: id,
    p_evidence_type: parsed.data.evidenceType,
    p_evidence_ref: parsed.data.evidenceRef,
  });
  if (error)
    return cemeteryDbError(error, 'Could not attach the evidence.', 'sale-payments.evidence');
  return NextResponse.json({ attached: true }, { status: 201 });
}
