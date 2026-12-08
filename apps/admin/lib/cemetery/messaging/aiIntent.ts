import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import { AiBudgetError, meteredAiCall, type ProviderUsage } from '@/lib/ai/costControl';
import {
  HANDOVER_REASONS,
  INTENT_KINDS,
  isLanguage,
  routeIntent,
  type HandoverReason,
  type Intent,
  type Language,
} from '@/lib/cemetery/messaging/assistant';

// The "understand" step of the assistant when an organisation has assistant_mode = 'ai' (migration 206). A language
// model may ONLY pick one of the assistant's intents and its arguments; the answer is still a reviewed template
// filled from database tools, so a model cannot state a price, a balance, a date or a booking status.
//
// Every call is metered and capped by migration 204 (budget, hard limit, rate limits, output-token cap). If the
// organisation has no budget, is over its limit, the provider fails, or the model returns anything that is not a
// valid intent, the deterministic keyword router answers instead -- the customer always gets a reply.
//
// What a model sees: the customer's latest message and up to three of their earlier messages in this conversation.
// Never the assistant's replies (which can contain balances) and never database records.
//
// PROVIDERS: only 'mock' exists. Choosing a model vendor and sending customer messages to it (offshore processing of
// personal information under POPIA) need the operator's written approval and a configured API key; the real provider
// is then added here with the official SDK (@anthropic-ai/sdk), registered in ai_model_prices first.

export interface IntentProvider {
  /** The model name recorded in the usage ledger; it must exist in ai_model_prices. */
  model: string;
  classify(input: ClassifyInput): Promise<{ intent: unknown; usage: ProviderUsage }>;
}

export interface ClassifyInput {
  text: string;
  language: Language;
  history: string[];
  maxOutputTokens: number;
  /** Approved answer topics the organisation has published (migration 212). */
  topics: { topic: string; question: string }[];
  /** Today's date in South Africa (YYYY-MM-DD), so "next Friday" can become a date. */
  today: string;
}

/** Deterministic stand-in for a model: the keyword router, reporting a token estimate at the zero 'mock' price so
 * the whole metering path (reserve, rate limits, ledger, alerts) is exercised without any external call. */
export const mockIntentProvider: IntentProvider = {
  model: 'mock',
  async classify({ text, history, topics, today }) {
    const prompt = [buildInstructions(topics, today), ...history, text].join('\n');
    return {
      intent: routeIntent(text),
      usage: { input_tokens: Math.ceil(prompt.length / 4), output_tokens: 24 },
    };
  },
};

/**
 * The provider for this process: CEMETERY_AI_PROVIDER = 'mock' (no external call) or 'anthropic' (the official SDK,
 * with ANTHROPIC_API_KEY set; see anthropicIntent.ts). Anything else, or a missing key, means no provider and the
 * keyword router answers. The real provider is loaded lazily so the SDK is never imported when it is not used.
 */
export async function getIntentProvider(
  env: Record<string, string | undefined> = process.env,
  model?: string | null,
): Promise<IntentProvider | null> {
  if (env.CEMETERY_AI_PROVIDER === 'mock') return mockIntentProvider;
  if (env.CEMETERY_AI_PROVIDER === 'anthropic' && env.ANTHROPIC_API_KEY?.trim()) {
    const { anthropicIntentProvider } = await import('@/lib/cemetery/messaging/anthropicIntent');
    return anthropicIntentProvider(
      model?.trim() || env.CEMETERY_AI_MODEL?.trim() || 'claude-haiku-5-5',
    );
  }
  return null;
}

