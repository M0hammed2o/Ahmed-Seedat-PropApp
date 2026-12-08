import { NextResponse, type NextRequest } from 'next/server';
import { parseJson } from '@/lib/smartUtility/http';
import { requireCemeteryApi } from '@/lib/cemetery/http';
import { cemeteryDbError } from '@/lib/cemetery/errors';
import { contactSchema } from '@/lib/cemetery/collections';

/** POST /api/v1/cemetery/collections/contacts — log a follow-up contact with a customer in arrears (accountant+).
 * Append-only; the recorder is the signed-in user. */
export async function POST(request: NextRequest) {
  const auth = await requireCemeteryApi('payments');
  if ('response' in auth) return auth.response;
  const parsed = await parseJson(request, contactSchema);
  if ('response' in parsed) return parsed.response;
  const d = parsed.data;
  const { data: holder } = await auth.supabase
    .from('cemetery_purchasers')
    .select('id, org_id')
    .eq('id', d.purchaserId)
    .maybeSingle();
  if (!holder)
    return NextResponse.json(
      { error: { code: 'not_found', message: 'Customer not found.' } },
      { status: 404 },
    );
  const { error } = await auth.supabase.from('cemetery_collection_contacts').insert({
    org_id: holder.org_id,
    purchaser_id: d.purchaserId,
    channel: d.channel,
    outcome: d.outcome,
    promise_date: d.promiseDate ?? null,
    promise_amount: d.promiseAmount ?? null,
    notes: d.notes || null,
  });
  if (error) return cemeteryDbError(error, 'Could not log the contact.', 'collections.contact');
  return NextResponse.json({ ok: true }, { status: 201 });
}
