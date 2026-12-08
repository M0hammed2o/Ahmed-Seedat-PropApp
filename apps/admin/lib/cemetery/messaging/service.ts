import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import { sastDate } from '@/lib/cemetery/data';
import {
  assistantReply,
  type AssistantTools,
  type Language,
} from '@/lib/cemetery/messaging/assistant';
import { understand } from '@/lib/cemetery/messaging/aiIntent';
import {
  CHANNEL_SETTINGS_COLUMNS,
  senderFor,
  type ChannelSettings,
} from '@/lib/cemetery/messaging/providers';

// Server-side messaging orchestration (migration 197), always with the service-role client and always scoped to one
// organisation: inbound handling + assistant, the outbox dispatcher, and scheduled reminders. All consent / STOP /
// quiet-hour rules are applied by the database when a message is enqueued.

type Svc = SupabaseClient;

/** Database-backed tools for one conversation. Account details only for a VERIFIED holder (migration 206): the
 * number on record plus a grave they hold, within the last 30 minutes. `holderId` (number match) alone is not enough. */
export function assistantTools(
  svc: Svc,
  orgId: string,
  conversationId: string,
  holderId: string | null,
): AssistantTools {
  async function activeBook(): Promise<{ id: string } | null> {
    const today = sastDate();
    const { data: books } = await svc
      .from('cemetery_price_books')
      .select('id, valid_from, valid_to')
      .eq('org_id', orgId)
      .eq('status', 'active')
      .lte('valid_from', today);
    return (books ?? []).find((b) => !b.valid_to || b.valid_to >= today) ?? null;
  }
  async function verifiedHolder(): Promise<string | null> {
    const { data, error } = await svc.rpc('cemetery_assistant_verified_holder', {
      p_conversation_id: conversationId,
    });
    if (error) throw new Error(`assistant verification: ${error.message}`);
    return (data as string | null) ?? null;
  }
  return {
    async listPackages() {
      const book = await activeBook();
      if (!book) return [];
      const { data: pkgs } = await svc
        .from('cemetery_packages')
        .select('code, name')
        .eq('price_book_id', book.id)
        .order('sort_order');
      const out: { code: string; name: string; total: number }[] = [];
      for (const p of pkgs ?? []) {
        const { data: q } = await svc.rpc('cemetery_price_quote', {
          p_price_book_id: book.id,
          p_selection: { packages: [{ code: p.code, optional: [] }] },
        });
        if (q) out.push({ code: p.code, name: p.name, total: Number(q.gross_total) });
      }
      return out;
    },
    async availableSlots(date) {
      const { data: cems } = await svc.from('cemeteries').select('id').eq('org_id', orgId).limit(1);
      if (!cems?.length) return null;
      const { data } = await svc.rpc('cemetery_available_slots', {
        p_cemetery_id: cems[0]!.id,
        p_date: date,
      });
      return ((data ?? []) as { starts_at: string; remaining: number }[]).map((s) => ({
        time: new Date(new Date(s.starts_at).getTime() + 2 * 3600_000).toISOString().slice(11, 16),
        remaining: s.remaining,
      }));
    },
    async quote(code) {
      const book = await activeBook();
      if (!book) return null;
      const { data: pkg } = await svc
        .from('cemetery_packages')
        .select('code, name')
        .eq('price_book_id', book.id)
        .eq('code', code)
        .maybeSingle();
      if (!pkg) return null;
      const { data: q } = await svc.rpc('cemetery_price_quote', {
        p_price_book_id: book.id,
        p_selection: { packages: [{ code: pkg.code, optional: [] }] },
      });
      if (!q) return null;
      return {
        code: pkg.code as string,
        name: pkg.name as string,
        total: Number(q.gross_total),
        lines: ((q.lines ?? []) as { name: string; gross_amount: number }[]).map((l) => ({
          description: l.name,
          amount: Number(l.gross_amount),
        })),
      };
    },
    async holderBalance() {
      const holderId = await verifiedHolder();
      if (!holderId) return null;
      const { data } = await svc
        .from('cemetery_invoice_balances')
        .select('outstanding')
        .eq('org_id', orgId)
        .eq('purchaser_id', holderId)
        .gt('outstanding', 0);
      const rows = data ?? [];
      return {
        outstanding: rows.reduce((s, r) => s + Number(r.outstanding), 0),
        openInvoices: rows.length,
      };
    },
    async holderGraves() {
      const holderId = await verifiedHolder();
      if (!holderId) return null;
      const { data } = await svc
        .from('cemetery_sales')
        .select('cemetery_sites(reference)')
        .eq('org_id', orgId)
        .eq('holder_purchaser_id', holderId)
        .eq('status', 'active');
      return ((data ?? []) as unknown as { cemetery_sites: { reference: string } | null }[])
        .map((r) => r.cemetery_sites?.reference ?? '')
        .filter(Boolean);
    },
    async requestBooking({ date, time, deceasedName }) {
      const { data: cems } = await svc.from('cemeteries').select('id').eq('org_id', orgId).limit(1);
      if (!cems?.length) return { error: 'no cemetery is set up' };
      const { data: conv } = await svc
        .from('cemetery_conversations')
        .select('address, channel')
        .eq('id', conversationId)
        .single();
      const { data, error } = await svc.rpc('cemetery_create_booking', {
        p_cemetery_id: cems[0]!.id,
        p_starts_at: `${date}T${time}:00+02:00`,
        p_deceased_name: deceasedName,
        p_contact_name: 'Via ' + (conv?.channel ?? 'message'),
        p_source: conv?.channel === 'sms' ? 'sms' : 'whatsapp',
        p_contact_phone: conv?.address ?? null,
        p_purchaser_id: holderId,
        p_idempotency_key: `conv-${conversationId}-${date}-${time}`,
      });
      if (error)
        return {
          error: error.message.split(':').slice(1).join(':').trim() || 'that time is not available',
        };
      return { reference: data.reference as string, status: data.status as string };
    },
    async maintenance() {
      const { data, error } = await svc.rpc('cemetery_assistant_maintenance', {
        p_conversation_id: conversationId,
      });
      if (error) throw new Error(`assistant maintenance: ${error.message}`);
      const m = data as {
        standard_amounts: { cemetery: string; monthly: number }[];
        verified: boolean;
        charges:
          | { plot: string; status: string; amount: number; frequency: string; you_pay: boolean }[]
          | null;
      };
      return {
        standard: m.standard_amounts.map((s) => ({
          cemetery: s.cemetery,
          monthly: Number(s.monthly),
        })),
        verified: m.verified,
        charges:
          m.charges?.map((c) => ({
            plot: c.plot,
            status: c.status,
            amount: Number(c.amount),
            frequency: c.frequency,
            youPay: c.you_pay,
          })) ?? null,
      };
    },
    async confirmCode(code) {
      const { data, error } = await svc.rpc('cemetery_assistant_confirm_code', {
        p_conversation_id: conversationId,
        p_code: code,
      });
      if (error) throw new Error(`assistant code: ${error.message}`);
      return data as { verified: boolean; reason: string };
    },
    async verify(reference) {
      const { data, error } = await svc.rpc('cemetery_assistant_verify', {
        p_conversation_id: conversationId,
        p_site_reference: reference,
      });
      if (error) throw new Error(`assistant verify: ${error.message}`);
      const result = data as { verified: boolean; reason: string; code?: string; send_to?: string };
      if (result.reason === 'code_sent' && result.code && result.send_to) {
        // Migration 213: the one-time code goes straight to the SMS provider and is never stored or logged here.
        const { data: s } = await svc
          .from('cemetery_messaging_settings')
          .select(CHANNEL_SETTINGS_COLUMNS)
          .eq('org_id', orgId)
          .maybeSingle();
        const sent = await senderFor('sms', {
          ...((s ?? {}) as ChannelSettings),
          org_id: orgId,
        }).send({
          to: result.send_to,
          body: `Your verification code is ${result.code}. It expires in 10 minutes. Never share it; our staff will never ask for it.`,
        });
        if (!sent.ok) return { verified: false, reason: 'code_not_sent' };
      }
      return { verified: result.verified, reason: result.reason };
    },
    async submitEnquiry(message) {
      let name = 'Customer (message)';
      if (holderId) {
        const { data: p } = await svc
          .from('cemetery_purchasers')
          .select('full_name')
          .eq('id', holderId)
          .maybeSingle();
        if (p?.full_name) name = p.full_name as string;
      }
      const { data, error } = await svc.rpc('cemetery_assistant_enquiry', {
        p_conversation_id: conversationId,
        p_kind: 'enquiry',
        p_full_name: name,
        p_message: message,
      });
      if (error) return { error: error.message };
      return { reference: (data as { reference: string }).reference };
    },
    async faqAnswer(topic, language) {
      const { data, error } = await svc.rpc('cemetery_assistant_faq_answer', {
        p_conversation_id: conversationId,
        p_topic: topic,
        p_language: language,
      });
      if (error) throw new Error(`assistant faq: ${error.message}`);
      return (data as string | null) ?? null;
    },
    async availability() {
      const { data, error } = await svc.rpc('cemetery_assistant_availability', {
        p_conversation_id: conversationId,
      });
      if (error) throw new Error(`assistant availability: ${error.message}`);
      return ((data ?? []) as { cemetery: string; section: string; available: number }[]).map(
        (r) => ({ cemetery: r.cemetery, section: r.section, available: Number(r.available) }),
      );
    },
    async handover(reason) {
      const { error } = await svc.rpc('cemetery_assistant_handover', {
        p_conversation_id: conversationId,
        p_reason: reason,
      });
      if (error) throw new Error(`assistant handover: ${error.message}`);
    },
  };
}

