import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';

// AI cost control (migration 204). EVERY model call goes through meteredAiCall(): the database decides first whether
// the organisation may call at all (budget configured and switched on, under its hard limit, within its rate
// limits), the call runs with the organisation's per-request output cap, and the real token usage the provider
// reports is then recorded at the model's price. Budgets are NextGen's platform settings, separate from the
// subscription price. Alerts at 80% / 100% of the allowance are e-mailed to AI_ALERT_EMAIL when configured.

export type AiBlockReason =
  | 'no_budget'
  | 'disabled'
  | 'unpriced_model'
  | 'hard_limit_reached'
  | 'rate_limited_minute'
  | 'rate_limited_day';

export class AiBudgetError extends Error {
  override readonly name = 'AiBudgetError';
  constructor(readonly reason: AiBlockReason) {
    super(`ai_blocked: ${reason}`);
  }
}

/** Token usage as the provider reports it (Anthropic Messages API `usage` field names). */
export interface ProviderUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
}

export interface MeteredResult<T> {
  value: T;
  costZar: number;
  spentZar: number;
  percent: number | null;
  newAlerts: number[];
}

export async function meteredAiCall<T>(input: {
  svc: SupabaseClient;
  orgId: string;
  feature: string;
  model: string;
  requestRef: string;
  call: (limits: { maxOutputTokens: number }) => Promise<{ value: T; usage: ProviderUsage }>;
}): Promise<MeteredResult<T>> {
  const { svc, orgId, feature, model, requestRef } = input;
  // The reservation (migration 208) counts this call against the rate limits and the hard limit while it is in
  // flight; recording the usage under the same request_ref settles it.
  const { data: reserve, error: reserveError } = await svc.rpc('ai_reserve_call', {
    p_org_id: orgId,
    p_feature: feature,
    p_model: model,
    p_request_ref: requestRef,
  });
  if (reserveError) throw new Error(`ai_reserve_failed: ${reserveError.message}`);
  if (!reserve?.allowed) throw new AiBudgetError(reserve?.reason as AiBlockReason);

  let outcome: { value: T; usage: ProviderUsage };
  try {
    outcome = await input.call({ maxOutputTokens: Number(reserve.max_output_tokens) });
  } catch (err) {
    // A failed call is recorded (no tokens) so failures and their rate are visible; the error propagates.
    await svc.rpc('ai_record_usage', {
      p_org_id: orgId,
      p_feature: feature,
      p_model: model,
      p_status: 'error',
      p_input_tokens: 0,
      p_output_tokens: 0,
      p_request_ref: requestRef,
    });
    throw err;
  }
  const u = outcome.usage;
  const { data: recorded, error: recordError } = await svc.rpc('ai_record_usage', {
    p_org_id: orgId,
    p_feature: feature,
    p_model: model,
    p_status: 'ok',
    p_input_tokens: u.input_tokens ?? 0,
    p_output_tokens: u.output_tokens ?? 0,
    p_cache_read_tokens: u.cache_read_input_tokens ?? 0,
    p_cache_write_tokens: u.cache_creation_input_tokens ?? 0,
    p_request_ref: requestRef,
  });
  if (recordError) throw new Error(`ai_record_failed: ${recordError.message}`);
  const newAlerts = (recorded?.new_alerts ?? []) as number[];
  if (newAlerts.length) await notifyAlerts(svc, orgId, newAlerts, recorded);
  return {
    value: outcome.value,
    costZar: Number(recorded?.cost_zar ?? 0),
    spentZar: Number(recorded?.spent_zar ?? 0),
    percent: recorded?.percent == null ? null : Number(recorded.percent),
    newAlerts,
  };
}

async function notifyAlerts(
  svc: SupabaseClient,
  orgId: string,
  thresholds: number[],
  recorded: { spent_zar?: number; percent?: number | null },
): Promise<void> {
  const to = process.env.AI_ALERT_EMAIL;
  if (!to) return;
  try {
    const { getEmailProvider, isEmailProviderConfigured } = await import('@/lib/providers/email');
    if (!isEmailProviderConfigured()) return;
    const top = Math.max(...thresholds);
    await getEmailProvider().send({
      orgId,
      toAddress: to,
      templateName: 'platform_ai_budget_alert',
      templateVars: {},
      subject: `[Proplyst] AI allowance ${top}% used (organisation ${orgId.slice(0, 8)})`,
      bodyText: [
        `An organisation has used ${recorded.percent ?? top}% of its monthly AI allowance.`,
        `Spent this month: R${Number(recorded.spent_zar ?? 0).toFixed(2)}.`,
        top >= 100
          ? 'Calls continue only up to the hard limit, if one is set; at the hard limit they stop.'
          : 'No action is taken automatically at this level.',
        '',
        'Details: Platform Admin -> AI usage.',
      ].join('\n'),
    });
    const period = new Date(Date.now() + 2 * 3_600_000).toISOString().slice(0, 7) + '-01';
    await svc
      .from('ai_budget_alerts')
      .update({ notified_at: new Date().toISOString() })
      .eq('org_id', orgId)
      .eq('period', period)
      .in('threshold', thresholds);
  } catch (err) {
    console.error('[ai] budget alert notification failed', err);
  }
}
