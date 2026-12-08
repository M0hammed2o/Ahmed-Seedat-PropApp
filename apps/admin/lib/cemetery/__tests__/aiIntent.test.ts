import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  getIntentProvider,
  mockIntentProvider,
  understand,
  validateIntent,
  type IntentProvider,
} from '@/lib/cemetery/messaging/aiIntent';

// The model may only choose an intent; anything else falls back to the keyword router. Budget refusals and provider
// failures never leave the customer without an answer, and the model never sees assistant replies or records.

function svc(reserve: unknown, history: string[] = []) {
  const rpc = vi.fn(async (name: string) =>
    name === 'ai_reserve_call'
      ? { data: reserve, error: null }
      : { data: { cost_zar: 0.01, spent_zar: 1, percent: 1, new_alerts: [] }, error: null },
  );
  const range = vi.fn(async () => ({ data: history.map((body) => ({ body })), error: null }));
  const chain = {
    select: () => chain,
    eq: vi.fn(() => chain),
    order: () => chain,
    range,
  };
  return { client: { rpc, from: () => chain } as unknown as SupabaseClient, rpc, eq: chain.eq };
}

const base = { orgId: 'o', conversationId: 'c', messageRef: 'wa-1', language: 'en' as const };

describe('validateIntent', () => {
  it('accepts well-formed intents and normalises codes', () => {
    expect(validateIntent({ kind: 'quote', code: 'std' })).toEqual({ kind: 'quote', code: 'STD' });
    expect(validateIntent({ kind: 'dates', date: '2026-12-04' })).toEqual({
      kind: 'dates',
      date: '2026-12-04',
    });
    expect(validateIntent({ kind: 'balance', extra: 'ignored' })).toEqual({ kind: 'balance' });
  });

  it('rejects anything a model might invent', () => {
    expect(validateIntent({ kind: 'refund' })).toBeNull();
    expect(validateIntent({ kind: 'dates', date: 'next friday' })).toBeNull();
    expect(validateIntent({ kind: 'book', date: '2026-12-04', time: '9am', name: 'X' })).toBeNull();
    expect(validateIntent({ kind: 'quote', code: 'DROP TABLE' })).toBeNull();
    expect(validateIntent('prices')).toBeNull();
    expect(validateIntent(null)).toBeNull();
  });
});

describe('understand', () => {
  it('uses the keyword router when the organisation is in rules mode (no model call)', async () => {
    const { client, rpc } = svc({ allowed: true, max_output_tokens: 400 });
    const r = await understand({
      svc: client,
      ...base,
      text: 'PRICES',
      settings: { assistant_mode: 'rules' },
    });
    expect(r).toEqual({ intent: { kind: 'prices' }, via: 'rules', fallback: undefined });
    expect(rpc).not.toHaveBeenCalled();
  });

  it('meters a model call and uses its validated intent', async () => {
    const { client, rpc } = svc({ allowed: true, max_output_tokens: 400 });
    const provider: IntentProvider = {
      model: 'mock',
      classify: vi.fn(async ({ maxOutputTokens }) => ({
        intent: { kind: 'quote', code: 'std' },
        usage: { input_tokens: 300, output_tokens: maxOutputTokens > 0 ? 20 : 0 },
      })),
    };
    const r = await understand({
      svc: client,
      ...base,
      text: 'how much for the normal one',
      settings: { assistant_mode: 'ai', assistant_model: 'mock' },
      provider,
    });
    expect(r.via).toBe('ai');
    expect(r.intent).toEqual({ kind: 'quote', code: 'STD' });
    expect(provider.classify).toHaveBeenCalledWith(
      expect.objectContaining({ maxOutputTokens: 400 }),
    );
    expect(rpc).toHaveBeenCalledWith(
      'ai_record_usage',
      expect.objectContaining({ p_feature: 'cemetery_assistant', p_model: 'mock', p_status: 'ok' }),
    );
  });

  it('falls back to the keyword router when the budget refuses, without calling the model', async () => {
    const { client } = svc({ allowed: false, reason: 'hard_limit_reached' });
    const provider: IntentProvider = { model: 'mock', classify: vi.fn() };
    const r = await understand({
      svc: client,
      ...base,
      text: 'BALANCE',
      settings: { assistant_mode: 'ai', assistant_model: 'mock' },
      provider,
    });
    expect(r).toEqual({
      intent: { kind: 'balance' },
      via: 'rules',
      fallback: 'hard_limit_reached',
    });
    expect(provider.classify).not.toHaveBeenCalled();
  });

  it('falls back when the model returns something that is not an intent, or fails', async () => {
    const { client } = svc({ allowed: true, max_output_tokens: 400 });
    const invalid: IntentProvider = {
      model: 'mock',
      classify: async () => ({
        intent: { kind: 'refund' },
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
    };
    expect(
      await understand({
        svc: client,
        ...base,
        text: 'STAFF',
        settings: { assistant_mode: 'ai', assistant_model: 'mock' },
        provider: invalid,
      }),
    ).toMatchObject({
      intent: { kind: 'handover' },
      via: 'rules',
      fallback: 'invalid_model_output',
    });
    const failing: IntentProvider = {
      model: 'mock',
      classify: async () => {
        throw new Error('timeout');
      },
    };
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(
      await understand({
        svc: client,
        ...base,
        text: 'STAFF',
        settings: { assistant_mode: 'ai', assistant_model: 'mock' },
        provider: failing,
      }),
    ).toMatchObject({ via: 'rules', fallback: 'provider_error' });
    err.mockRestore();
  });

  it('sends the model only earlier customer messages', async () => {
    const { client, eq } = svc({ allowed: true, max_output_tokens: 400 }, [
      'most recent',
      'earlier',
    ]); // newest first, as queried
    const provider: IntentProvider = {
      model: 'mock',
      classify: vi.fn(async () => ({
        intent: { kind: 'menu' },
        usage: { input_tokens: 1, output_tokens: 1 },
      })),
    };
    await understand({
      svc: client,
      ...base,
      text: 'hi',
      settings: { assistant_mode: 'ai', assistant_model: 'mock' },
      provider,
    });
    expect(eq).toHaveBeenCalledWith('direction', 'inbound');
    expect(provider.classify).toHaveBeenCalledWith(
      expect.objectContaining({ history: ['earlier', 'most recent'] }),
    );
  });

  it('has no real provider unless explicitly configured (mock only)', async () => {
    expect(await getIntentProvider({})).toBeNull();
    expect(await getIntentProvider({ CEMETERY_AI_PROVIDER: 'anthropic' })).toBeNull();
    expect(await getIntentProvider({ CEMETERY_AI_PROVIDER: 'mock' })).toBe(mockIntentProvider);
    const out = await mockIntentProvider.classify({
      text: 'PRICES',
      language: 'en',
      history: [],
      maxOutputTokens: 400,
      topics: [],
      today: '2026-11-18',
    });
    expect(out.intent).toEqual({ kind: 'prices' });
    expect(out.usage.input_tokens).toBeGreaterThan(50);
  });
});