/** Record an inbound message and, when the assistant is on and the conversation is not with staff, answer it. */
export async function handleInbound(
  svc: Svc,
  input: {
    orgId: string;
    channel: 'sms' | 'whatsapp';
    from: string;
    body: string;
    providerMessageId: string;
  },
) {
  const { data, error } = await svc.rpc('cemetery_record_inbound', {
    p_org_id: input.orgId,
    p_channel: input.channel,
    p_address: input.from,
    p_body: input.body,
    p_provider_message_id: input.providerMessageId,
  });
  if (error) throw new Error(`inbound: ${error.message}`);
  const result = data as {
    conversation_id: string;
    action: string;
    language: Language;
    purchaser_id: string | null;
  };
  if (result.action !== 'reply') return result;
  const { data: settings } = await svc
    .from('cemetery_messaging_settings')
    .select('assistant_enabled, assistant_mode, assistant_model')
    .eq('org_id', input.orgId)
    .maybeSingle();
  if (!settings?.assistant_enabled) return result;
  const understood = await understand({
    svc,
    orgId: input.orgId,
    conversationId: result.conversation_id,
    messageRef: `${input.channel}-${input.providerMessageId}`,
    text: input.body,
    language: result.language,
    settings,
  });
  const answer = await assistantReply({
    text: input.body,
    language: understood.language ?? result.language,
    tools: assistantTools(svc, input.orgId, result.conversation_id, result.purchaser_id),
    intent: understood.intent,
  });
  if (answer.language !== result.language) {
    await svc
      .from('cemetery_conversations')
      .update({ language: answer.language })
      .eq('id', result.conversation_id);
  }
  await svc.rpc('cemetery_enqueue_message', {
    p_org_id: input.orgId,
    p_channel: input.channel,
    p_address: input.from,
    p_body: answer.text,
    p_purpose: 'transactional',
    p_purchaser_id: result.purchaser_id,
    p_conversation_id: result.conversation_id,
    p_sender: 'assistant',
    p_idempotency_key: `reply-${input.channel}-${input.providerMessageId}`.slice(0, 160),
  });
  return {
    ...result,
    replied: true,
    handedOver: answer.handedOver,
    intent: answer.intent,
    understoodVia: understood.via,
    fallback: understood.fallback,
  };
}

