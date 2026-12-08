-- TD-112 (migration 244): approved offline commercial arrangements. Fictional data only.
begin;
select plan(60);

-- Returns the error a statement raises, or 'no error'.
create function pg_temp.err_of(q text) returns text language plpgsql as $f$
begin
  execute q;
  return 'no error';
exception when others then
  return sqlerrm;
end
$f$;

insert into auth.users (id, email) values
  ('a2440000-0000-0000-0000-000000000001', 'm244-super@test.propertyvault.example'),
  ('a2440000-0000-0000-0000-000000000002', 'm244-support@test.propertyvault.example'),
  ('a2440000-0000-0000-0000-000000000003', 'm244-inactive-super@test.propertyvault.example'),
  ('a2440000-0000-0000-0000-000000000004', 'm244-principal@test.propertyvault.example');
insert into public.platform_admin_users (auth_user_id, role, display_name, is_active) values
  ('a2440000-0000-0000-0000-000000000001', 'super_admin', 'M244 Super', true),
  ('a2440000-0000-0000-0000-000000000002', 'support_admin', 'M244 Support', true),
  ('a2440000-0000-0000-0000-000000000003', 'super_admin', 'M244 Inactive', false);

select set_config('m244.pro', (select id::text from public.plans where code = 'professional_monthly'), false);
select set_config('m244.starter', (select id::text from public.plans where code = 'starter_monthly'), false);
select set_config('m244.inactive_plan', (select id::text from public.plans where not is_active order by code limit 1), false);
select set_config('m244.today', ((now() at time zone 'Africa/Johannesburg')::date)::text, false);

-- A: a new, gated organisation (like a self-service sign-up that never completed card setup).
insert into public.organizations (id, legal_name, org_type, status, commercial_setup_required, commercial_setup_completed_at)
values ('a244a000-0000-0000-0000-00000000000a', 'M244 Gated Org', 'agency', 'trial', true, null);
insert into public.organization_members (org_id, user_id, role, status, joined_at)
values ('a244a000-0000-0000-0000-00000000000a', 'a2440000-0000-0000-0000-000000000004', 'principal', 'active', now());
-- Six properties, so the Starter limit (5) is visible later.
insert into public.properties (org_id, nickname, address_line1, city)
select 'a244a000-0000-0000-0000-00000000000a', 'M244 Property ' || g, g || ' Example Road', 'Exampleville'
from generate_series(1, 6) g;

-- === Privileges ===
select ok(not has_function_privilege('anon', 'public.approve_offline_commercial_arrangement(uuid, text, uuid, date, text, text, uuid)', 'execute'), 'anon cannot approve an arrangement');
select ok(not has_function_privilege('authenticated', 'public.approve_offline_commercial_arrangement(uuid, text, uuid, date, text, text, uuid)', 'execute'), 'authenticated cannot approve an arrangement');
select ok(has_function_privilege('service_role', 'public.approve_offline_commercial_arrangement(uuid, text, uuid, date, text, text, uuid)', 'execute'), 'the service role can');
select ok(not has_table_privilege('authenticated', 'public.organization_commercial_arrangements', 'select'), 'authenticated cannot read arrangements');
select ok(not has_table_privilege('authenticated', 'public.organization_commercial_arrangements', 'insert'), 'authenticated cannot write arrangements');
select ok(not has_table_privilege('anon', 'public.organization_commercial_arrangements', 'select'), 'anon cannot read arrangements');
select ok((select relrowsecurity from pg_class where oid = 'public.organization_commercial_arrangements'::regclass), 'RLS is enabled on the table');
select is(public.org_commercially_active('a244a000-0000-0000-0000-00000000000a'), false, 'before approval the gated organisation is not commercially active');

-- === Who may approve ===
select throws_ok(
  $$select public.approve_offline_commercial_arrangement('a244a000-0000-0000-0000-00000000000a', 'offline_billing', current_setting('m244.pro')::uuid, current_setting('m244.today')::date + 30, 'APPROVAL-M244-1', null, 'a2440000-0000-0000-0000-000000000002')$$,
  '42501', null, 'a support_admin cannot approve');
