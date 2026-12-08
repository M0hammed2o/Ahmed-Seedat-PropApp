import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import {
  processBillingWebhookEvent,
  startPaymentMethodUpdateCheckout,
  startPlanChangeCheckout,
  startSubscriptionCheckout,
  startTrialActivationCheckout,
} from '../billing';

// TD-112 independent re-review: no card billing may be set up behind an approved offline arrangement (it would charge
// the card on top of the offline billing), and money a gateway reports anyway is recorded, never dropped, and flagged
// for reconciliation. Real local Supabase, mock billing provider, fictional data; no real payment is involved.

const SUPABASE_URL = 'http://127.0.0.1:54321';
const SERVICE_ROLE_KEY =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU';

let supabaseReachable = false;
try {
  supabaseReachable = (await fetch(`${SUPABASE_URL}/auth/v1/health`)).ok;
} catch {
  supabaseReachable = false;
}
const describeIfSupabase = supabaseReachable ? describe : describe.skip;

function sastDate(offsetDays: number): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Johannesburg' }).format(
    new Date(Date.now() + offsetDays * 86_400_000),
  );
}

describeIfSupabase('card billing behind an offline arrangement (real local Supabase)', () => {
  const serviceClient: SupabaseClient = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  let adminUserId: string;
  let planId: string;
  let orgId: string;
  let principalUserId: string;

  beforeAll(async () => {
    adminUserId = randomUUID();
    const { error } = await serviceClient.auth.admin.createUser({
      id: adminUserId,
      email: `offline-billing-admin-${adminUserId}@test.propertyvault.example`,
      email_confirm: true,
    } as never);
    if (error) throw error;
    const { error: adminError } = await serviceClient.from('platform_admin_users').insert({
      auth_user_id: adminUserId,
      role: 'super_admin',
      display_name: 'Fictional Billing Admin',
      is_active: true,
    });
    if (adminError) throw adminError;
    const { data: plan } = await serviceClient
      .from('plans')
      .select('id')
      .eq('code', 'professional_monthly')
      .single();
    planId = plan!.id;
  });

  afterAll(async () => {
    await serviceClient.from('platform_admin_users').delete().eq('auth_user_id', adminUserId);
  });

  async function approve(id: string) {
    const { error } = await serviceClient.rpc('approve_offline_commercial_arrangement', {
      p_org_id: id,
      p_kind: 'offline_billing',
      p_plan_id: planId,
      p_ends_on: sastDate(30),
      p_approval_reference: 'FICTIONAL-OFFLINE-BILLING-1',
      p_notes: null,
      p_actor_user_id: adminUserId,
    });
    if (error) throw error;
  }

  beforeEach(async () => {
    principalUserId = randomUUID();
    const { error: userError } = await serviceClient.auth.admin.createUser({
      id: principalUserId,
      email: `offline-billing-principal-${principalUserId}@test.propertyvault.example`,
      email_confirm: true,
    } as never);
    if (userError) throw userError;
    const { data: org, error: orgError } = await serviceClient
      .from('organizations')
      .insert({
        legal_name: `Offline Billing Vitest Org ${Date.now()}`,
        org_type: 'agency',
        commercial_setup_required: true,
      })
      .select('id')
      .single();
    if (orgError) throw orgError;
    orgId = org.id;
    await serviceClient.from('organization_members').insert({
      org_id: orgId,
      user_id: principalUserId,
      role: 'principal',
      status: 'active',
      joined_at: new Date().toISOString(),
    });
  });

  it('refuses every card checkout entry point and creates no payment row', async () => {
    await approve(orgId);
    const key = () => `offline-${randomUUID()}`;
    await expect(
      startPaymentMethodUpdateCheckout(serviceClient, { orgId, idempotencyKey: key() }),
    ).rejects.toThrow(/^offline_arrangement_active/);
    await expect(
      startSubscriptionCheckout(serviceClient, { orgId, planId, idempotencyKey: key() }),
    ).rejects.toThrow(/^offline_arrangement_active/);
    await expect(
      startTrialActivationCheckout(serviceClient, {
        orgId,
        principalUserId,
        planTier: 'professional',
        interval: 'monthly',
        idempotencyKey: key(),
      }),
    ).rejects.toThrow(/^offline_arrangement_active/);
    await expect(
      startPlanChangeCheckout(serviceClient, {
        orgId,
        billingPlanChangeId: randomUUID(),
        targetPlanId: planId,
        amountDueNow: 100,
        idempotencyKey: key(),
      }),
    ).rejects.toThrow(/^offline_arrangement_active/);
    const { data: payments } = await serviceClient
      .from('subscription_payments')
      .select('id')
      .eq('org_id', orgId);
    expect(payments).toEqual([]);
  });

  it('records a late gateway payment instead of dropping it, and flags it for reconciliation', async () => {
    // A checkout begun before the approval, which then lapsed (no longer pending, so the approval was allowed).
    const { data: sub, error: subError } = await serviceClient
      .from('organization_subscriptions')
      .insert({
        org_id: orgId,
        plan_id: planId,
        billing_cycle: 'monthly',
        current_period_start: sastDate(0),
        current_period_end: sastDate(30),
        status: 'trial',
      })
      .select('id')
      .single();
    if (subError) throw subError;
    const providerReference = `fictional-late-${orgId}`;
    const { data: lapsed, error: lapsedError } = await serviceClient
      .from('subscription_payments')
      .insert({
        org_id: orgId,
        subscription_id: sub.id,
        amount: 0,
        status: 'pending',
        provider_reference: providerReference,
      })
      .select('id')
      .single();
    if (lapsedError) throw lapsedError;
    await serviceClient
      .from('subscription_payments')
      .update({ status: 'failed' })
      .eq('id', lapsed.id);
    await approve(orgId);

    const { data: expected } = await serviceClient.rpc('org_subscription_expected_amount', {
      p_subscription_id: sub.id,
    });
    await processBillingWebhookEvent(serviceClient, {
      rawBody: JSON.stringify({
        providerEventId: `evt-late-${orgId}`,
        type: 'payment_succeeded',
        providerReference,
        orgId,
        amount: Number(expected),
        currency: 'ZAR',
      }),
      signatureHeader: 'test-signature',
    });

    const { data: paid } = await serviceClient
      .from('subscription_payments')
      .select('status, amount')
      .eq('org_id', orgId)
      .eq('status', 'paid');
    expect(paid).toHaveLength(1);
    const { data: flags } = await serviceClient
      .from('audit_events')
      .select('action, after')
      .eq('org_id', orgId)
      .eq('action', 'billing.card_payment_during_offline_arrangement');
    expect(flags).toHaveLength(1);
    expect(flags?.[0]?.after).toMatchObject({
      providerReference,
      arrangementKind: 'offline_billing',
    });
  });
});
