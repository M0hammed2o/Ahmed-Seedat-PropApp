import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import { AiBudgetError, meteredAiCall } from '@/lib/ai/costControl';
import { loadIntentClassifier, selectIntentClassifier } from '@/lib/ai/intentClassifier';
import { getAppUrl } from '@/lib/appUrl';
import { notifyPropertyStaff } from '@/lib/notify';
import { writeAuditEvent } from '@/lib/audit';
import { resolveOrgWhatsAppBranding, sendWhatsAppReply } from '@/lib/whatsappDispatch';
import {
  loadTenantMessagingSettings,
  type TenantMessagingSettings,
} from '@/lib/tenantMessagingSettings';
import {
  TENANT_INTENT_SCHEMA,
  applySafetyOverrides,
  buildTenantInstructions,
  routeTenantIntent,
  validateTenantIntent,
  type TenantIntent,
} from './intents';
import { replies } from './replies';
import {
  languageCommand,
  replyLanguage,
  ZULU_REPLIES_REVIEWED,
  type AssistantLanguage,
} from './i18n';
import { readContext, resolveFollowUp, saveContext, type ConversationContext } from './context';
import {
  createMaintenanceTicket,
  documentLink,
  getBalance,
  getLatestUtilityStatement,
  getNextPayment,
  listOpenTickets,
  listTenantDocuments,
  loadTenantContext,
  recordMaintenancePhoto,
  requestInspection,
  type TenantContext,
} from './tools';

// The tenant WhatsApp assistant: one turn per inbound message from a VERIFIED tenant (exactly one
// verified_phone_numbers match, resolved by the webhook). Steps: record the message in the tenant's conversation
// (idempotent on Meta's message id), apply the organisation's settings, rate limit and conversation state, understand
// the message (keyword rules, or a metered model choosing an intent), run the matching tool for THIS tenant only, and
// reply with a reviewed template. Every step is recorded (tenant_conversation_messages, assistant_actions, audit).
//
// Never throws to the webhook: Meta must get its 200 quickly, and a redelivery would only be skipped as already
// processed. A turn that fails part-way is visible in the staff inbox (the inbound row exists, the reply row says
// failed) and the conversation is handed to a person.

export interface TenantInbound {
  orgId: string;
  tenantId: string;
  phoneE164: string;
  providerMessageId: string;
  body: string | null;
  messageType: string | null;
  media: { id?: string; mimeType?: string; caption?: string } | null;
  whatsappMessageId: string | null;
}

export type TurnOutcome =
  | { status: 'duplicate' }
  | {
      status: 'recorded_only';
      why: 'assistant_off' | 'handover' | 'rate_limited' | 'no_tenant' | 'tenant_opted_out';
    }
  | { status: 'replied'; intent: string; via: 'rules' | 'ai'; replySent: boolean }
  | { status: 'failed' };

/** The provider for the tenant assistant's "understand" step: TENANT_AI_PROVIDER = 'mock' (no external call, zero
 * price) or any vendor registered in lib/ai/intentClassifier.ts whose credential is set (today: 'anthropic', needs
 * ANTHROPIC_API_KEY). Anything else: no model, keyword rules only. */
export function tenantAiProvider(
  env: Record<string, string | undefined> = process.env,
): string | null {
  return selectIntentClassifier(env.TENANT_AI_PROVIDER, env);
}