select throws_ok(
  $$select public.approve_offline_commercial_arrangement('a244a000-0000-0000-0000-00000000000a', 'offline_billing', current_setting('m244.pro')::uuid, current_setting('m244.today')::date + 30, 'APPROVAL-M244-1', null, 'a2440000-0000-0000-0000-000000000003')$$,
  '42501', null, 'an inactive super_admin cannot approve');
select throws_ok(
  $$select public.approve_offline_commercial_arrangement('a244a000-0000-0000-0000-00000000000a', 'offline_billing', current_setting('m244.pro')::uuid, current_setting('m244.today')::date + 30, 'APPROVAL-M244-1', null, null)$$,
  '42501', null, 'an approval without an actor is refused');
select throws_ok(
  $$select public.approve_offline_commercial_arrangement('a244a000-0000-0000-0000-00000000000a', 'offline_billing', current_setting('m244.pro')::uuid, current_setting('m244.today')::date + 30, 'APPROVAL-M244-1', null, 'a2440000-0000-0000-0000-000000000004')$$,
  '42501', null, 'the organisation''s own principal cannot approve');

-- === Validation ===
select throws_like(
  $$select public.approve_offline_commercial_arrangement('a244a000-0000-0000-0000-00000000000a', 'free_forever', current_setting('m244.pro')::uuid, current_setting('m244.today')::date + 30, 'APPROVAL-M244-1', null, 'a2440000-0000-0000-0000-000000000001')$$,
  'invalid_kind%', 'an unknown kind is refused');
select throws_like(
  $$select public.approve_offline_commercial_arrangement('a244a000-0000-0000-0000-00000000000a', 'offline_billing', current_setting('m244.pro')::uuid, current_setting('m244.today')::date + 30, '  x ', null, 'a2440000-0000-0000-0000-000000000001')$$,
  'invalid_approval_reference%', 'a missing approval reference is refused');
select throws_like(
  $$select public.approve_offline_commercial_arrangement('a244a000-0000-0000-0000-00000000000a', 'offline_billing', current_setting('m244.pro')::uuid, current_setting('m244.today')::date - 1, 'APPROVAL-M244-1', null, 'a2440000-0000-0000-0000-000000000001')$$,
  'invalid_end_date%', 'an end date in the past is refused');
select throws_like(
  $$select public.approve_offline_commercial_arrangement('a244a000-0000-0000-0000-00000000000a', 'approved_trial', current_setting('m244.pro')::uuid, current_setting('m244.today')::date + 93, 'APPROVAL-M244-1', null, 'a2440000-0000-0000-0000-000000000001')$$,
  'invalid_end_date%', 'an approved trial longer than 92 days is refused');
select throws_like(
  $$select public.approve_offline_commercial_arrangement('a244a000-0000-0000-0000-00000000000a', 'offline_billing', current_setting('m244.pro')::uuid, current_setting('m244.today')::date + 367, 'APPROVAL-M244-1', null, 'a2440000-0000-0000-0000-000000000001')$$,
  'invalid_end_date%', 'offline billing longer than 366 days is refused');
select throws_like(
  $$select public.approve_offline_commercial_arrangement('a244a000-0000-0000-0000-00000000000a', 'offline_billing', current_setting('m244.inactive_plan')::uuid, current_setting('m244.today')::date + 30, 'APPROVAL-M244-1', null, 'a2440000-0000-0000-0000-000000000001')$$,
  'plan_not_available%', 'an inactive plan is refused');
select is((select count(*)::int from public.organization_commercial_arrangements where org_id = 'a244a000-0000-0000-0000-00000000000a'), 0, 'refused calls recorded nothing');

-- === Approve offline billing on Professional ===
select isnt(
  (select (public.approve_offline_commercial_arrangement('a244a000-0000-0000-0000-00000000000a', 'offline_billing', current_setting('m244.pro')::uuid, current_setting('m244.today')::date + 30, '  APPROVAL-M244-1  ', 'Invoice and EFT, agreed in writing', 'a2440000-0000-0000-0000-000000000001')).id),
  null, 'a super_admin approves offline billing');