/** The model's instructions. Stable text first, then the organisation's topics (so the prefix can be cached). */
export function buildInstructions(
  topics: { topic: string; question: string }[],
  today: string,
): string {
  return [
    'You route WhatsApp and SMS messages for a cemetery office in KwaZulu-Natal, South Africa. You never answer the',
    'customer yourself: you only choose ONE intent and its arguments, and the office system replies from its records.',
    `Intents: ${INTENT_KINDS.join(', ')}.`,
    'prices = package prices; quote {code} = cost breakdown for one package code; plots = plots open for sale;',
    'dates {date} = free burial times on a date; book {date, time, name} = request a burial appointment (only when',
    "date, time and the name of the deceased are all given); balance / graves = the customer's own account or grave",
    'numbers; verify {reference} = the customer gives a grave number such as A-012 to prove who they are;',
    'maintenance = the monthly maintenance fee; enquiry {message} = a sales or general request for staff to follow up;',
    'faq {topic} = a question one of the approved topics below answers; menu = greetings, thanks, unclear messages.',
    'handover {reason} = a person must take over. ALWAYS use handover when someone has died or is dying, for grief or',
    'distress, complaints, refunds, changing who owns a grave, exhumation, legal or police matters, urgent same-day',
    'burials, inability to pay, checking whether a booking is confirmed, or a dispute about a payment. Reasons:',
    `${HANDOVER_REASONS.join(', ')}.`,
    'Customers write in South African English, isiZulu, isiXhosa, Afrikaans, Sesotho or a mix, often with slang and',
    'spelling mistakes. Set language to the language of the message (en, zu, xh, af, st, tn, nso, ss, ve, ts, nr).',
    `Today is ${today} (Africa/Johannesburg). Write dates as YYYY-MM-DD and times as HH:MM (24-hour).`,
    'Package codes are short upper-case codes such as STD. If unsure, choose menu.',
    topics.length
      ? `Approved topics: ${topics.map((t) => `${t.topic} (${t.question})`).join('; ')}.`
      : 'There are no approved topics; never choose faq.',
  ].join(' ');
}

/** JSON schema for the model's answer (structured outputs: every object closes additionalProperties). */
export const INTENT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['kind', 'language'],
  properties: {
    kind: { type: 'string', enum: [...INTENT_KINDS] },
    language: {
      type: 'string',
      enum: ['en', 'zu', 'xh', 'af', 'st', 'tn', 'nso', 'ss', 've', 'ts', 'nr'],
    },
    reason: { type: 'string', enum: [...HANDOVER_REASONS] },
    topic: { type: 'string' },
    code: { type: 'string' },
    date: { type: 'string' },
    time: { type: 'string' },
    name: { type: 'string' },
    reference: { type: 'string' },
    message: { type: 'string' },
    otp: { type: 'string' },
  },
} as const;

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^\d{2}:\d{2}$/;
const CODE = /^[A-Z0-9][A-Z0-9_-]{0,29}$/;
const REF = /^[A-Za-z0-9][A-Za-z0-9-]{0,29}$/;

/** Strictly validate a model's output. Anything unexpected -> null (the keyword router is used instead). A faq topic
 * must be one the organisation has approved. */
export function validateIntent(value: unknown, allowedTopics?: readonly string[]): Intent | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  const str = (k: string, re: RegExp | null, max: number) => {
    const x = v[k];
    if (x === undefined || x === null || x === '') return undefined;
    if (typeof x !== 'string') return null;
    const s = x.trim();
    if (!s || s.length > max || (re && !re.test(s))) return null;
    return s;
  };
  switch (v.kind) {
    case 'handover': {
      const reason = v.reason;
      if (reason === undefined || reason === null) return { kind: 'handover', reason: 'requested' };
      return (HANDOVER_REASONS as readonly unknown[]).includes(reason)
        ? { kind: 'handover', reason: reason as HandoverReason }
        : null;
    }
    case 'faq': {
      const topic = str('topic', /^[a-z][a-z0-9_]{2,40}$/, 41);
      if (!topic || (allowedTopics && !allowedTopics.includes(topic))) return null;
      return { kind: 'faq', topic };
    }
    case 'plots':
    case 'menu':
    case 'prices':
    case 'balance':
    case 'graves':
    case 'maintenance':
      return { kind: v.kind };
    case 'quote': {
      const code = str('code', null, 30);
      if (code === null) return null;
      const upper = code?.toUpperCase();
      return upper && !CODE.test(upper) ? null : { kind: 'quote', code: upper };
    }
    case 'dates': {
      const date = str('date', DATE, 10);
      return date === null ? null : { kind: 'dates', date };
    }
    case 'otp': {
      const otp = str('otp', /^\d{6}$/, 6);
      return otp ? { kind: 'otp', otp } : null;
    }
    case 'verify': {
      const reference = str('reference', REF, 30);
      return reference === null ? null : { kind: 'verify', reference };
    }
    case 'book': {
      const date = str('date', DATE, 10);
      const time = str('time', TIME, 5);
      const name = str('name', null, 120);
      if (date === null || time === null || name === null) return null;
      return { kind: 'book', date, time, name };
    }
    case 'enquiry': {
      const message = str('message', null, 2000);
      return message === null ? null : { kind: 'enquiry', message };
    }
    default:
      return null;
  }
}

