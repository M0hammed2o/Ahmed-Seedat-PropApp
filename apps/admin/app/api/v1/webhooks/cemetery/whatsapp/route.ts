import { NextResponse, type NextRequest } from 'next/server';
import { timingSafeEqual } from 'node:crypto';
import { getServiceRoleClient } from '@/lib/supabase/server';
import { normalizePhoneToE164 } from '@/lib/phone';
import { verifyMetaSignature } from '@/lib/cemetery/messaging/webhookAuth';
import { handleInbound } from '@/lib/cemetery/messaging/service';
import { captureServerError } from '@/lib/errorTracking';

// Per-cemetery WhatsApp (Meta WhatsApp Cloud API webhook shape). Each cemetery's number is identified by its
// phone_number_id in cemetery_messaging_settings, so one endpoint serves every organisation without mixing them.
// NOT verified against live Meta traffic: needs the operator's WhatsApp Business account (questionnaire B5).

function secretEquals(a: string, b: string) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** GET — Meta's subscription check (hub.verify_token must equal CEMETERY_WHATSAPP_VERIFY_TOKEN). */
export async function GET(request: NextRequest) {
  const sp = request.nextUrl.searchParams;
  const token = process.env.CEMETERY_WHATSAPP_VERIFY_TOKEN;
  if (
    token &&
    sp.get('hub.mode') === 'subscribe' &&
    secretEquals(sp.get('hub.verify_token') ?? '', token)
  ) {
    return new NextResponse(sp.get('hub.challenge') ?? '', { status: 200 });
  }
  return new NextResponse('Forbidden', { status: 403 });
}

type MetaPayload = {
  entry?: {
    changes?: {
      value?: {
        metadata?: { phone_number_id?: string };
        messages?: { from?: string; id?: string; type?: string; text?: { body?: string } }[];
      };
    }[];
  }[];
};

/** POST — inbound messages. Signature checked with CEMETERY_WHATSAPP_APP_SECRET (fails closed). */
export async function POST(request: NextRequest) {
  const raw = await request.text();
  if (
    !verifyMetaSignature(
      raw,
      request.headers.get('x-hub-signature-256'),
      process.env.CEMETERY_WHATSAPP_APP_SECRET,
    )
  ) {
    return new NextResponse('Invalid signature', { status: 401 });
  }
  let payload: MetaPayload;
  try {
    payload = JSON.parse(raw) as MetaPayload;
  } catch {
    return new NextResponse('Bad request', { status: 400 });
  }
  const svc = getServiceRoleClient();
  try {
    for (const entry of payload.entry ?? []) {
      for (const change of entry.changes ?? []) {
        const value = change.value;
        const phoneNumberId = value?.metadata?.phone_number_id;
        if (!phoneNumberId || !value?.messages?.length) continue;
        const { data: settings } = await svc
          .from('cemetery_messaging_settings')
          .select('org_id')
          .eq('whatsapp_phone_number_id', phoneNumberId)
          .maybeSingle();
        if (!settings) continue;
        for (const m of value.messages) {
          const from = m.from ? normalizePhoneToE164(`+${m.from.replace(/^\+/, '')}`) : null;
          if (!from || !m.id) continue;
          const body =
            m.type === 'text' ? (m.text?.body ?? '') : `[${m.type ?? 'message'} received]`;
          await handleInbound(svc, {
            orgId: settings.org_id,
            channel: 'whatsapp',
            from,
            body: body || '[empty message]',
            providerMessageId: m.id,
          });
        }
      }
    }
  } catch (err) {
    await captureServerError(
      err instanceof Error ? err : new Error('cemetery whatsapp webhook failed'),
      {
        source: 'webhook',
        route: 'webhooks/cemetery/whatsapp',
      },
    );
    // 500 lets Meta retry; inbound handling is idempotent on the message id.
    return new NextResponse('Error', { status: 500 });
  }
  return NextResponse.json({ ok: true });
}