select is(public.org_commercially_active('a244a000-0000-0000-0000-00000000000a'), true, 'the organisation is now commercially active');
select results_eq(
  $$select status::text, commercial_setup_completed_at is not null from public.organizations where id = 'a244a000-0000-0000-0000-00000000000a'$$,
  $$values ('active', true)$$, 'status is active and commercial setup is complete (the billing-setup redirect no longer applies)');
select results_eq(
  $$select approval_reference, starts_on, ends_on, approved_by from public.organization_commercial_arrangements where org_id = 'a244a000-0000-0000-0000-00000000000a' and superseded_at is null$$,
  $$values ('APPROVAL-M244-1'::text, current_setting('m244.today')::date, current_setting('m244.today')::date + 30, 'a2440000-0000-0000-0000-000000000001'::uuid)$$,
  'the arrangement records the trimmed reference, the period and the approver');
select results_eq(
  $$select plan_id, status::text, current_period_end, next_payment_date from public.organization_subscriptions where org_id = 'a244a000-0000-0000-0000-00000000000a' and status in ('trial', 'active')$$,
  $$values (current_setting('m244.pro')::uuid, 'active'::text, current_setting('m244.today')::date + 30, null::date)$$,
  'one current subscription row on the approved plan, ending with the arrangement, with no next payment date');
select is(public.org_property_limit('a244a000-0000-0000-0000-00000000000a'), 15, 'the Professional property limit applies');
select is(public.org_staff_seat_limit('a244a000-0000-0000-0000-00000000000a'), 5, 'the Professional staff limit applies');
select is((select count(*)::int from public.subscription_payments where org_id = 'a244a000-0000-0000-0000-00000000000a'), 0, 'no payment row was created');
select is((select count(*)::int from public.subscription_invoices where org_id = 'a244a000-0000-0000-0000-00000000000a'), 0, 'no invoice was created');

-- === No card checkout can start behind the arrangement (independent re-review) ===
select throws_like(
  $$insert into public.subscription_payments (org_id, subscription_id, amount, status, purpose)
    select 'a244a000-0000-0000-0000-00000000000a', id, 0, 'pending', 'payment_method_update'
    from public.organization_subscriptions where org_id = 'a244a000-0000-0000-0000-00000000000a' and status in ('trial', 'active')$$,
  'offline_arrangement_active%', 'a payment-method-update checkout is refused while the arrangement governs billing');
select throws_like(
  $$insert into public.subscription_payments (org_id, subscription_id, amount, status, purpose)
    select 'a244a000-0000-0000-0000-00000000000a', id, 699, 'pending', 'subscription_charge'
    from public.organization_subscriptions where org_id = 'a244a000-0000-0000-0000-00000000000a' and status in ('trial', 'active')$$,
  'offline_arrangement_active%', 'a subscription checkout is refused too');
select lives_ok(
  $$insert into public.subscription_payments (org_id, subscription_id, amount, status, purpose, provider_reference)
    select 'a244a000-0000-0000-0000-00000000000a', id, 699, 'paid', 'subscription_charge', 'fictional-late-itn'
    from public.organization_subscriptions where org_id = 'a244a000-0000-0000-0000-00000000000a' and status in ('trial', 'active')$$,
  'money the gateway reports is still recorded (never dropped), for reconciliation');
delete from public.subscription_payments where provider_reference = 'fictional-late-itn';
select results_eq(
  $$select actor_user_id, after->>'approvalReference', after->>'planCode' from public.audit_events where org_id = 'a244a000-0000-0000-0000-00000000000a' and action = 'organization.commercial_arrangement_approved'$$,
  $$values ('a2440000-0000-0000-0000-000000000001'::uuid, 'APPROVAL-M244-1'::text, 'professional_monthly'::text)$$,
  'the approval is audited with the actor, reference and plan');

-- === Renewal on Starter supersedes, keeps one current row, and applies the lower limit ===
select isnt(
  (select (public.approve_offline_commercial_arrangement('a244a000-0000-0000-0000-00000000000a', 'offline_billing', current_setting('m244.starter')::uuid, current_setting('m244.today')::date + 365, 'APPROVAL-M244-2', null, 'a2440000-0000-0000-0000-000000000001')).id),
  null, 'a renewal on Starter is approved');