/** Send due outbox messages (service role). */
export async function runOutbox(svc: Svc, limit = 100) {
  const { data, error } = await svc.rpc('cemetery_claim_outbox', { p_limit: limit });
  if (error) throw new Error(`outbox claim: ${error.message}`);
  const messages = (data ?? []) as {
    id: string;
    org_id: string;
    channel: string;
    address: string;
    body: string;
  }[];
  const providers = new Map<string, ChannelSettings>();
  let sent = 0;
  let failed = 0;
  for (const m of messages) {
    if (!providers.has(m.org_id)) {
      const [{ data: s }, { data: org }] = await Promise.all([
        svc
          .from('cemetery_messaging_settings')
          .select(CHANNEL_SETTINGS_COLUMNS)
          .eq('org_id', m.org_id)
          .maybeSingle(),
        svc
          .from('organizations')
          .select('legal_name, trading_name')
          .eq('id', m.org_id)
          .maybeSingle(),
      ]);
      providers.set(m.org_id, {
        ...((s ?? {}) as ChannelSettings),
        org_id: m.org_id,
        organisation: org?.trading_name || org?.legal_name || null,
      });
    }
    const sender = senderFor(m.channel, providers.get(m.org_id)!);
    const result = await sender.send({ to: m.address, body: m.body });
    await svc.rpc('cemetery_record_send_result', {
      p_message_id: m.id,
      p_ok: result.ok,
      p_provider: sender.name,
      p_provider_message_id: result.ok ? result.providerMessageId : null,
      p_error: result.ok ? null : result.error,
    });
    if (result.ok) sent += 1;
    else failed += 1;
  }
  return { claimed: messages.length, sent, failed };
}

