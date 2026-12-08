import { NextResponse, type NextRequest } from 'next/server';
import { getServiceRoleClient } from '@/lib/supabase/server';
import { jsonError, parseJson } from '@/lib/smartUtility/http';
import { PORTAL_COOKIE, portalCookieValue, portalVerifySchema } from '@/lib/cemetery/publicSite';
import { publicDbError, publicRateLimit } from '@/lib/cemetery/publicServer';

/**
 * POST /api/v1/public/cemetery/portal/verify — step 2: the 6-digit code. Success sets an httpOnly, SameSite=Strict
 * cookie holding the session token (never readable by page scripts); the database keeps only its hash.
 */
export async function POST(request: NextRequest) {
  const parsed = await parseJson(request, portalVerifySchema);
  if ('response' in parsed) return parsed.response;
  const limited = await publicRateLimit(request, 'portal_verify');
  if (limited) return limited;
  const { data, error } = await getServiceRoleClient().rpc('cemetery_portal_verify', {
    p_public_key: parsed.data.key,
    p_challenge_id: parsed.data.challengeId,
    p_code: parsed.data.code,
  });
  if (error) return publicDbError(error, 'portal.verify');
  const result = data as { ok: boolean; token?: string; reason?: string; attempts_left?: number };
  if (!result.ok || !result.token) {
    const left = result.attempts_left ?? 0;
    return jsonError(
      401,
      'code_invalid',
      result.reason === 'wrong_code' && left > 0
        ? `That code is not right. Attempts left: ${left}.`
        : 'That code has expired or been used. Request a new one.',
    );
  }
  const res = NextResponse.json({ signedIn: true });
  res.cookies.set(PORTAL_COOKIE, portalCookieValue(parsed.data.key, result.token), {
    httpOnly: true,
    sameSite: 'strict',
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    maxAge: 12 * 60 * 60,
  });
  return res;
}
