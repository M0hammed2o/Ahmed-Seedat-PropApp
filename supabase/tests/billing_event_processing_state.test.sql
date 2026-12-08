-- Migration 188 (TD-80): a billing event is processed only when processing succeeds; a failed or abandoned attempt is
-- claimable again; a running attempt is not; the functions are service-role only. The end-to-end webhook behaviour
-- (failure -> retry -> applied once) is proven in apps/admin/lib/__tests__/billing.test.ts.

begin;
select plan(13);

insert into public.organizations (id, legal_name, org_type, status) values
  ('eb1a0000-0000-0000-0000-000000000001', 'Billing Event State Org', 'agency', 'active');

set local role service_role;

select is(public.claim_billing_event('eb1a0000-0000-0000-0000-000000000001', 'payfast', 'pf-1', 'payment_succeeded', '{}'),
          'claimed', 'first delivery is recorded and claimed');
select ok((select processed_at is null and processing_attempts = 1 and received_at is not null
             from public.billing_events where provider_event_id = 'pf-1'),
          'a claimed event is received but not processed');
select is(public.claim_billing_event('eb1a0000-0000-0000-0000-000000000001', 'payfast', 'pf-1', 'payment_succeeded', '{}'),
          'in_progress', 'a concurrent duplicate while the first is running is not claimed');

select ok(public.fail_billing_event('payfast', 'pf-1', 'billing_write_failed'), 'a failed attempt releases its claim');
select ok((select processed_at is null and processing_started_at is null and last_error_code = 'billing_write_failed'
             from public.billing_events where provider_event_id = 'pf-1'),
          'the failure is recorded with a short code and the event stays unprocessed');
select is(public.claim_billing_event('eb1a0000-0000-0000-0000-000000000001', 'payfast', 'pf-1', 'payment_succeeded', '{}'),
          'claimed', 'the gateway retry claims the failed event again (it is reprocessed, not "already processed")');

select ok(public.complete_billing_event('payfast', 'pf-1'), 'success marks the event processed');
select ok((select processed_at is not null and processing_attempts = 2 and last_error_code is null
             from public.billing_events where provider_event_id = 'pf-1'),
          'processed, two attempts, error cleared');
select is(public.claim_billing_event('eb1a0000-0000-0000-0000-000000000001', 'payfast', 'pf-1', 'payment_succeeded', '{}'),
          'already_processed', 'a redelivery after success is a no-op');

-- An attempt that died without releasing its claim is reclaimable after 5 minutes.
select public.claim_billing_event('eb1a0000-0000-0000-0000-000000000001', 'payfast', 'pf-2', 'payment_failed', '{}');
reset role;
update public.billing_events set processing_started_at = now() - interval '6 minutes' where provider_event_id = 'pf-2';
set local role service_role;
select is(public.claim_billing_event('eb1a0000-0000-0000-0000-000000000001', 'payfast', 'pf-2', 'payment_failed', '{}'),
          'claimed', 'an abandoned claim (older than 5 minutes) is claimed again');
reset role;

select ok(
  not has_function_privilege('authenticated', 'public.claim_billing_event(uuid, text, text, public.billing_event_type, jsonb)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.claim_billing_event(uuid, text, text, public.billing_event_type, jsonb)', 'EXECUTE')
  and not has_function_privilege('authenticated', 'public.complete_billing_event(text, text)', 'EXECUTE')
  and not has_function_privilege('authenticated', 'public.fail_billing_event(text, text, text)', 'EXECUTE'),
  'the processing functions are not executable by signed-in users or anon'
);

-- Payment rows are unique per gateway event.
insert into public.organization_subscriptions (org_id, plan_id, status, billing_cycle, current_period_start, current_period_end)
select 'eb1a0000-0000-0000-0000-000000000001', id, 'active', 'monthly', current_date, current_date + 30 from public.plans limit 1;
insert into public.subscription_payments (org_id, subscription_id, amount, status, provider_reference, provider_event_id)
select 'eb1a0000-0000-0000-0000-000000000001', id, 499, 'paid', 'ref-1', 'pf-1' from public.organization_subscriptions
 where org_id = 'eb1a0000-0000-0000-0000-000000000001';
select throws_ok(
  $$ insert into public.subscription_payments (org_id, subscription_id, amount, status, provider_reference, provider_event_id)
     select 'eb1a0000-0000-0000-0000-000000000001', id, 499, 'paid', 'ref-1', 'pf-1' from public.organization_subscriptions
      where org_id = 'eb1a0000-0000-0000-0000-000000000001' $$,
  '23505', null, 'one gateway event cannot create two payment rows'
);
select lives_ok(
  $$ insert into public.subscription_payments (org_id, subscription_id, amount, status, provider_reference)
     select 'eb1a0000-0000-0000-0000-000000000001', id, 0, 'pending', 'ref-1' from public.organization_subscriptions
      where org_id = 'eb1a0000-0000-0000-0000-000000000001' $$,
  'rows without an event (checkouts not yet settled) are unaffected'
);

select * from finish();
rollback;
