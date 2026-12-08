import { NextResponse, type NextRequest } from 'next/server';
import { z } from 'zod';
import { parseJson, jsonError } from '@/lib/smartUtility/http';
import { requireCemeteryApi } from '@/lib/cemetery/http';
import { cemeteryDbError } from '@/lib/cemetery/errors';
import { normalizePhoneToE164 } from '@/lib/phone';

const schema = z
  .object({
    conversationId: z.guid().optional().nullable(),
    purchaserId: z.guid().optional().nullable(),
    channel: z.enum(['sms', 'whatsapp']).optional().nullable(),
    to: z.string().trim().max(40).optional().nullable(),
    body: z.string().trim().min(1).max(1600),
    purpose: z
      .enum(['transactional', 'reminders', 'remembrance', 'birthday', 'marketing', 'surveys'])
      .default('transactional'),
    idempotencyKey: z.string().trim().min(8).max(160).optional().nullable(),
  })
  .refine((d) => d.conversationId || (d.channel && (d.to || d.purchaserId)), {
    message: 'Reply in a conversation, or give a channel and a recipient',
    path: ['to'],
  });

/** POST /api/v1/cemetery/messages — staff message (manager+): a reply in a conversation, or a message to a holder.
 * The database enforces STOP, consent (for non-transactional purposes) and quiet hours; nothing reaches a real
 * provider until the integration is verified and switched on. */
export async function POST(request: NextRequest) {
  const auth = await requireCemeteryApi('manage');
  if ('response' in auth) return auth.response;
  const parsed = await parseJson(request, schema);
  if ('response' in parsed) return parsed.response;
  const d = parsed.data;
  const { supabase, ctx } = auth;
  let channel = d.channel ?? null;
  let address = d.to ? normalizePhoneToE164(d.to) : null;
  let purchaserId = d.purchaserId ?? null;
  if (d.conversationId) {
    const { data: conv } = await supabase
      .from('cemetery_conversations')
      .select('channel, address, purchaser_id')
      .eq('id', d.conversationId)
      .maybeSingle();
    if (!conv) return jsonError(404, 'not_found', 'Conversation not found.');
    channel = conv.channel as 'sms' | 'whatsapp';
    address = conv.address;
    purchaserId = conv.purchaser_id;
  } else if (!address && purchaserId) {
    const { data: h } = await supabase
      .from('cemetery_purchasers')
      .select('phone_e164')
      .eq('id', purchaserId)
      .maybeSingle();
    address = h?.phone_e164 ?? null;
  }
  if (!channel || !address)
    return jsonError(400, 'no_recipient', 'There is no mobile number to send to.');
  const { data, error } = await supabase.rpc('cemetery_enqueue_message', {
    p_org_id: ctx.orgId,
    p_channel: channel,
    p_address: address,
    p_body: d.body,
    p_purpose: d.conversationId ? 'transactional' : d.purpose,
    p_purchaser_id: purchaserId,
    p_conversation_id: d.conversationId ?? null,
    p_sender: 'staff',
    p_idempotency_key: d.idempotencyKey ?? null,
  });
  if (error) return cemeteryDbError(error, 'Could not queue the message.', 'messages.send');
  return NextResponse.json({ message: data }, { status: 201 });
}
