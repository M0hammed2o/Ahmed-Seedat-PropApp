import { NextResponse, type NextRequest } from 'next/server';
import { jsonError, parseJson, requireUser } from '@/lib/smartUtility/http';
import { accountAccess } from '@/lib/municipal/access';
import { createDisputeDraft } from '@/lib/municipal/disputes';
import { disputeCreateSchema } from '@/lib/municipal/schemas';

type RouteParams = { params: Promise<{ accountId: string }> };

/**
 * POST {findingIds} — prepare a DRAFT dispute from findings of this account. Nothing is sent:
 * the draft must be edited/approved (manager or owner) and then explicitly submitted.
 */
export async function POST(request: NextRequest, { params }: RouteParams) {
  const { accountId } = await params;
  const auth = await requireUser();
  if ('response' in auth) return auth.response;
  const parsed = await parseJson(request, disputeCreateSchema);
  if ('response' in parsed) return parsed.response;
  const access = await accountAccess(auth.supabase, accountId, { write: true });
  if (!access.ok) return jsonError(access.status, access.code, access.message);
  const res = await createDisputeDraft(
    auth.supabase,
    accountId,
    parsed.data.findingIds,
    auth.user.id,
  );
  if (!res.ok)
    return res.code === 'finding_not_found'
      ? jsonError(404, res.code, 'One or more findings do not belong to this account.')
      : jsonError(409, res.code, 'Dismissed or cleared findings cannot be disputed.');
  return NextResponse.json({ id: res.id, subject: res.subject }, { status: 201 });
}
