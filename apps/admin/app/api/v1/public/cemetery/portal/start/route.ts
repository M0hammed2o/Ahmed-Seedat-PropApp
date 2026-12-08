import { NextResponse, type NextRequest } from 'next/server';
import { getServiceRoleClient } from '@/lib/supabase/server';
import { jsonError, parseJson } from '@/lib/smartUtility/http';
import { normaliseContact, portalStartSchema } from '@/lib/cemetery/publicSite';
import {
  deliverPortalCode,
  exposeTestCodes,
  hashedClientIp,
  publicDbError,
  publicRateLimit,
  type CodeDelivery,
} from '@/lib/cemetery/publicServer';

/**
 * POST /api/v1/public/cemetery/portal/start — step 1 of holder sign-in (migration 201): recorded phone/e-mail plus
 * the reference of a grave they hold. The answer is the same whether or not anyone matched (no enumeration); a code
 * goes only to the RECORDED contact. Same-origin only (the hosted portal page), so the normal CSRF check applies.
 */
export async function POST(request: NextRequest) {
  const parsed = await parseJson(request, portalStartSchema);
  if ('response' in parsed) return parsed.response;
  const limited = await publicRateLimit(request, 'portal_start');
  if (limited) return limited;
  const contact = normaliseContact(parsed.data.contact);
  if (!contact)
    return jsonError(400, 'cemetery_portal_invalid', 'Enter your phone number or e-mail address.');

  const { data, error } = await getServiceRoleClient().rpc('cemetery_portal_start', {
    p_public_key: parsed.data.key,
    p_contact: contact,
    p_site_reference: parsed.data.siteReference,
    p_ip_hash: hashedClientIp(request),
  });
  if (error) return publicDbError(error, 'portal.start');
  const result = data as { challenge_id: string; delivery: CodeDelivery | null };
  // Mock delivery returns at once. BEFORE wiring a real provider, move delivery to a queue (or equalise timing):
  // waiting for a network send only when someone matched would let response time reveal who holds a grave.
  if (result.delivery) await deliverPortalCode(result.delivery);
  return NextResponse.json({
    challengeId: result.challenge_id,
    message:
      'If those details match our records, we have sent a 6-digit code to the phone number or e-mail address we have on file.',
    ...(exposeTestCodes() && result.delivery ? { testCode: result.delivery.code } : {}),
  });
}
