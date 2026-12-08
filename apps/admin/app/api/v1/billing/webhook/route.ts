import { NextResponse, type NextRequest } from 'next/server';
import { RATE_LIMITS } from '@propvault/config';
import { getServiceRoleClient } from '@/lib/supabase/server';
import {
  BillingEventInProgressError,
  BillingWebhookRejectedError,
  processBillingWebhookEvent,
} from '@/lib/billing';
import { rateLimitOrRespond } from '@/lib/rateLimit';
import { resolveTrustedClientIp } from '@/lib/clientIp';
import { captureServerError } from '@/lib/errorTracking';

/**
 * POST /api/v1/billing/webhook -- the real gateway's own inbound webhook endpoint. Deliberately
 * unauthenticated (no cookie/Bearer session -- a payment gateway is not a signed-in user); trust
 * comes entirely from BillingGatewayProvider.verifyWebhookSignature(), matching the same pattern
 * DOCUMENT_INTELLIGENCE_WEBHOOK_SECRET/REVENUECAT_WEBHOOK_SECRET already establish for other
 * external-service webhooks in this codebase.
 *
 * Responses (TD-80, migration 188) -- a gateway retries any non-2xx delivery:
 * - 200: applied now, or already applied by an earlier delivery (`alreadyProcessed`).
 * - 400: the delivery is unusable (bad signature, malformed payload, unknown organisation).
 * - 503: the same event is being processed by another request right now; retry later.
 * - 500: processing failed; nothing is marked processed, so the gateway's retry reprocesses it.
 *   Before 188 every failure answered 400 AND left the event looking processed, so the retry was
 *   told "already processed" and the payment was lost.
 */
export async function POST(request: NextRequest) {
  const serviceClient = getServiceRoleClient();

  // PWA_V1_COMPLETION_PLAN.md #19, TD-10: an unauthenticated endpoint has no user_id to key on,
  // so this buckets by source IP -- a real gateway's retries come from a small, stable set of IPs
  // and won't trip this; a flood/replay attempt will.
  const limited = await rateLimitOrRespond(
    `billing-webhook:${resolveTrustedClientIp(request)}`,
    RATE_LIMITS.webhookRequestsPerMinute,
    60,
  );
  if (limited) return limited;

  const rawBody = await request.text();
  const signatureHeader = request.headers.get('x-billing-signature');

  try {
    const result = await processBillingWebhookEvent(serviceClient, { rawBody, signatureHeader });
    return NextResponse.json({ ok: true, alreadyProcessed: result.alreadyProcessed });
  } catch (err) {
    if (err instanceof BillingWebhookRejectedError) {
      return NextResponse.json(
        { error: { code: 'billing_webhook_rejected', message: err.message } },
        { status: 400 },
      );
    }
    if (err instanceof BillingEventInProgressError) {
      return NextResponse.json(
        { error: { code: 'billing_event_in_progress', message: 'Already being processed.' } },
        { status: 503, headers: { 'Retry-After': '60' } },
      );
    }
    await captureServerError(err, {
      source: 'webhook',
      route: '/api/v1/billing/webhook',
      method: 'POST',
    });
    return NextResponse.json(
      {
        error: {
          code: 'billing_webhook_processing_failed',
          message: 'Processing failed and will be retried.',
        },
      },
      { status: 500 },
    );
  }
}