export async function understandTenantMessage(
  svc: SupabaseClient,
  input: {
    orgId: string;
    settings: TenantMessagingSettings;
    text: string;
    history: string[];
    requestRef: string;
  },
  env: Record<string, string | undefined> = process.env,
): Promise<{ intent: TenantIntent; via: 'rules' | 'ai' }> {
  const rules = routeTenantIntent(input.text);
  const provider = input.settings.assistantMode === 'ai' ? tenantAiProvider(env) : null;
  if (!provider) return { intent: rules, via: 'rules' };
  try {
    const model = provider === 'mock' ? 'mock' : input.settings.aiModel;
    const { value } = await meteredAiCall({
      svc,
      orgId: input.orgId,
      feature: 'tenant_assistant',
      model,
      requestRef: input.requestRef,
      call: async ({ maxOutputTokens }) => {
        const content = input.history.length
          ? `Earlier messages from this tenant (oldest first):\n${input.history.join('\n')}\n\nLatest message:\n${input.text}`
          : input.text;
        if (provider === 'mock') {
          return {
            value: rules as unknown,
            usage: {
              input_tokens: Math.ceil((buildTenantInstructions().length + content.length) / 4),
              output_tokens: 16,
            },
          };
        }
        const classify = await loadIntentClassifier(provider);
        const r = await classify({
          model,
          system: buildTenantInstructions(),
          schema: TENANT_INTENT_SCHEMA as unknown as Record<string, unknown>,
          content,
          maxOutputTokens,
        });
        return {
          value: r.refused ? ({ kind: 'handover', reason: 'other' } as unknown) : r.intent,
          usage: r.usage,
        };
      },
    });
    const valid = validateTenantIntent(value, input.text);
    if (!valid) return { intent: rules, via: 'rules' };
    return { intent: applySafetyOverrides(input.text, valid), via: 'ai' };
  } catch (err) {
    if (!(err instanceof AiBudgetError)) {
      console.error('[tenantAssistant] model call failed; using keyword rules', {
        message: err instanceof Error ? err.message : String(err),
      });
    }
    return { intent: rules, via: 'rules' };
  }
}

async function upsertConversation(
  svc: SupabaseClient,
  input: TenantInbound,
): Promise<{ id: string; state: string; context: ConversationContext }> {
  const now = new Date().toISOString();
  const { data, error } = await svc
    .from('tenant_conversations')
    .upsert(
      {
        org_id: input.orgId,
        tenant_id: input.tenantId,
        channel: 'whatsapp',
        phone_e164: input.phoneE164,
        last_inbound_at: now,
        last_message_at: now,
      },
      { onConflict: 'org_id,tenant_id,channel' },
    )
    .select('id, state, context, context_expires_at')
    .single();
  if (error) throw new Error(`conversation upsert failed: ${error.message}`);
  const context = readContext(data as { context?: unknown; context_expires_at?: string | null });
  if (data.state === 'closed') {
    // A tenant writing again reopens a closed thread with the assistant (and a fresh context).
    await svc
      .from('tenant_conversations')
      .update({ state: 'assistant', handover_reason: null, context: {}, context_expires_at: null })
      .eq('id', data.id);
    return { id: data.id as string, state: 'assistant', context: {} };
  }
  return { id: data.id as string, state: data.state as string, context };
}

async function recordOutbound(
  svc: SupabaseClient,
  input: {
    orgId: string;
    conversationId: string;
    body: string;
    intent: string | null;
    status: 'sent' | 'failed' | 'skipped';
    error?: string | null;
    whatsappMessageId?: string | null;
    sender?: 'assistant' | 'system';
  },
): Promise<void> {
  await svc.from('tenant_conversation_messages').insert({
    org_id: input.orgId,
    conversation_id: input.conversationId,
    direction: 'outbound',
    sender: input.sender ?? 'assistant',
    body: input.body.slice(0, 4096),
    intent: input.intent,
    status: input.status,
    error: input.error ?? null,
    whatsapp_message_id: input.whatsappMessageId ?? null,
  });
  await svc
    .from('tenant_conversations')
    .update({ last_message_at: new Date().toISOString() })
    .eq('id', input.conversationId);
}

async function handOver(
  svc: SupabaseClient,
  ctx: Pick<TenantContext, 'orgId' | 'tenantId' | 'tenantName'> & { propertyId: string | null },
  conversationId: string,
  reason: string,
): Promise<void> {
  await svc
    .from('tenant_conversations')
    .update({ state: 'handover', handover_reason: reason })
    .eq('id', conversationId);
  await svc.from('assistant_actions').insert({
    org_id: ctx.orgId,
    conversation_id: conversationId,
    tenant_id: ctx.tenantId,
    source: 'tenant_assistant',
    kind: 'handover',
    status: 'executed',
    payload: { reason },
    executed_at: new Date().toISOString(),
  });
  await notifyPropertyStaff(svc, {
    orgId: ctx.orgId,
    propertyId: ctx.propertyId,
    type: 'tenant_conversation_handover',
    title:
      reason === 'emergency'
        ? 'URGENT: tenant needs a person on WhatsApp'
        : 'Tenant needs a person on WhatsApp',
    body: `${ctx.tenantName} (${reason.replace('_', ' ')}). Open the conversation inbox to reply.`,
    relatedEntityType: 'tenant_conversation',
    relatedEntityId: conversationId,
  });
}

