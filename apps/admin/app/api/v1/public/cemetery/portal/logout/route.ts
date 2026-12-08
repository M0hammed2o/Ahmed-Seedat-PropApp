import { NextResponse, type NextRequest } from 'next/server';
import { getServiceRoleClient } from '@/lib/supabase/server';
import { PORTAL_COOKIE, PUBLIC_KEY, tokenFromPortalCookie } from '@/lib/cemetery/publicSite';

/** POST /api/v1/public/cemetery/portal/logout?key=… — ends the session in the database and clears the cookie. */
export async function POST(request: NextRequest) {
  const key = request.nextUrl.searchParams.get('key') ?? '';
  const token = PUBLIC_KEY.test(key)
    ? tokenFromPortalCookie(request.cookies.get(PORTAL_COOKIE)?.value, key)
    : null;
  if (token) {
    await getServiceRoleClient().rpc('cemetery_portal_logout', {
      p_public_key: key,
      p_token: token,
    });
  }
  const res = NextResponse.json({ signedOut: true });
  res.cookies.set(PORTAL_COOKIE, '', { httpOnly: true, sameSite: 'strict', path: '/', maxAge: 0 });
  return res;
}
