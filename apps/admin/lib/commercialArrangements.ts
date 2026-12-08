import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';

// TD-112 (migration 244): reading an organisation's current approved offline arrangement on the server. The table
// has no client grants, so every read here uses the service-role client, and callers must already have decided that
// the caller may see this organisation's billing state.

export interface CurrentOfflineArrangement {
  kind: 'approved_trial' | 'offline_billing';
  endsOn: string;
  planId: string;
  /** True once the organisation is billed by card (a current subscription with a gateway token). */
  cardBilled: boolean;
}

export async function getCurrentOfflineArrangement(
  serviceClient: SupabaseClient,
  orgId: string,
): Promise<CurrentOfflineArrangement | null> {
  const { data, error } = await serviceClient
    .from('organization_commercial_arrangements')
    .select('kind, ends_on, plan_id')
    .eq('org_id', orgId)
    .is('superseded_at', null)
    .maybeSingle();
  if (error) throw new Error(`read offline arrangement: ${error.message}`);
  if (!data) return null;
  const { data: carded, error: cardError } = await serviceClient
    .from('organization_subscriptions')
    .select('id')
    .eq('org_id', orgId)
    .in('status', ['trial', 'active'])
    .not('provider_subscription_token', 'is', null)
    .limit(1);
  if (cardError) throw new Error(`read card billing state: ${cardError.message}`);
  return {
    kind: data.kind as CurrentOfflineArrangement['kind'],
    endsOn: data.ends_on as string,
    planId: data.plan_id as string,
    cardBilled: (carded?.length ?? 0) > 0,
  };
}

/** An arrangement that governs billing: current and not superseded by card billing. */
export async function getGoverningOfflineArrangement(
  serviceClient: SupabaseClient,
  orgId: string,
): Promise<CurrentOfflineArrangement | null> {
  const arrangement = await getCurrentOfflineArrangement(serviceClient, orgId);
  return arrangement && !arrangement.cardBilled ? arrangement : null;
}

export const OFFLINE_ARRANGEMENT_ACTIVE_MESSAGE =
  'offline_arrangement_active: this organisation is billed through an approved offline arrangement, so card payment cannot be started; contact Proplyst to change how it is billed';

/**
 * Refuses to start any card checkout while an offline arrangement governs billing: a gateway subscription set up
 * behind the arrangement would charge the card on top of the offline billing. The database refuses the same
 * (subscription_payments_offline_arrangement_guard, migration 244); this answers earlier, before the gateway call.
 */
export async function assertCardCheckoutAllowed(
  serviceClient: SupabaseClient,
  orgId: string,
): Promise<void> {
  if (await getGoverningOfflineArrangement(serviceClient, orgId)) {
    throw new Error(OFFLINE_ARRANGEMENT_ACTIVE_MESSAGE);
  }
}

/** The last day of the 7-day overdue grace period (expire_trials_and_suspend_overdue), as YYYY-MM-DD in SAST. */
export function graceEndDate(overdueSince: string | null): string | null {
  if (!overdueSince) return null;
  const end = new Date(new Date(overdueSince).getTime() + 7 * 24 * 60 * 60 * 1000);
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Johannesburg' }).format(end);
}