select results_eq(
  $$select count(*)::int, count(*) filter (where superseded_at is null)::int, count(*) filter (where superseded_by is not null)::int from public.organization_commercial_arrangements where org_id = 'a244a000-0000-0000-0000-00000000000a'$$,
  $$values (2, 1, 1)$$, 'the history keeps both approvals; exactly one is current and the old one points to it');
select is((select count(*)::int from public.organization_subscriptions where org_id = 'a244a000-0000-0000-0000-00000000000a'), 1, 'the current subscription row was updated, not duplicated');
select is((select count(*)::int from public.properties where org_id = 'a244a000-0000-0000-0000-00000000000a' and restricted_by_plan), 1, 'the Starter limit (5 properties) restricts the sixth property');

-- === Expiry of offline billing: overdue first, suspended after the 7-day grace ===
update public.organization_commercial_arrangements
set starts_on = current_setting('m244.today')::date - 40, ends_on = current_setting('m244.today')::date - 1
where org_id = 'a244a000-0000-0000-0000-00000000000a' and superseded_at is null;
select results_eq(
  $$select reason from public.expire_trials_and_suspend_overdue() where org_id = 'a244a000-0000-0000-0000-00000000000a'$$,
  $$values ('offline_arrangement_expired'::text)$$, 'an expired offline arrangement is picked up by the lifecycle sweep');
select results_eq(
  $$select status::text, overdue_since > now() - interval '1 minute' from public.organizations where id = 'a244a000-0000-0000-0000-00000000000a'$$,
  $$values ('overdue', true)$$, 'the organisation is overdue, with the grace period starting now');
select is((select count(*)::int from public.expire_trials_and_suspend_overdue() where org_id = 'a244a000-0000-0000-0000-00000000000a'), 0, 'a second sweep inside the grace period changes nothing');
update public.organizations set overdue_since = now() - interval '8 days' where id = 'a244a000-0000-0000-0000-00000000000a';
select results_eq(
  $$select new_status::text, reason from public.expire_trials_and_suspend_overdue() where org_id = 'a244a000-0000-0000-0000-00000000000a'$$,
  $$values ('suspended'::text, 'overdue_grace_period_expired'::text)$$, 'after the grace period the existing step suspends it');

-- A suspended organisation can be reactivated by a new approval.
select isnt(
  (select (public.approve_offline_commercial_arrangement('a244a000-0000-0000-0000-00000000000a', 'offline_billing', current_setting('m244.pro')::uuid, current_setting('m244.today')::date + 30, 'APPROVAL-M244-3', null, 'a2440000-0000-0000-0000-000000000001')).id),
  null, 'a new approval reactivates a suspended organisation');
select results_eq(
  $$select status::text, overdue_since from public.organizations where id = 'a244a000-0000-0000-0000-00000000000a'$$,
  $$values ('active'::text, null::timestamptz)$$, 'status is active again and the overdue clock is cleared');

-- === Approved trial ===
insert into public.organizations (id, legal_name, org_type, status, commercial_setup_required, commercial_setup_completed_at, trial_reminder_sent_at)
values ('a244b000-0000-0000-0000-00000000000b', 'M244 Trial Org', 'agency', 'trial', true, null, now());
-- A plan-change quote opened before the approval.
insert into public.billing_change_quotes (id, org_id, requested_by, target_plan_id, change_type, amount_due_now, effective_at, expires_at)
values ('a244b000-0000-0000-0000-0000000000b9', 'a244b000-0000-0000-0000-00000000000b', 'a2440000-0000-0000-0000-000000000004',
        current_setting('m244.pro')::uuid, 'upgrade', 0, now(), now() + interval '15 minutes');
select isnt(
  (select (public.approve_offline_commercial_arrangement('a244b000-0000-0000-0000-00000000000b', 'approved_trial', current_setting('m244.pro')::uuid, current_setting('m244.today')::date + 60, 'APPROVAL-M244-TRIAL', null, 'a2440000-0000-0000-0000-000000000001')).id),
  null, 'a super_admin approves a 60-day trial');
