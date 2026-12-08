import { NextResponse, type NextRequest } from 'next/server';
import { getServiceRoleClient } from '@/lib/supabase/server';
import { jsonError } from '@/lib/smartUtility/http';
import { PORTAL_COOKIE, PUBLIC_KEY, tokenFromPortalCookie } from '@/lib/cemetery/publicSite';
import { mockPaymentsAllowed, publicDbError, publicRateLimit } from '@/lib/cemetery/publicServer';

/** GET /api/v1/public/cemetery/portal/overview?key=… — the signed-in holder's own graves, invoices, payments and
 * issued documents (migration 201). Scoped in the database to the session's holder; never cached. */
export async function GET(request: NextRequest) {
  const key = request.nextUrl.searchParams.get('key') ?? '';
  if (!PUBLIC_KEY.test(key)) return jsonError(404, 'not_found', 'Not found.');
  const limited = await publicRateLimit(request, 'portal');
  if (limited) return limited;
  const token = tokenFromPortalCookie(request.cookies.get(PORTAL_COOKIE)?.value, key);
  if (!token) return jsonError(401, 'session_expired', 'Please sign in.');
  const { data, error } = await getServiceRoleClient().rpc('cemetery_portal_overview', {
    p_public_key: key,
    p_token: token,
  });
  if (error) return publicDbError(error, 'portal.overview');
  // Test payments are offered only when the server switch is on as well as the organisation's setting.
  const overview = data as { online_payments: { live: false; test_mode: boolean } };
  overview.online_payments.test_mode = overview.online_payments.test_mode && mockPaymentsAllowed();
  return NextResponse.json(overview, { headers: { 'Cache-Control': 'no-store' } });
}
