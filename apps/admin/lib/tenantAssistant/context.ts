import type { SupabaseClient } from '@supabase/supabase-js';
import { isVagueRepair, routeTenantIntent, type TenantIntent } from './intents';

// Short-lived conversation context (tenant_conversations.context, migration 221) so follow-up
// messages work: a number answering the menu, the details of a repair after "what needs fixing?",
// and a photo sent right after a repair was logged. Context expires after CONTEXT_TTL_MINUTES and
// never carries facts -- only what the assistant is waiting for and the last ticket it created.
// Safety first: emergencies and requests for a person always win over any expected follow-up.

export const CONTEXT_TTL_MINUTES = 30;

export interface ConversationContext {
  awaiting?: 'menu_choice' | 'repair_details';
  lastTicketId?: string;
  lastIntent?: string;
}

export const MENU_CHOICES: Record<string, TenantIntent | 'ask_repair_details'> = {
  '1': { kind: 'balance' },
  '2': { kind: 'next_payment' },
  '3': 'ask_repair_details',
  '4': { kind: 'maintenance_status' },
  '5': { kind: 'lease_info' },
  '6': { kind: 'documents' },
  '7': { kind: 'handover', reason: 'requested' },
};

export function readContext(
  row: {
    context?: unknown;
    context_expires_at?: string | null;
  },
  now: Date = new Date(),
): ConversationContext {
  if (!row.context_expires_at || new Date(row.context_expires_at).getTime() < now.getTime()) {
    return {};
  }
  const c = (row.context ?? {}) as Record<string, unknown>;
  const out: ConversationContext = {};
  if (c.awaiting === 'menu_choice' || c.awaiting === 'repair_details') out.awaiting = c.awaiting;
  if (typeof c.lastTicketId === 'string') out.lastTicketId = c.lastTicketId;
  if (typeof c.lastIntent === 'string') out.lastIntent = c.lastIntent;
  return out;
}

export async function saveContext(
  svc: SupabaseClient,
  conversationId: string,
  context: ConversationContext,
  now: Date = new Date(),
): Promise<void> {
  await svc
    .from('tenant_conversations')
    .update({
      context,
      context_expires_at: new Date(now.getTime() + CONTEXT_TTL_MINUTES * 60_000).toISOString(),
    })
    .eq('id', conversationId);
}

export type FollowUp =
  { kind: 'intent'; intent: TenantIntent } | { kind: 'ask_repair_details' } | null;

/**
 * Decide how the latest message relates to the conversation so far. Returns null when the message
 * should be understood on its own (keyword rules or the model).
 */
export function resolveFollowUp(text: string, context: ConversationContext): FollowUp {
  const trimmed = text.trim();
  const rules = routeTenantIntent(trimmed);
  // Safety: an emergency or a request for a person is never reinterpreted as a menu answer.
  if (rules.kind === 'handover' || (rules.kind === 'maintenance_report' && rules.urgent)) {
    return { kind: 'intent', intent: rules };
  }
  if (context.awaiting === 'menu_choice' && /^[1-7]$/.test(trimmed)) {
    const choice = MENU_CHOICES[trimmed]!;
    return choice === 'ask_repair_details'
      ? { kind: 'ask_repair_details' }
      : { kind: 'intent', intent: choice };
  }
  if (context.awaiting === 'repair_details' && trimmed.length >= 3 && !/^[0-9]+$/.test(trimmed)) {
    // Whatever they say next is the repair description, unless it is clearly something else.
    if (rules.kind === 'maintenance_report' && !isVagueRepair(trimmed))
      return { kind: 'intent', intent: rules };
    if (rules.kind === 'menu' || rules.kind === 'maintenance_report') {
      return {
        kind: 'intent',
        intent: { kind: 'maintenance_report', summary: trimmed.slice(0, 200), urgent: false },
      };
    }
    return { kind: 'intent', intent: rules };
  }
  // A bare number with no menu pending: show the menu again rather than guess.
  if (/^[1-7]$/.test(trimmed)) return { kind: 'intent', intent: { kind: 'menu' } };
  if (rules.kind === 'maintenance_report' && !rules.urgent && isVagueRepair(trimmed)) {
    return { kind: 'ask_repair_details' };
  }
  return null;
}
