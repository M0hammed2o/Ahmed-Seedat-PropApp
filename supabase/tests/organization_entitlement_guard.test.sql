-- TD-77 (migration 186): organisation users must not be able to change paid-module switches, subscription status,
-- trial dates or any other Proplyst-controlled column of their own organisation -- enforced in the database, so a
-- direct REST call with the user's own JWT is refused, not just the settings form. Derived from the owner's Phase 0
-- requirement (2026-11-01) and the audit's reproduction (a manager set cemetery_enabled and trial_ends_at), not
-- from the trigger's code.

begin;
select plan(29);

insert into auth.users (id, email) values
  ('ed000000-0000-0000-0000-000000000001', 'guard-principal@test.propertyvault.example'),
  ('ed000000-0000-0000-0000-000000000002', 'guard-manager@test.propertyvault.example'),
  ('ed000000-0000-0000-0000-000000000003', 'guard-other-org@test.propertyvault.example');

-- Org A starts with commercial setup still required and an overdue clock running, so the attempts below are real
-- changes (writing a column back with its current value is not a change and is allowed -- tested separately).
insert into public.organizations (id, legal_name, org_type, status, trial_ends_at, overdue_since, commercial_setup_required) values
  ('ed1a0000-0000-0000-0000-000000000001', 'Guard Test Org A', 'agency', 'trial', now() + interval '10 days', now() - interval '2 days', true),
  ('ed1a0000-0000-0000-0000-000000000002', 'Guard Test Org B', 'agency', 'active', null, null, false);

insert into public.organization_members (org_id, user_id, role, status, joined_at) values
  ('ed1a0000-0000-0000-0000-000000000001', 'ed000000-0000-0000-0000-000000000001', 'principal', 'active', now()),
  ('ed1a0000-0000-0000-0000-000000000001', 'ed000000-0000-0000-0000-000000000002', 'manager', 'active', now()),
  ('ed1a0000-0000-0000-0000-000000000002', 'ed000000-0000-0000-0000-000000000003', 'principal', 'active', now());

-- ===== Manager of org A: every Proplyst-controlled column is refused =====
set local role authenticated;
set local "request.jwt.claim.sub" = 'ed000000-0000-0000-0000-000000000002';

select throws_ok(
  $$ update public.organizations set cemetery_enabled = true where id = 'ed1a0000-0000-0000-0000-000000000001' $$,
  '42501', null, 'manager cannot switch on the cemetery module'
);
select throws_ok(
  $$ update public.organizations set utilities_enabled = true where id = 'ed1a0000-0000-0000-0000-000000000001' $$,
  '42501', null, 'manager cannot switch on Smart Utilities'
);
select throws_ok(
  $$ update public.organizations set trial_ends_at = '2036-11-01' where id = 'ed1a0000-0000-0000-0000-000000000001' $$,
  '42501', null, 'manager cannot extend the trial (the audit reproduction)'
);
select throws_ok(
  $$ update public.organizations set status = 'active' where id = 'ed1a0000-0000-0000-0000-000000000001' $$,
  '42501', null, 'manager cannot change the subscription status'
);
select throws_ok(
  $$ update public.organizations set overdue_since = null where id = 'ed1a0000-0000-0000-0000-000000000001' $$,
  '42501', null, 'manager cannot clear the overdue clock'
);
select throws_ok(
  $$ update public.organizations set trial_reminder_sent_at = now() where id = 'ed1a0000-0000-0000-0000-000000000001' $$,
  '42501', null, 'manager cannot stamp the trial reminder'
);
select throws_ok(
  $$ update public.organizations set commercial_setup_required = false where id = 'ed1a0000-0000-0000-0000-000000000001' $$,
  '42501', null, 'manager cannot skip commercial setup'
);
select throws_ok(
  $$ update public.organizations set commercial_setup_completed_at = now() where id = 'ed1a0000-0000-0000-0000-000000000001' $$,
  '42501', null, 'manager cannot mark commercial setup complete'
);
select throws_ok(
  $$ update public.organizations set org_type = 'owner_managed' where id = 'ed1a0000-0000-0000-0000-000000000001' $$,
  '42501', null, 'manager cannot change the organisation type'
);
select throws_ok(
  $$ update public.organizations set legal_name = 'Renamed', cemetery_enabled = true where id = 'ed1a0000-0000-0000-0000-000000000001' $$,
  '42501', null, 'a mixed update (allowed + protected field) is refused as a whole'
);
select throws_like(
  $$ update public.organizations set cemetery_enabled = true, trial_ends_at = '2036-11-01' where id = 'ed1a0000-0000-0000-0000-000000000001' $$,
  '%cemetery_enabled, trial_ends_at%', 'the error names the refused columns'
);

-- Self-service profile fields keep working (the settings form must not break).
select lives_ok(
  $$ update public.organizations
        set legal_name = 'Guard Test Org A (Pty) Ltd', trading_name = 'Guard A', vat_no = '4000000001',
            support_phone = '+27100000000', invoice_footer = 'Thank you', management_fee_pct = 8.5,
            maintenance_reserve_pct = 2
      where id = 'ed1a0000-0000-0000-0000-000000000001' $$,
  'manager can still edit the self-service profile fields'
);
select is(
  (select legal_name from public.organizations where id = 'ed1a0000-0000-0000-0000-000000000001'),
  'Guard Test Org A (Pty) Ltd', 'the profile edit was applied'
);
-- Re-saving an unchanged protected value is not a change, so a full-row save from a form is not refused.
select lives_ok(
  $$ update public.organizations set status = status, cemetery_enabled = cemetery_enabled, invoice_notes_default = 'Net 7'
      where id = 'ed1a0000-0000-0000-0000-000000000001' $$,
  'writing a protected column back with its current value is allowed'
);