select results_eq(
  $$select status::text, trial_ends_at, trial_reminder_sent_at from public.organizations where id = 'a244b000-0000-0000-0000-00000000000b'$$,
  $$values ('trial'::text, ((current_setting('m244.today')::date + 61)::timestamp at time zone 'Africa/Johannesburg'), null::timestamptz)$$,
  'the trial ends at the end of the approved last day (South African time) and the reminder can fire again');
select ok((select expires_at <= now() from public.billing_change_quotes where id = 'a244b000-0000-0000-0000-0000000000b9'),
  'the approval expires a plan-change quote opened before it');
select throws_like(
  $$select public.create_plan_change_quote('a244b000-0000-0000-0000-00000000000b', current_setting('m244.starter')::uuid)$$,
  'offline_arrangement_plan_change%', 'a self-service plan change is refused while the arrangement is current');
update public.organizations set trial_ends_at = now() - interval '1 minute' where id = 'a244b000-0000-0000-0000-00000000000b';
select results_eq(
  $$select reason from public.expire_trials_and_suspend_overdue() where org_id = 'a244b000-0000-0000-0000-00000000000b'$$,
  $$values ('trial_expired'::text)$$, 'the existing trial step suspends an expired approved trial');

-- === Refusals that protect card billing and archived organisations ===
insert into public.organizations (id, legal_name, org_type, status, commercial_setup_completed_at)
values ('a244c000-0000-0000-0000-00000000000c', 'M244 Card Org', 'agency', 'active', now());
insert into public.organization_subscriptions (org_id, plan_id, billing_cycle, current_period_start, current_period_end, status, provider_subscription_token)
values ('a244c000-0000-0000-0000-00000000000c', current_setting('m244.pro')::uuid, 'monthly', current_date, current_date + 30, 'active', 'fictional-token-1');
select throws_like(
  $$select public.approve_offline_commercial_arrangement('a244c000-0000-0000-0000-00000000000c', 'offline_billing', current_setting('m244.pro')::uuid, current_setting('m244.today')::date + 30, 'APPROVAL-M244-CARD', null, 'a2440000-0000-0000-0000-000000000001')$$,
  'card_billing_active%', 'an organisation billed by card is refused');

insert into public.organizations (id, legal_name, org_type, status, commercial_setup_required)
values ('a244d000-0000-0000-0000-00000000000d', 'M244 Pending Checkout Org', 'agency', 'trial', true);
insert into public.organization_subscriptions (id, org_id, plan_id, billing_cycle, current_period_start, current_period_end, status)
values ('a244d000-0000-0000-0000-0000000000d1', 'a244d000-0000-0000-0000-00000000000d', current_setting('m244.pro')::uuid, 'monthly', current_date, current_date + 30, 'trial');
insert into public.subscription_payments (org_id, subscription_id, amount, status)
values ('a244d000-0000-0000-0000-00000000000d', 'a244d000-0000-0000-0000-0000000000d1', 699, 'pending');
select throws_like(
  $$select public.approve_offline_commercial_arrangement('a244d000-0000-0000-0000-00000000000d', 'offline_billing', current_setting('m244.pro')::uuid, current_setting('m244.today')::date + 30, 'APPROVAL-M244-PENDING', null, 'a2440000-0000-0000-0000-000000000001')$$,
  'checkout_pending%', 'an organisation with a card checkout in flight is refused');

insert into public.organizations (id, legal_name, org_type, status)
values ('a244e000-0000-0000-0000-00000000000e', 'M244 Archived Org', 'agency', 'archived');
select throws_like(
  $$select public.approve_offline_commercial_arrangement('a244e000-0000-0000-0000-00000000000e', 'offline_billing', current_setting('m244.pro')::uuid, current_setting('m244.today')::date + 30, 'APPROVAL-M244-ARCH', null, 'a2440000-0000-0000-0000-000000000001')$$,
  'organization_archived%', 'an archived organisation is refused');

