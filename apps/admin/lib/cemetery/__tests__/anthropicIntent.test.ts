import { describe, expect, it, vi } from 'vitest';
import type Anthropic from '@anthropic-ai/sdk';
import { anthropicIntentProvider } from '@/lib/cemetery/messaging/anthropicIntent';
import {
  INTENT_SCHEMA,
  getIntentProvider,
  validateIntent,
} from '@/lib/cemetery/messaging/aiIntent';

// The real provider's request and response handling, with a fake SDK client (no network). What matters: the request
// uses structured outputs with the intent schema, thinking off and a small output cap; the reported usage (incl.
// cache tokens) is passed through for metering; refusals and cut-off answers become a handover, never a guess.

function fakeClient(response: Record<string, unknown>) {
  const create = vi.fn(async () => response);
  return { client: { messages: { create } } as unknown as Anthropic, create };
}

const input = {
  text: 'hi how much r ur packages',
  language: 'en' as const,
  history: ['earlier'],
  maxOutputTokens: 2000,
  topics: [{ topic: 'opening_hours', question: 'When are you open?' }],
  today: '2026-11-18',
};
const usage = {
  input_tokens: 812,
  output_tokens: 19,
  cache_read_input_tokens: 700,
  cache_creation_input_tokens: 0,
};

describe('anthropicIntentProvider', () => {
  it('asks for schema-constrained JSON with thinking off and a small output cap, and returns usage', async () => {
    const { client, create } = fakeClient({
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: '{"kind":"prices","language":"en"}' }],
      usage,
    });
    const out = await anthropicIntentProvider('claude-haiku-5-5', client).classify(input);
    expect(out.intent).toEqual({ kind: 'prices', language: 'en' });
    expect(out.usage).toEqual(usage);
    const req = (create.mock.calls[0] as unknown[])[0] as Record<string, any>;
    expect(req.model).toBe('claude-haiku-5-5');
    expect(req.max_tokens).toBe(300);
    expect(req.thinking).toEqual({ type: 'disabled' });
    expect(req.output_config.format).toEqual({ type: 'json_schema', schema: INTENT_SCHEMA });
    expect(req.system[0].cache_control).toEqual({ type: 'ephemeral' });
    expect(req.system[0].text).toContain('opening_hours (When are you open?)');
    expect(req.system[0].text).toContain('Today is 2026-11-18');
    expect(req.messages[0].content).toContain('Latest message:\nhi how much r ur packages');
  });

  it('turns a refusal or a cut-off answer into a handover', async () => {
    for (const stop of ['refusal', 'max_tokens']) {
      const { client } = fakeClient({ stop_reason: stop, content: [], usage });
      const out = await anthropicIntentProvider('claude-haiku-5-5', client).classify(input);
      expect(validateIntent(out.intent)).toEqual({ kind: 'handover', reason: 'other' });
    }
  });

  it('returns null for unparseable text, which the caller replaces with the keyword router', async () => {
    const { client } = fakeClient({
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: 'Sure! The price is R3000' }],
      usage,
    });
    const out = await anthropicIntentProvider('claude-haiku-5-5', client).classify(input);
    expect(out.intent).toBeNull();
    expect(validateIntent(out.intent)).toBeNull();
  });
});

describe('validateIntent (phase 2 intents)', () => {
  it('accepts only approved faq topics and known handover reasons', () => {
    expect(validateIntent({ kind: 'faq', topic: 'opening_hours' }, ['opening_hours'])).toEqual({
      kind: 'faq',
      topic: 'opening_hours',
    });
    expect(validateIntent({ kind: 'faq', topic: 'free_graves' }, ['opening_hours'])).toBeNull();
    expect(validateIntent({ kind: 'handover', reason: 'bereavement' })).toEqual({
      kind: 'handover',
      reason: 'bereavement',
    });
    expect(validateIntent({ kind: 'handover', reason: 'approve_transfer' })).toBeNull();
    expect(validateIntent({ kind: 'plots' })).toEqual({ kind: 'plots' });
  });
});

describe('getIntentProvider', () => {
  it('uses the real provider only when selected and a key is present', async () => {
    expect(await getIntentProvider({ CEMETERY_AI_PROVIDER: 'anthropic' })).toBeNull();
    const p = await getIntentProvider(
      { CEMETERY_AI_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'test-key-not-real' },
      'claude-haiku-5-5',
    );
    expect(p?.model).toBe('claude-haiku-5-5');
  });
});
