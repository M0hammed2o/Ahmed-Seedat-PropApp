import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { AiBudgetError, meteredAiCall } from '../costControl';

// The metering wrapper's contract (migration 204): nothing reaches the model unless the database allows it; the
// output cap comes from the budget; the provider's real usage (incl. cache tokens) is what gets recorded; failures
// are recorded and re-thrown. The database functions are the dependency and are stubbed; their own behaviour is
// covered by supabase/tests/ai_usage_cost_control.test.sql.

function stub(
  reserve: unknown,
  record: unknown = { cost_zar: 1, spent_zar: 2, percent: 20, new_alerts: [] },
) {
  const rpc = vi.fn(async (name: string) =>
    name === 'ai_reserve_call' ? { data: reserve, error: null } : { data: record, error: null },
  );
  return { client: { rpc } as unknown as SupabaseClient, rpc };
}

describe('meteredAiCall', () => {
  it('never calls the model when the database refuses, and says why', async () => {
    const { client } = stub({ allowed: false, reason: 'hard_limit_reached' });
    const call = vi.fn();
    await expect(
      meteredAiCall({
        svc: client,
        orgId: 'o',
        feature: 'assistant',
        model: 'mock',
        requestRef: 'r',
        call,
      }),
    ).rejects.toEqual(new AiBudgetError('hard_limit_reached'));
    expect(call).not.toHaveBeenCalled();
  });

  it('passes the budget output cap to the call and records the provider usage incl. cache tokens', async () => {
    const { client, rpc } = stub({ allowed: true, max_output_tokens: 800 });
    const call = vi.fn(async ({ maxOutputTokens }: { maxOutputTokens: number }) => ({
      value: `cap ${maxOutputTokens}`,
      usage: {
        input_tokens: 1200,
        output_tokens: 300,
        cache_read_input_tokens: 5000,
        cache_creation_input_tokens: 40,
      },
    }));
    const result = await meteredAiCall({
      svc: client,
      orgId: 'o',
      feature: 'assistant',
      model: 'claude-sonnet-5-5',
      requestRef: 'r1',
      call,
    });
    expect(result.value).toBe('cap 800');
    expect(rpc).toHaveBeenLastCalledWith('ai_record_usage', {
      p_org_id: 'o',
      p_feature: 'assistant',
      p_model: 'claude-sonnet-5-5',
      p_status: 'ok',
      p_input_tokens: 1200,
      p_output_tokens: 300,
      p_cache_read_tokens: 5000,
      p_cache_write_tokens: 40,
      p_request_ref: 'r1',
    });
    expect(result).toMatchObject({ costZar: 1, spentZar: 2, percent: 20, newAlerts: [] });
  });

  it('records a failed call and re-throws the error', async () => {
    const { client, rpc } = stub({ allowed: true, max_output_tokens: 800 });
    await expect(
      meteredAiCall({
        svc: client,
        orgId: 'o',
        feature: 'assistant',
        model: 'mock',
        requestRef: 'r2',
        call: async () => {
          throw new Error('provider down');
        },
      }),
    ).rejects.toThrow('provider down');
    expect(rpc).toHaveBeenLastCalledWith(
      'ai_record_usage',
      expect.objectContaining({ p_status: 'error', p_input_tokens: 0, p_request_ref: 'r2' }),
    );
  });
});