-- An offline organisation that has since moved to card billing is left to the card lifecycle.
update public.organization_subscriptions set provider_subscription_token = 'fictional-token-2'
where org_id = 'a244a000-0000-0000-0000-00000000000a' and status in ('trial', 'active');
update public.organization_commercial_arrangements set starts_on = current_setting('m244.today')::date - 40, ends_on = current_setting('m244.today')::date - 1
where org_id = 'a244a000-0000-0000-0000-00000000000a' and superseded_at is null;
select is((select count(*)::int from public.expire_trials_and_suspend_overdue() where org_id = 'a244a000-0000-0000-0000-00000000000a'), 0,
  'an expired arrangement does not touch an organisation now billed by card');

select ok(pg_temp.err_of($$select public.create_plan_change_quote('a244a000-0000-0000-0000-00000000000a', current_setting('m244.starter')::uuid)$$)
  not like 'offline_arrangement_plan_change%', 'once billed by card, the arrangement no longer blocks plan changes');
select ok(pg_temp.err_of($$select public.create_plan_change_quote('a244c000-0000-0000-0000-00000000000c', current_setting('m244.starter')::uuid)$$)
  not like 'offline_arrangement_plan_change%', 'an organisation without an arrangement is unaffected');

select lives_ok(
  $$insert into public.subscription_payments (org_id, subscription_id, amount, status, purpose)
    select 'a244a000-0000-0000-0000-00000000000a', id, 0, 'pending', 'payment_method_update'
    from public.organization_subscriptions where org_id = 'a244a000-0000-0000-0000-00000000000a' and status in ('trial', 'active')$$,
  'once billed by card, a payment-method update can start');
select lives_ok(
  $$insert into public.subscription_payments (org_id, subscription_id, amount, status)
    values ('a244d000-0000-0000-0000-00000000000d', 'a244d000-0000-0000-0000-0000000000d1', 699, 'pending')$$,
  'an organisation without an arrangement is unaffected');
select ok(not has_function_privilege('anon', 'public.subscription_payments_offline_arrangement_guard()', 'execute'),
  'the guard function is not executable by anon');

-- === Import staging payload cap (independent re-review) ===
insert into public.organizations (id, legal_name, org_type, status, commercial_setup_completed_at)
values ('a244f100-0000-0000-0000-00000000000f', 'M244 Import Org', 'agency', 'active', now());
insert into public.organization_members (org_id, user_id, role, status, joined_at)
values ('a244f100-0000-0000-0000-00000000000f', 'a2440000-0000-0000-0000-000000000004', 'principal', 'active', now());
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a2440000-0000-0000-0000-000000000004","role":"authenticated"}', true);
select throws_like(
  $$select public.stage_rental_schedule_import('a244f100-0000-0000-0000-00000000000f', 'fictional.xlsx', repeat('a', 64), 'Sheet1',
      null, date '2026-10-01', 'test', jsonb_build_object('padding', repeat('x', 17 * 1024 * 1024)), '[]'::jsonb, '[]'::jsonb)$$,
  'payload_too_large%', 'a payload above 16 MB is refused');
select is(
  (public.stage_rental_schedule_import('a244f100-0000-0000-0000-00000000000f', 'fictional.xlsx', repeat('b', 64), 'Sheet1',
      null, date '2026-10-01', 'test', '{}'::jsonb, '[]'::jsonb, '[]'::jsonb))->>'status',
  'staged', 'a normal payload still stages');
select throws_like(
  $$select public.stage_rental_schedule_import('a244c000-0000-0000-0000-00000000000c', 'fictional.xlsx', repeat('c', 64), 'Sheet1',
      null, date '2026-10-01', 'test', '{}'::jsonb, '[]'::jsonb, '[]'::jsonb)$$,
  'insufficient_permission%', 'a principal cannot stage into an organisation it does not belong to');
reset role;
select is((select count(*)::int from public.rental_schedule_imports where org_id = 'a244c000-0000-0000-0000-00000000000c'), 0,
  'nothing was staged into the other organisation');

select * from finish();
rollback;
