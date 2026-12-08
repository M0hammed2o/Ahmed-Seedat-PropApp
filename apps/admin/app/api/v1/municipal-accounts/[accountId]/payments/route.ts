import { NextResponse, type NextRequest } from 'next/server';
import { jsonError, parseJson, requireUser, serverError } from '@/lib/smartUtility/http';
import { accountAccess, isUuid } from '@/lib/municipal/access';
import { paymentCreateSchema } from '@/lib/municipal/schemas';

type RouteParams = { params: Promise<{ accountId: string }> };

/** POST — record a payment made TO the municipality (our side of the reconciliation). */
export async function POST(request: NextRequest, { params }: RouteParams) {
  const { accountId } = await params;
  const auth = await requireUser();
  if ('response' in auth) return auth.response;
  const parsed = await parseJson(request, paymentCreateSchema);
  if ('response' in parsed) return parsed.response;
  const access = await accountAccess(auth.supabase, accountId, { write: true });
  if (!access.ok) return jsonError(access.status, access.code, access.message);
  const d = parsed.data;
  const { data, error } = await auth.supabase
    .from('municipal_account_payments')
    .insert({
      org_id: access.account.org_id,
      property_id: access.account.property_id,
      account_id: accountId,
      paid_on: d.paidOn,
      amount: d.amount,
      reference: d.reference ?? null,
      method: d.method,
      source: 'manual',
      created_by: auth.user.id,
    })
    .select('id')
    .single();
  if (error) {
    if (error.code === '23505')
      return jsonError(
        409,
        'duplicate_payment',
        'This payment (same date, amount and reference) is already recorded.',
      );
    return serverError(
      'payment_create_failed',
      'Could not record the payment.',
      'municipal_account_payments.insert',
      error,
    );
  }
  return NextResponse.json({ id: data.id }, { status: 201 });
}

/** DELETE ?paymentId= — remove a payment recorded in error (audited by the table trigger). */
export async function DELETE(request: NextRequest, { params }: RouteParams) {
  const { accountId } = await params;
  const paymentId = request.nextUrl.searchParams.get('paymentId') ?? '';
  const auth = await requireUser();
  if ('response' in auth) return auth.response;
  if (!isUuid(paymentId)) return jsonError(400, 'payment_required', 'paymentId is required.');
  const access = await accountAccess(auth.supabase, accountId, { write: true });
  if (!access.ok) return jsonError(access.status, access.code, access.message);
  const { data, error } = await auth.supabase
    .from('municipal_account_payments')
    .delete()
    .eq('id', paymentId)
    .eq('account_id', accountId)
    .select('id');
  if (error)
    return serverError(
      'payment_delete_failed',
      'Could not remove the payment.',
      'municipal_account_payments.delete',
      error,
    );
  if (!data?.length) return jsonError(404, 'not_found', 'Payment not found.');
  return NextResponse.json({ ok: true });
}