-- ===== Principal of org A: also refused (the principal is an org user, not Proplyst) =====
set local "request.jwt.claim.sub" = 'ed000000-0000-0000-0000-000000000001';
select throws_ok(
  $$ update public.organizations set cemetery_enabled = true where id = 'ed1a0000-0000-0000-0000-000000000001' $$,
  '42501', null, 'principal cannot switch on the cemetery module'
);
select throws_ok(
  $$ update public.organizations set trial_ends_at = now() + interval '5 years' where id = 'ed1a0000-0000-0000-0000-000000000001' $$,
  '42501', null, 'principal cannot extend the trial'
);
select throws_ok(
  $$ update public.organizations set status = 'active', overdue_since = null where id = 'ed1a0000-0000-0000-0000-000000000001' $$,
  '42501', null, 'principal cannot reactivate the subscription'
);

-- ===== Other organisation: still unreachable (RLS), nothing changes =====
set local "request.jwt.claim.sub" = 'ed000000-0000-0000-0000-000000000003';
update public.organizations set legal_name = 'Hijacked' where id = 'ed1a0000-0000-0000-0000-000000000001';
reset role;
select is(
  (select legal_name from public.organizations where id = 'ed1a0000-0000-0000-0000-000000000001'),
  'Guard Test Org A (Pty) Ltd', 'a principal of another organisation still cannot touch org A'
);

-- Nothing protected moved through any of the refused attempts.
select results_eq(
  $$ select cemetery_enabled, utilities_enabled, status::text, commercial_setup_required
       from public.organizations where id = 'ed1a0000-0000-0000-0000-000000000001' $$,
  $$ values (false, false, 'trial', true) $$,
  'org A module switches and status are unchanged after every refused attempt'
);
select ok(
  (select trial_ends_at < now() + interval '11 days' and overdue_since is not null
     from public.organizations where id = 'ed1a0000-0000-0000-0000-000000000001'),
  'org A trial end date and overdue clock are unchanged'
);

-- ===== Legitimate billing paths keep working =====
set local role service_role;
select lives_ok(
  $$ update public.organizations set cemetery_enabled = true, status = 'active', overdue_since = null
      where id = 'ed1a0000-0000-0000-0000-000000000001' $$,
  'the service role (billing webhook, super-admin, seeder) can change module switches and status'
);
select lives_ok(
  $$ select public.activate_trial_after_payment('ed1a0000-0000-0000-0000-000000000002', 30) $$,
  'the SECURITY DEFINER trial activation path still sets the trial clock'
);
reset role;
select ok(
  (select trial_ends_at is not null and commercial_setup_completed_at is not null
     from public.organizations where id = 'ed1a0000-0000-0000-0000-000000000002'),
  'trial activation wrote trial_ends_at and commercial_setup_completed_at'
);
select lives_ok(
  $$ update public.organizations set cemetery_enabled = false where id = 'ed1a0000-0000-0000-0000-000000000001' $$,
  'migrations / the database owner are unaffected'
);

-- ===== System billing functions: service role only =====
select ok(
  not has_function_privilege('anon', 'public.expire_trials_and_suspend_overdue()', 'EXECUTE')
  and not has_function_privilege('authenticated', 'public.expire_trials_and_suspend_overdue()', 'EXECUTE'),
  'expire_trials_and_suspend_overdue() is not executable by anon or authenticated'
);
select ok(
  not has_function_privilege('anon', 'public.apply_due_scheduled_plan_changes()', 'EXECUTE')
  and not has_function_privilege('authenticated', 'public.apply_due_scheduled_plan_changes()', 'EXECUTE'),
  'apply_due_scheduled_plan_changes() is not executable by anon or authenticated'
);
select ok(
  not has_function_privilege('anon', 'public.create_subscription_invoice_for_payment(uuid)', 'EXECUTE')
  and not has_function_privilege('authenticated', 'public.create_subscription_invoice_for_payment(uuid)', 'EXECUTE'),
  'create_subscription_invoice_for_payment(uuid) is not executable by anon or authenticated'
);
select ok(
  has_function_privilege('service_role', 'public.expire_trials_and_suspend_overdue()', 'EXECUTE')
  and has_function_privilege('service_role', 'public.apply_due_scheduled_plan_changes()', 'EXECUTE')
  and has_function_privilege('service_role', 'public.create_subscription_invoice_for_payment(uuid)', 'EXECUTE'),
  'the service role can still run all three (daily job, webhook)'
);
set local role authenticated;
set local "request.jwt.claim.sub" = 'ed000000-0000-0000-0000-000000000001';
select throws_ok(
  $$ select * from public.expire_trials_and_suspend_overdue() $$,
  '42501', null, 'a signed-in user calling the lifecycle sweep directly is refused'
);
reset role;

select * from finish();
rollback;