const DEFAULTS: Record<string, { en: string; zu: string; purpose: string }> = {
  payment_reminder: {
    purpose: 'reminders',
    en: '{{organisation}}: invoice {{number}} has R{{amount}} outstanding (due {{due}}). Reply STOP to opt out.',
    zu: '{{organisation}}: i-invoyisi {{number}} isele no-R{{amount}} (bekufanele ikhokhwe ngo-{{due}}). Phendula STOP ukuze uyeke.',
  },
  booking_reminder: {
    purpose: 'transactional',
    en: '{{organisation}}: reminder of the burial of {{deceased}} tomorrow at {{time}} (ref {{reference}}).',
    zu: '{{organisation}}: isikhumbuzo somngcwabo ka-{{deceased}} kusasa ngo-{{time}} (inombolo {{reference}}).',
  },
  remembrance: {
    purpose: 'remembrance',
    en: '{{organisation}}: remembering {{deceased}} today. Our thoughts are with you. Reply STOP to opt out.',
    zu: '{{organisation}}: sikhumbula u-{{deceased}} namuhla. Sicabanga ngawe. Phendula STOP ukuze uyeke.',
  },
  post_burial_survey: {
    purpose: 'surveys',
    en: '{{organisation}}: we hope the burial of {{deceased}} went as you wished. Reply with a score from 1 to 5. Reply STOP to opt out.',
    zu: '{{organisation}}: sethemba ukuthi umngcwabo ka-{{deceased}} uhambe kahle. Phendula ngenombolo ukusuka ku-1 kuya ku-5. Phendula STOP ukuze uyeke.',
  },
};

function fill(body: string, values: Record<string, string>) {
  return body.replace(/\{\{(\w+)\}\}/g, (_, k: string) => values[k] ?? '');
}

/** Daily reminders for one organisation. Every message is idempotent per subject and day; consent and STOP are
 * enforced by the database at enqueue time. */