export async function handleTenantWhatsAppMessage(
  svc: SupabaseClient,
  input: TenantInbound,
  env: Record<string, string | undefined> = process.env,
): Promise<TurnOutcome> {
  let conversationId: string | null = null;
  try {
    const conversation = await upsertConversation(svc, input);
    conversationId = conversation.id;

    const isMedia = !!input.media?.id;
    // For media the provider's body is a label ("[image] caption"); the tenant's own words are the caption.
    const text = (isMedia ? (input.media?.caption ?? '') : (input.body ?? '')).trim();
    const { error: inboundError } = await svc.from('tenant_conversation_messages').insert({
      org_id: input.orgId,
      conversation_id: conversation.id,
      direction: 'inbound',
      sender: 'tenant',
      body: ((input.body ?? '').trim() || `[${input.messageType ?? 'message'}]`).slice(0, 4096),
      media: isMedia
        ? {
            type: input.messageType,
            mediaId: input.media?.id ?? null,
            mimeType: input.media?.mimeType ?? null,
          }
        : null,
      status: 'received',
      provider_message_id: input.providerMessageId,
      whatsapp_message_id: input.whatsappMessageId,
    });
    if (inboundError) {
      if (inboundError.code === '23505') return { status: 'duplicate' };
      throw new Error(`inbound record failed: ${inboundError.message}`);
    }

    const settings = await loadTenantMessagingSettings(svc, input.orgId);
    if (settings.assistantMode === 'off') return { status: 'recorded_only', why: 'assistant_off' };
    if (conversation.state === 'handover') return { status: 'recorded_only', why: 'handover' };

    // Inbound rate limit per conversation: beyond it the messages are kept for staff but not answered automatically.
    const since = new Date(Date.now() - 3_600_000).toISOString();
    const { count } = await svc
      .from('tenant_conversation_messages')
      .select('id', { count: 'exact', head: true })
      .eq('conversation_id', conversation.id)
      .eq('direction', 'inbound')
      .gte('created_at', since);
    if ((count ?? 0) > settings.inboundMessagesPerHour) {
      return { status: 'recorded_only', why: 'rate_limited' };
    }

    const ctx = await loadTenantContext(svc, input.orgId, input.tenantId);
    if (!ctx) return { status: 'recorded_only', why: 'no_tenant' };
    // The tenant's own communication preferences (migration 221): they can switch the assistant off
    // for themselves (staff still see every message), and choose a reply language.
    const { data: prefsRow } = await svc
      .from('tenant_communication_preferences')
      .select('assistant_enabled, preferred_language')
      .eq('tenant_id', input.tenantId)
      .maybeSingle();
    const prefs = prefsRow as {
      assistant_enabled: boolean;
      preferred_language: AssistantLanguage;
    } | null;
    if (prefs && prefs.assistant_enabled === false) {
      return { status: 'recorded_only', why: 'tenant_opted_out' };
    }
    const language = replyLanguage(prefs?.preferred_language);
    const { organizationName: org } = await resolveOrgWhatsAppBranding(svc, input.orgId);
    const firstName = ctx.tenantName.split(' ')[0] || ctx.tenantName;
    const app = getAppUrl();

    let intentName = 'menu';
    let via: 'rules' | 'ai' = 'rules';
    let reply = '';
    let nextContext: ConversationContext = { lastTicketId: conversation.context.lastTicketId };

    const chosenLanguage = !isMedia ? languageCommand(text) : null;
    if (chosenLanguage) {
      intentName = 'language';
      await svc.rpc('set_tenant_communication_preferences', {
        p_tenant_id: input.tenantId,
        p_prefs: { preferred_language: chosenLanguage },
      });
      reply = replies.languageSaved(org, chosenLanguage, ZULU_REPLIES_REVIEWED);
    } else if (isMedia && !text) {
      intentName = 'maintenance_photo';
      const photo = await recordMaintenancePhoto(svc, ctx, {
        mediaId: input.media?.id ?? null,
        mimeType: input.media?.mimeType ?? null,
        caption: input.media?.caption ?? null,
        conversationId: conversation.id,
        sourceMessageId: input.providerMessageId,
        ticketId: conversation.context.lastTicketId ?? null,
      });
      reply = replies.photoReceived(
        org,
        photo.ticketId === null ? 'no_ticket' : photo.stored ? 'stored' : 'noted',
      );
      if (photo.ticketId === null) nextContext = { ...nextContext, awaiting: 'repair_details' };
    } else {
      const { data: earlier } = await svc
        .from('tenant_conversation_messages')
        .select('body')
        .eq('conversation_id', conversation.id)
        .eq('direction', 'inbound')
        .neq('provider_message_id', input.providerMessageId)
        .order('created_at', { ascending: false })
        .limit(3);
      const history = ((earlier ?? []) as { body: string }[]).map((m) => m.body).reverse();
      // Follow-ups first (a menu number, the details after "what needs fixing?"), then the
      // keyword rules or the model for a message that stands on its own.
      const followUp = resolveFollowUp(text, conversation.context);
      let intent: TenantIntent | null = null;
      if (followUp?.kind === 'ask_repair_details') {
        intentName = 'ask_repair_details';
        reply = replies.askRepairDetails(org);
        nextContext = { ...nextContext, awaiting: 'repair_details' };
      } else if (followUp?.kind === 'intent') {
        intent = followUp.intent;
      } else {
        const understood = await understandTenantMessage(
          svc,
          {
            orgId: input.orgId,
            settings,
            text,
            history,
            requestRef: `tenant-turn:${input.providerMessageId}`,
          },
          env,
        );
        via = understood.via;
        intent = understood.intent;
      }
      if (intent) {
        intentName = intent.kind;
        const ran = await runIntent(svc, ctx, intent, {
          org,
          firstName,
          app,
          settings,
          conversationId: conversation.id,
          text,
          sourceMessageId: input.providerMessageId,
        });
        reply = ran.reply;
        if (ran.ticketId) nextContext = { ...nextContext, lastTicketId: ran.ticketId };
        if (intent.kind === 'menu') nextContext = { ...nextContext, awaiting: 'menu_choice' };
      }
      if (isMedia) {
        // A photo with a caption: the caption was handled above (a repair report creates the ticket
        // first), and the photo goes on that ticket, else on the tenant's most recent open request.
        await recordMaintenancePhoto(svc, ctx, {
          mediaId: input.media?.id ?? null,
          mimeType: input.media?.mimeType ?? null,
          caption: input.media?.caption ?? null,
          conversationId: conversation.id,
          sourceMessageId: input.providerMessageId,
          ticketId: nextContext.lastTicketId ?? null,
        });
      }
    }
    nextContext.lastIntent = intentName;
    await saveContext(svc, conversation.id, nextContext);

    const sent = await sendWhatsAppReply(svc, {
      orgId: input.orgId,
      toPhone: input.phoneE164,
      body: reply,
      relatedEntityType: 'tenant_conversation',
      relatedEntityId: conversation.id,
      actorUserId: null,
    });
    await recordOutbound(svc, {
      orgId: input.orgId,
      conversationId: conversation.id,
      body: reply,
      intent: intentName,
      status: sent.sent ? 'sent' : 'failed',
      error: sent.sent ? null : (sent.reason ?? 'send_failed'),
      whatsappMessageId: sent.whatsappMessageId ?? null,
    });
    await writeAuditEvent(svc, {
      orgId: input.orgId,
      actorUserId: null,
      actorType: via === 'ai' ? 'ai_assisted' : 'system',
      action: 'tenant_assistant_turn',
      entityType: 'tenant_conversations',
      entityId: conversation.id,
      after: { intent: intentName, via, replySent: sent.sent, language },
    });
    return { status: 'replied', intent: intentName, via, replySent: sent.sent };
  } catch (err) {
    console.error('[tenantAssistant] turn failed', {
      message: err instanceof Error ? err.message : String(err),
    });
    if (conversationId) {
      // Make the failure visible and put a person on it rather than leave the tenant unanswered silently.
      await Promise.resolve(
        svc
          .from('tenant_conversations')
          .update({ state: 'handover', handover_reason: 'assistant_error' })
          .eq('id', conversationId),
      ).catch(() => undefined);
      await notifyPropertyStaff(svc, {
        orgId: input.orgId,
        type: 'tenant_conversation_handover',
        title: 'Tenant WhatsApp message needs a reply',
        body: 'The assistant could not answer a tenant message. Open the conversation inbox.',
        relatedEntityType: 'tenant_conversation',
        relatedEntityId: conversationId,
      }).catch(() => undefined);
    }
    return { status: 'failed' };
  }
}

