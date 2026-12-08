import { NextResponse, type NextRequest } from 'next/server';
import { parseJson } from '@/lib/smartUtility/http';
import { requireCemeteryApi, cemeteryNotFound, UUID } from '@/lib/cemetery/http';
import { cemeteryDbError } from '@/lib/cemetery/errors';
import { transferDecisionSchema } from '@/lib/cemetery/customers';

type RouteParams = { params: Promise<{ transferId: string }> };

/** POST /api/v1/cemetery/transfers/:transferId — approve, reject or cancel a requested transfer (manager+). The
 * requester cannot approve their own request (four-eyes, enforced in the database). */
export async function POST(request: NextRequest, { params }: RouteParams) {
  const { transferId } = await params;
  if (!UUID.test(transferId)) return cemeteryNotFound('Transfer');
  const auth = await requireCemeteryApi('manage');
  if ('response' in auth) return auth.response;
  const parsed = await parseJson(request, transferDecisionSchema);
  if ('response' in parsed) return parsed.response;
  const d = parsed.data;
  const { data, error } =
    d.decision === 'cancel'
      ? await auth.supabase.rpc('cemetery_cancel_transfer', { p_transfer_id: transferId })
      : await auth.supabase.rpc('cemetery_decide_transfer', {
          p_transfer_id: transferId,
          p_approve: d.decision === 'approve',
          p_note: d.note,
        });
  if (error) return cemeteryDbError(error, 'Could not record the decision.', 'transfers.decide');
  return NextResponse.json({ result: data ?? { transfer_id: transferId, status: 'cancelled' } });
}
