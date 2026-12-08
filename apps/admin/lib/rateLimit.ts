import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import { NextResponse } from 'next/server';
import { getServiceRoleClient } from '@/lib/supabase/server';

// PWA_V1_COMPLETION_PLAN.md #19, TECHNICAL_DEBT_REGISTER.md TD-10. Thin wrapper over the
// check_rate_limit() Postgres function (migration 20260101000058).
//
// SEC-03 (2026-11-22, migration 20260101000220): check_rate_limit() is now EXECUTE-able by
// service_role only. Before that it was callable with the public anon key and any bucket key, so
// anyone could exhaust another user's bucket (e.g. `ai-message:<uid>`) and lock them out. The
// limiter therefore always runs with the service-role client; callers no longer pass a client.

/**
 * Returns a 429 NextResponse if the caller has exceeded `limit` requests per `windowSeconds` for
 * `bucketKey`, or null if the request should proceed. `bucketKey` should already include the
 * route/action name (e.g. `billing-webhook:${ip}`) -- this function does not namespace it itself.
 */
export interface RateLimitOptions {
  /**
   * Phase 0 (TD-82): for unauthenticated public routes, a limiter failure DENIES the request (503)
   * instead of letting it through -- otherwise taking the limiter down (or its database being
   * unavailable) would remove the only throttle on OCR, uploads and sign-in. Signed webhooks keep
   * the default (fail open): the gateway retries, and the signature is the real protection.
   */
  failClosed?: boolean;
  /** Test seam only: replaces the service-role client. Production code never passes this. */
  client?: Pick<SupabaseClient, 'rpc'>;
}

export async function rateLimitOrRespond(
  bucketKey: string,
  limit: number,
  windowSeconds: number,
  options: RateLimitOptions = {},
): Promise<NextResponse | null> {
  const client = options.client ?? getServiceRoleClient();
  const { data: allowed, error } = await client.rpc('check_rate_limit', {
    p_bucket_key: bucketKey,
    p_limit: limit,
    p_window_seconds: windowSeconds,
  });

  // Default: fail open -- a rate-limit infrastructure error does not by itself take down a
  // legitimate request (throttling, not access control). Unauthenticated public routes pass
  // { failClosed: true } instead (see RateLimitOptions).
  if (error) {
    console.error(
      `[rateLimit] check_rate_limit RPC failed for bucket "${bucketKey}"`,
      error.message,
    );
    if (options.failClosed) {
      return NextResponse.json(
        {
          error: {
            code: 'rate_limit_unavailable',
            message: 'This service is busy. Please try again shortly.',
          },
        },
        { status: 503, headers: { 'Retry-After': '30' } },
      );
    }
    return null;
  }

  if (allowed === false) {
    return NextResponse.json(
      { error: { code: 'rate_limited', message: 'Too many requests. Try again shortly.' } },
      { status: 429 },
    );
  }

  return null;
}
