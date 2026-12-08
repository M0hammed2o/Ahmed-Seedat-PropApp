import { NextResponse, type NextRequest } from 'next/server';
import { getServiceRoleClient } from '@/lib/supabase/server';
import { jsonError, parseJson } from '@/lib/smartUtility/http';
import {
  MIN_FORM_MS,
  PUBLIC_KEY,
  allowedOrigin,
  enquiryPayload,
  enquirySchema,
} from '@/lib/cemetery/publicSite';
import {
  corsHeaders,
  hashedClientIp,
  publicDbError,
  publicRateLimit,
  verifyCaptcha,
} from '@/lib/cemetery/publicServer';

async function originFor(request: NextRequest, key: string): Promise<string | null> {
  const { data } = await getServiceRoleClient()
    .from('cemetery_public_settings')
    .select('allowed_origins')
    .eq('public_key', key)
    .maybeSingle();
  return allowedOrigin(request.headers.get('origin'), data?.allowed_origins ?? []);
}

/** Preflight for the organisation's own website (exact origins only). */
export async function OPTIONS(request: NextRequest) {
  const key = request.nextUrl.searchParams.get('key') ?? '';
  const origin = PUBLIC_KEY.test(key) ? await originFor(request, key) : null;
  return new NextResponse(null, { status: origin ? 204 : 403, headers: corsHeaders(origin) });
}

/**
 * POST /api/v1/public/cemetery/enquiries — an enquiry or a reservation REQUEST from the public (migration 200).
 * Stored for staff to follow up; never reserves a grave or books anything. Cross-origin callers must be on the
 * organisation's allow-list (CSRF-exempt by exact path in proxy.ts because it is called from other sites and carries
 * no cookie). Protections: per-IP and per-key rate limits (fail closed), honeypot, minimum fill time on the hosted
 * form, optional Turnstile, and the database's own per-contact throttle. Consent must be to the published wording.
 */
export async function POST(request: NextRequest) {
  const parsed = await parseJson(request, enquirySchema);
  if ('response' in parsed) return parsed.response;
  const d = parsed.data;
  const requestOrigin = request.headers.get('origin');
  const host = request.headers.get('host');
  const sameOrigin =
    !!requestOrigin && !!host && requestOrigin === `${request.nextUrl.protocol}//${host}`;
  const origin = sameOrigin ? null : await originFor(request, d.key);
  if (!sameOrigin && !origin)
    return jsonError(403, 'origin_not_allowed', 'This website may not send enquiries.');
  const headers = corsHeaders(origin);

  const limited = await publicRateLimit(request, 'submit', d.key);
  if (limited) return limited;
  // Bots: answer as if accepted so they learn nothing; store nothing.
  if (d.website || (sameOrigin && (d.elapsedMs ?? 0) < MIN_FORM_MS)) {
    return NextResponse.json({ reference: null, received: true }, { status: 202, headers });
  }
  if (!(await verifyCaptcha(d.captchaToken, request)))
    return jsonError(400, 'captcha_failed', 'Please complete the check and try again.');

  const { data, error } = await getServiceRoleClient().rpc('cemetery_public_submit', {
    p_public_key: d.key,
    p_kind: d.kind,
    p_payload: enquiryPayload(d, sameOrigin ? 'hosted_form' : 'website'),
    p_ip_hash: hashedClientIp(request),
  });
  if (error) {
    const res = publicDbError(error, 'enquiries');
    Object.entries(headers).forEach(([k, v]) => res.headers.set(k, v));
    return res;
  }
  return NextResponse.json({ ...(data as object), received: true }, { status: 201, headers });
}
