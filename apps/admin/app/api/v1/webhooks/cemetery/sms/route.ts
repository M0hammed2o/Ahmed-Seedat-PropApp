import { NextResponse, type NextRequest } from 'next/server';
import { z } from 'zod';
import { getServiceRoleClient } from '@/lib/supabase/server';
import { normalizePhoneToE164 } from '@/lib/phone';
import { verifyRelaySignature } from '@/lib/cemetery/messaging/webhookAuth';
import { handleInbound } from '@/lib/cemetery/messaging/service';
import { captureServerError } from '@/lib/errorTracking';

// Two-way SMS inbound. Provider-specific callback formats (SMSPortal, Clickatell, BulkSMS) are not implemented until a
// provider is chosen and its current callback contract verified; this endpoint accepts a normalised JSON relay signed
// with CEMETERY_SMS_WEBHOOK_SECRET (HMAC-SHA256 of the raw body in x-cemetery-signature). Fails closed.

const schema = z.object({
  orgId: z.guid(),
  from: z.string().min(3).max(40),
  body: z.string().max(4096),
  messageId: z.string().min(1).max(200),
});

export async function POST(request: NextRequest) {
  const raw = await request.text();
  if (
    !verifyRelaySignature(
      raw,
      request.headers.get('x-cemetery-signature'),
      process.env.CEMETERY_SMS_WEBHOOK_SECRET,
    )
  ) {
    return new NextResponse('Invalid signature', { status: 401 });
  }
  let parsed;
  try {
    parsed = schema.safeParse(JSON.parse(raw));
  } catch {
    return new NextResponse('Bad request', { status: 400 });
  }
  if (!parsed.success) return new NextResponse('Bad request', { status: 400 });
  const from = normalizePhoneToE164(parsed.data.from);
  if (!from) return new NextResponse('Bad sender', { status: 400 });
  try {
    const result = await handleInbound(getServiceRoleClient(), {
      orgId: parsed.data.orgId,
      channel: 'sms',
      from,
      body: parsed.data.body || '[empty message]',
      providerMessageId: parsed.data.messageId,
    });
    return NextResponse.json({ ok: true, action: result.action });
  } catch (err) {
    await captureServerError(
      err instanceof Error ? err : new Error('cemetery sms webhook failed'),
      {
        source: 'webhook',
        route: 'webhooks/cemetery/sms',
      },
    );
    return new NextResponse('Error', { status: 500 });
  }
}