export interface Understanding {
  intent: Intent;
  via: 'ai' | 'rules';
  /** Why the keyword router answered when AI was requested. */
  fallback?: string;
  costZar?: number;
  /** The reply language the model detected, when the assistant has a catalogue for it. */
  language?: Language;
}

/** Decide the intent for one inbound message. */
export async function understand(input: {
  svc: SupabaseClient;
  orgId: string;
  conversationId: string;
  messageRef: string;
  text: string;
  language: Language;
  settings: { assistant_mode?: string | null; assistant_model?: string | null };
  provider?: IntentProvider | null;
}): Promise<Understanding> {
  const rules = (fallback?: string): Understanding => ({
    intent: routeIntent(input.text),
    via: 'rules',
    fallback,
  });
  if (input.settings.assistant_mode !== 'ai') return rules();
  // A one-time verification code is handled without the model: codes are never sent to an AI provider.
  if (/^\s*\d{6}\s*$/.test(input.text)) return rules('verification_code');
  const provider =
    input.provider === undefined
      ? await getIntentProvider(process.env, input.settings.assistant_model)
      : input.provider;
  if (!provider) return rules('no_provider');
  const model = provider.model;
  const history = await customerHistory(input.svc, input.conversationId);
  const topics = await approvedTopics(input.svc, input.conversationId);
  const today = new Date(Date.now() + 2 * 3_600_000).toISOString().slice(0, 10);
  try {
    const result = await meteredAiCall({
      svc: input.svc,
      orgId: input.orgId,
      feature: 'cemetery_assistant',
      model,
      requestRef: `assistant:${input.messageRef}`.slice(0, 120),
      call: async ({ maxOutputTokens }) => {
        const out = await provider.classify({
          text: input.text,
          language: input.language,
          history,
          maxOutputTokens,
          topics,
          today,
        });
        return { value: out.intent, usage: out.usage };
      },
    });
    const intent = validateIntent(
      result.value,
      topics.map((t) => t.topic),
    );
    if (!intent) return rules('invalid_model_output');
    const detected = (result.value as { language?: unknown } | null)?.language;
    return {
      intent,
      via: 'ai',
      costZar: result.costZar,
      language: isLanguage(detected) ? detected : undefined,
    };
  } catch (err) {
    if (err instanceof AiBudgetError) return rules(err.reason);
    console.error('[cemetery assistant] model call failed; using the keyword router', err);
    return rules('provider_error');
  }
}

/** The organisation's approved answer topics (migration 212); none means the model may not choose faq. */
async function approvedTopics(
  svc: SupabaseClient,
  conversationId: string,
): Promise<{ topic: string; question: string }[]> {
  const { data, error } = await svc.rpc('cemetery_assistant_faq_topics', {
    p_conversation_id: conversationId,
  });
  if (error || !Array.isArray(data)) return [];
  return data as { topic: string; question: string }[];
}

/** Up to three earlier customer messages (never assistant replies, never records). */
async function customerHistory(svc: SupabaseClient, conversationId: string): Promise<string[]> {
  const { data } = await svc
    .from('cemetery_messages')
    .select('body')
    .eq('conversation_id', conversationId)
    .eq('direction', 'inbound')
    .order('created_at', { ascending: false })
    .range(1, 3);
  return ((data ?? []) as { body: string }[]).map((m) => m.body.slice(0, 500)).reverse();
}