export async function runReminders(svc: Svc, orgId: string) {
  const today = sastDate();
  const { data: org } = await svc
    .from('organizations')
    .select('legal_name, trading_name')
    .eq('id', orgId)
    .single();
  const organisation = org?.trading_name || org?.legal_name || '';
  const { data: templates } = await svc
    .from('cemetery_message_templates')
    .select('key, channel, language, body, purpose')
    .eq('org_id', orgId)
    .eq('active', true);
  const template = (key: string, channel: string, language: string) =>
    (templates ?? []).find((t) => t.key === key && t.channel === channel && t.language === language)
      ?.body ?? DEFAULTS[key]![language as 'en' | 'zu'];
  let queued = 0;
  async function send(
    key: string,
    holder: {
      id: string;
      phone_e164: string | null;
      preferred_channel: string;
      preferred_language: string;
    },
    values: Record<string, string>,
    idem: string,
  ) {
    if (!holder.phone_e164) return;
    const channel = holder.preferred_channel === 'whatsapp' ? 'whatsapp' : 'sms';
    const language = holder.preferred_language === 'zu' ? 'zu' : 'en';
    const { data } = await svc.rpc('cemetery_enqueue_message', {
      p_org_id: orgId,
      p_channel: channel,
      p_address: holder.phone_e164,
      p_body: fill(template(key, channel, language), { organisation, ...values }),
      p_purpose: DEFAULTS[key]!.purpose,
      p_purchaser_id: holder.id,
      p_template_key: key,
      p_idempotency_key: idem,
    });
    if (data?.status === 'queued' && !data.replayed) queued += 1;
  }
  const holderCols = 'id, phone_e164, preferred_channel, preferred_language';

  // Overdue invoices: one reminder per invoice per week (Mondays).
  if (new Date(`${today}T12:00:00Z`).getUTCDay() === 1) {
    const { data: overdue } = await svc
      .from('cemetery_invoice_balances')
      .select('invoice_id, purchaser_id, number, due_date, outstanding')
      .eq('org_id', orgId)
      .gt('outstanding', 0)
      .lt('due_date', today)
      .limit(1000);
    for (const inv of overdue ?? []) {
      const { data: h } = await svc
        .from('cemetery_purchasers')
        .select(holderCols)
        .eq('id', inv.purchaser_id)
        .single();
      if (h)
        await send(
          'payment_reminder',
          h,
          { number: inv.number, amount: Number(inv.outstanding).toFixed(2), due: inv.due_date },
          `payrem-${inv.invoice_id}-${today}`,
        );
    }
  }
  // Confirmed burials tomorrow.
  const tomorrow = new Date(Date.parse(`${today}T00:00:00Z`) + 86_400_000)
    .toISOString()
    .slice(0, 10);
  const { data: bookings } = await svc
    .from('cemetery_burial_bookings')
    .select('id, reference, deceased_name, starts_at, purchaser_id')
    .eq('org_id', orgId)
    .eq('status', 'confirmed')
    .gte('starts_at', `${tomorrow}T00:00:00+02:00`)
    .lt('starts_at', `${tomorrow}T23:59:59+02:00`);
  for (const b of bookings ?? []) {
    if (!b.purchaser_id) continue;
    const { data: h } = await svc
      .from('cemetery_purchasers')
      .select(holderCols)
      .eq('id', b.purchaser_id)
      .single();
    if (h)
      await send(
        'booking_reminder',
        h,
        {
          deceased: b.deceased_name,
          reference: b.reference,
          time: new Date(new Date(b.starts_at).getTime() + 2 * 3600_000)
            .toISOString()
            .slice(11, 16),
        },
        `bookrem-${b.id}`,
      );
  }
  // Burial anniversaries (remembrance; consent required).
  const md = today.slice(5);
  const { data: burials } = await svc
    .from('cemetery_burials')
    .select('id, deceased_full_name, burial_date, sale_id, cemetery_sales(holder_purchaser_id)')
    .eq('org_id', orgId)
    .lt('burial_date', today)
    .limit(5000);
  for (const b of (burials ?? []) as unknown as {
    id: string;
    deceased_full_name: string;
    burial_date: string;
    cemetery_sales: { holder_purchaser_id: string } | null;
  }[]) {
    if (b.burial_date.slice(5) !== md || !b.cemetery_sales) continue;
    const { data: h } = await svc
      .from('cemetery_purchasers')
      .select(holderCols)
      .eq('id', b.cemetery_sales.holder_purchaser_id)
      .single();
    if (h)
      await send(
        'remembrance',
        h,
        { deceased: b.deceased_full_name },
        `remember-${b.id}-${today.slice(0, 4)}`,
      );
  }
  // Post-burial follow-up three days after a completed booking (surveys; consent required).
  const threeDaysAgo = new Date(Date.parse(`${today}T00:00:00Z`) - 3 * 86_400_000)
    .toISOString()
    .slice(0, 10);
  const { data: done } = await svc
    .from('cemetery_burial_bookings')
    .select('id, deceased_name, purchaser_id, starts_at')
    .eq('org_id', orgId)
    .eq('status', 'completed')
    .gte('starts_at', `${threeDaysAgo}T00:00:00+02:00`)
    .lt('starts_at', `${threeDaysAgo}T23:59:59+02:00`);
  for (const b of done ?? []) {
    if (!b.purchaser_id) continue;
    const { data: h } = await svc
      .from('cemetery_purchasers')
      .select(holderCols)
      .eq('id', b.purchaser_id)
      .single();
    if (h) await send('post_burial_survey', h, { deceased: b.deceased_name }, `survey-${b.id}`);
  }
  return { queued };
}
