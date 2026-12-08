import { NextResponse, type NextRequest } from 'next/server';
import { getServiceRoleClient } from '@/lib/supabase/server';
import { jsonError, parseJson } from '@/lib/smartUtility/http';
import {
  PORTAL_COOKIE,
  portalMockPaySchema,
  tokenFromPortalCookie,
} from '@/lib/cemetery/publicSite';
import { mockPaymentsAllowed, publicDbError, publicRateLimit } from '@/lib/cemetery/publicServer';

/**
 * POST /api/v1/public/cemetery/portal/mock-pay — a TEST payment for demonstrations (migration 201). No money moves,
 * no ledger payment is created and no balance changes; the response says so. Needs both the server switch
 * CEMETERY_MOCK_PAYMENTS=true and the organisation's own mock-payments setting. Real checkout does not exist.
 */
export async function POST(request: NextRequest) {
  if (!mockPaymentsAllowed())
    return jsonError(403, 'cemetery_payments_unavailable', 'Online payment is not available.');
  const parsed = await parseJson(request, portalMockPaySchema);
  if ('response' in parsed) return parsed.response;
  const limited = await publicRateLimit(request, 'portal');
  if (limited) return limited;
  const token = tokenFromPortalCookie(request.cookies.get(PORTAL_COOKIE)?.value, parsed.data.key);
  if (!token) return jsonError(401, 'session_expired', 'Please sign in.');
  const { data, error } = await getServiceRoleClient().rpc('cemetery_portal_mock_pay', {
    p_public_key: parsed.data.key,
    p_token: token,
    p_invoice_id: parsed.data.invoiceId,
    p_outcome: parsed.data.outcome,
  });
  if (error) return publicDbError(error, 'portal.mock_pay');
  return NextResponse.json({
    ...(data as object),
    notice: 'TEST PAYMENT ONLY. No money was taken and your balance has not changed.',
  });
}
