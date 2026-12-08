import 'server-only';
import { createHash } from 'node:crypto';
import type { NextResponse } from 'next/server';
import { RATE_LIMITS } from '@propvault/config';
import { rateLimitOrRespond } from '@/lib/rateLimit';
import { resolveTrustedClientIp } from '@/lib/clientIp';
import { jsonError } from '@/lib/smartUtility/http';
import { mockSender } from '@/lib/cemetery/messaging/providers';

// Server plumbing for the public website and holder portal routes (/api/v1/public/cemetery/*, migrations 200/201).
// Every route: rate limit first (failing CLOSED, like the public applicant routes), then the service-role definer
// function, which re-checks the website key, the organisation's switches and its own per-contact throttles. The
// client IP is hashed before it is used as a bucket key or stored with an enquiry.

type Bucket = 'catalogue' | 'submit' | 'portal_start' | 'portal_verify' | 'portal';

const LIMITS: Record<Bucket, { perIp: number; windowSeconds: number }> = {
  catalogue: { perIp: RATE_LIMITS.cemeteryPublicCataloguePerMinutePerIp, windowSeconds: 60 },
  submit: { perIp: RATE_LIMITS.cemeteryPublicSubmitPerHourPerIp, windowSeconds: 3600 },
  portal_start: { perIp: RATE_LIMITS.cemeteryPortalStartPer15MinPerIp, windowSeconds: 900 },
  portal_verify: { perIp: RATE_LIMITS.cemeteryPortalVerifyPer15MinPerIp, windowSeconds: 900 },
  portal: { perIp: RATE_LIMITS.cemeteryPortalRequestsPerMinutePerIp, windowSeconds: 60 },
};

export function hashedClientIp(request: Request): string {
  return createHash('sha256')
    .update(`cemetery-public:${resolveTrustedClientIp(request)}`)
    .digest('hex');
}

export async function publicRateLimit(
  request: Request,
  bucket: Bucket,
  key?: string,
): Promise<NextResponse | null> {
  const { perIp, windowSeconds } = LIMITS[bucket];
  const ipLimited = await rateLimitOrRespond(
    `cem-public-${bucket}-ip:${hashedClientIp(request).slice(0, 32)}`,
    perIp,
    windowSeconds,
    { failClosed: true },
  );
  if (ipLimited || bucket !== 'submit' || !key) return ipLimited;
  return rateLimitOrRespond(
    `cem-public-submit-key:${key.slice(0, 12)}`,
    RATE_LIMITS.cemeteryPublicSubmitPerHourPerKey,
    3600,
    { failClosed: true },
  );
}

/** Maps the public functions' exceptions. Unknown keys, disabled sites and switched-off modules all read as 404. */
export function publicDbError(error: { message: string; code?: string }, context: string) {
  const code = error.message.split(':')[0]?.trim() ?? '';
  const detail = error.message.slice(code.length + 1).trim();
  const sentence = detail ? `${detail.charAt(0).toUpperCase()}${detail.slice(1)}.` : '';
  if (code === 'cemetery_public_not_found' || error.code === 'P0002')
    return jsonError(404, 'not_found', 'Not found.');
  if (code === 'cemetery_public_rate_limited' || error.code === '53400')
    return jsonError(429, 'rate_limited', sentence || 'Too many requests. Please try again later.');
  if (code === 'cemetery_portal_session_invalid' || error.code === '28000')
    return jsonError(401, 'session_expired', 'Your session has ended. Please sign in again.');
  if (
    ['cemetery_public_invalid', 'cemetery_public_consent', 'cemetery_portal_invalid'].includes(code)
  )
    return jsonError(400, code, sentence || 'Check the details and try again.');
  if (code === 'cemetery_public_closed' || code === 'cemetery_payments_unavailable')
    return jsonError(403, code, sentence || 'Not available.');
  console.error(`[cemetery-public] ${context}: ${error.message}`);
  return jsonError(500, 'cemetery_error', 'Something went wrong. Please try again later.');
}

/** CORS headers for an allowed website origin (never `*`; no credentials). */
export function corsHeaders(origin: string | null): Record<string, string> {
  if (!origin) return { Vary: 'Origin' };
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '600',
    Vary: 'Origin',
  };
}

/**
 * Optional bot check. When TURNSTILE_SECRET_KEY is set every website submission must carry a valid Cloudflare
 * Turnstile token. Not configured in any environment yet (no site key has been issued), so the honeypot, the
 * minimum fill time and the rate limits are the active protections.
 */
export async function verifyCaptcha(token: string | undefined, request: Request): Promise<boolean> {
  const secret = process.env.TURNSTILE_SECRET_KEY;
  if (!secret) return true;
  if (!token) return false;
  try {
    const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      body: new URLSearchParams({
        secret,
        response: token,
        remoteip: resolveTrustedClientIp(request),
      }),
    });
    const json = (await res.json()) as { success?: boolean };
    return json.success === true;
  } catch {
    return false; // fail closed
  }
}

export type CodeDelivery = {
  channel: 'sms' | 'whatsapp' | 'email';
  address: string;
  code: string;
  language: 'en' | 'zu';
};

/**
 * Sends a portal sign-in code to the holder's RECORDED contact. Only the mock sender exists until a real provider is
 * approved (lib/cemetery/messaging/providers.ts): it delivers nothing. The code is never written to the messaging
 * outbox or any log, because staff can read those.
 */
export async function deliverPortalCode(
  d: CodeDelivery,
): Promise<{ delivered: boolean; provider: string }> {
  const body =
    d.language === 'zu'
      ? `Ikhodi yakho yokungena: ${d.code}. Iphelelwa yisikhathi emizuzwini eyi-10.`
      : `Your sign-in code is ${d.code}. It expires in 10 minutes.`;
  // Real SMS/WhatsApp/e-mail delivery is blocked until a provider, credentials and the owner's approval exist.
  const sender = mockSender;
  const result = await sender.send({ to: d.address, body });
  return { delivered: result.ok, provider: sender.name };
}

/**
 * Test-only: return the code in the API response so the demo and the browser tests can sign in without a real
 * provider. Refused in a production build regardless of the environment variable.
 */
export function exposeTestCodes(): boolean {
  return process.env.NODE_ENV !== 'production' && process.env.CEMETERY_PORTAL_TEST_CODES === 'true';
}

/** Server-level gate for portal test payments, on top of the organisation's own switch. */
export function mockPaymentsAllowed(): boolean {
  return process.env.CEMETERY_MOCK_PAYMENTS === 'true';
}