async function runIntent(
  svc: SupabaseClient,
  ctx: TenantContext,
  intent: TenantIntent,
  t: {
    org: string;
    firstName: string;
    app: string;
    settings: TenantMessagingSettings;
    conversationId: string;
    text: string;
    sourceMessageId: string;
  },
): Promise<{ reply: string; ticketId?: string }> {
  const reply = await runIntentReply(svc, ctx, intent, t);
  return typeof reply === 'string' ? { reply } : reply;
}

async function runIntentReply(
  svc: SupabaseClient,
  ctx: TenantContext,
  intent: TenantIntent,
  t: {
    org: string;
    firstName: string;
    app: string;
    settings: TenantMessagingSettings;
    conversationId: string;
    text: string;
    sourceMessageId: string;
  },
): Promise<string | { reply: string; ticketId?: string }> {
  const { org, app } = t;
  const propertyId = ctx.activeLease?.propertyId ?? null;
  switch (intent.kind) {
    case 'balance':
      return replies.balance(org, await getBalance(svc, ctx), `${app}/my-payments`);
    case 'next_payment':
      return replies.nextPayment(org, await getNextPayment(svc, ctx), `${app}/my-payments`);
    case 'payment_info':
      return replies.paymentInfo(org, `${app}/my-payments`);
    case 'payment_made':
      return replies.paymentMade(org, `${app}/my-payments`);
    case 'lease_info':
      if (!ctx.activeLease) {
        await handOver(svc, { ...ctx, propertyId }, t.conversationId, 'other');
        return replies.noActiveLease(org);
      }
      return replies.leaseInfo(org, ctx.activeLease, `${app}/my-lease`);
    case 'maintenance_report': {
      const outcome = await createMaintenanceTicket(svc, ctx, {
        summary: intent.summary,
        urgent: intent.urgent,
        conversationId: t.conversationId,
        requiresApproval: t.settings.maintenanceRequiresApproval,
        sourceMessageId: t.sourceMessageId,
      });
      if (outcome.kind === 'no_active_lease') {
        await handOver(svc, { ...ctx, propertyId }, t.conversationId, 'other');
        return replies.noActiveLease(org);
      }
      if (intent.urgent) await handOver(svc, { ...ctx, propertyId }, t.conversationId, 'emergency');
      if (outcome.kind === 'duplicate') {
        return { reply: replies.ticketDuplicate(org, outcome.summary), ticketId: outcome.ticketId };
      }
      if (outcome.kind === 'proposed') return replies.ticketProposed(org);
      return { reply: replies.ticketCreated(org, intent.urgent), ticketId: outcome.ticketId };
    }
    case 'maintenance_status':
      return replies.ticketStatus(org, await listOpenTickets(svc, ctx), `${app}/my-maintenance`);
    case 'documents': {
      const docs = await listTenantDocuments(svc, ctx);
      if (t.settings.documentLinksEnabled && docs.length > 0) {
        const links: { name: string; url: string }[] = [];
        for (const doc of docs.slice(0, 3)) {
          const url = await documentLink(svc, ctx, doc, t.conversationId);
          if (url) links.push({ name: doc.name, url });
        }
        if (links.length > 0) return replies.documentLinks(org, links);
      }
      return replies.documents(org, docs, `${app}/my-documents`);
    }
    case 'inspection':
      await requestInspection(svc, ctx, {
        conversationId: t.conversationId,
        requiresApproval: t.settings.inspectionRequiresApproval,
        text: t.text,
        sourceMessageId: t.sourceMessageId,
      });
      return replies.inspection(org, t.settings.inspectionRequiresApproval);
    case 'utility':
      return replies.utility(org, await getLatestUtilityStatement(svc, ctx));
    case 'handover':
      await handOver(svc, { ...ctx, propertyId }, t.conversationId, intent.reason);
      return replies.handover(org, intent.reason, t.settings.handoverMessage);
    case 'menu':
    default:
      return replies.menu(org, t.firstName);
  }
}
