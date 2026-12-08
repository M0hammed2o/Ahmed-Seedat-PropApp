import 'server-only';
import { createHash } from 'node:crypto';
import type { NextResponse } from 'next/server';
import { RATE_LIMITS } from '@propvault/config';
import { rateLimitOrRespond } from '@/lib/rateLimit';
import { resolveTrustedClientIp } from '@/lib/clientIp';

// Phase 0 (TD-82, 2026-11-01): the public applicant routes (/api/v1/apply/:token/*) are reachable
// with nothing but an application link, and had no rate limit at all -- including OCR extraction
// (a paid Google call per document) and uploads. Every handler now passes through this first: a
// per-source-IP and a per-application limit, failing CLOSED (503) if the limiter itself is
// unavailable. The token is hashed before it becomes part of a bucket key, so the rate-limit table
// never holds a usable application link.

type ApplyAction = 'request' | 'ocr';

const LIMITS: Record<ApplyAction, { perIp: number; perToken: number; windowSeconds: number }> = {
  request: {
    perIp: RATE_LIMITS.publicApplicationRequestsPerMinutePerIp,
    perToken: RATE_LIMITS.publicApplicationRequestsPerMinutePerToken,
    windowSeconds: 60,
  },
  ocr: {
    perIp: RATE_LIMITS.publicApplicationOcrPerHourPerIp,
    perToken: RATE_LIMITS.publicApplicationOcrPerHourPerToken,
    windowSeconds: 3600,
  },
};

export async function applyRouteRateLimit(
  request: Request,
  token: string,
  action: ApplyAction = 'request',
): Promise<NextResponse | null> {
  const { perIp, perToken, windowSeconds } = LIMITS[action];
  const tokenKey = createHash('sha256').update(token).digest('hex').slice(0, 32);
  return (
    (await rateLimitOrRespond(
      `apply-${action}-ip:${resolveTrustedClientIp(request)}`,
      perIp,
      windowSeconds,
      { failClosed: true },
    )) ??
    (await rateLimitOrRespond(`apply-${action}-token:${tokenKey}`, perToken, windowSeconds, {
      failClosed: true,
    }))
  );
}
