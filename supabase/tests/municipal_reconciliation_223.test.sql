-- Migration 223: municipal reconciliation -- isolation, immutability, decisions, tenant credit
-- authority and the dispute lifecycle. Ids are resolved with set_config BEFORE switching role.
begin;
select plan(52);

insert into auth.users (id, email) values
  ('d2230000-0000-0000-0000-000000000001', 'm223-principal-a@test.propertyvault.example'),
  ('d2230000-0000-0000-0000-000000000002', 'm223-accountant-sel@test.propertyvault.example'),
  ('d2230000-0000-0000-0000-000000000003', 'm223-viewer-sel@test.propertyvault.example'),
  ('d2230000-0000-0000-0000-000000000004', 'm223-principal-b@test.propertyvault.example'),
  ('d2230000-0000-0000-0000-000000000005', 'm223-tenant@test.propertyvault.example'),
  ('d2230000-0000-0000-0000-000000000006', 'm223-accountant-all@test.propertyvault.example');

set local role authenticated;
set local "request.jwt.claim.sub" = 'd2230000-0000-0000-0000-000000000001';
select public.create_organization('M223 Org A', 'agency');
set local "request.jwt.claim.sub" = 'd2230000-0000-0000-0000-000000000004';
select public.create_organization('M223 Org B', 'agency');
reset role;
select public.activate_trial_after_payment(id) from public.organizations where legal_name in ('M223 Org A', 'M223 Org B');
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2230000-0000-0000-0000-000000000001';
select public.create_property((select id from public.organizations where legal_name = 'M223 Org A'),
  'M223 P1', '1 St', 'Durban', 'ZA', 'house'::public.property_type);
select public.create_property((select id from public.organizations where legal_name = 'M223 Org A'),
  'M223 P2', '2 St', 'Durban', 'ZA', 'house'::public.property_type);
reset role;

-- Selected-property accountant (accountant on P1 only), selected viewer (read-only P1), and an
-- "all properties" accountant (automatically administrator on every property).
insert into public.organization_members (org_id, user_id, role, status, joined_at, property_access_mode)
select o.id, u.id::uuid, u.role::public.organization_member_role, 'active', now(), u.mode::public.property_access_mode
from public.organizations o,
     (values ('d2230000-0000-0000-0000-000000000002', 'accountant', 'selected'),
             ('d2230000-0000-0000-0000-000000000003', 'viewer', 'selected'),
             ('d2230000-0000-0000-0000-000000000006', 'accountant', 'all')) as u(id, role, mode)
where o.legal_name = 'M223 Org A';
insert into public.property_access (property_id, user_id, property_role, granted_by)
select p.id, u.id::uuid, u.prole::public.property_role, 'd2230000-0000-0000-0000-000000000001'
from public.properties p,
     (values ('d2230000-0000-0000-0000-000000000002', 'accountant'),
             ('d2230000-0000-0000-0000-000000000003', 'read_only')) as u(id, prole)
where p.nickname = 'M223 P1'
on conflict (property_id, user_id) do nothing;
insert into public.property_access (property_id, user_id, property_role, granted_by)
select p.id, 'd2230000-0000-0000-0000-000000000006', 'administrator', 'd2230000-0000-0000-0000-000000000001'
from public.properties p where p.nickname in ('M223 P1', 'M223 P2')
on conflict (property_id, user_id) do nothing;

insert into public.units (property_id, org_id, unit_label, status)
select p.id, p.org_id, 'M223 U' || right(p.nickname, 1), 'occupied' from public.properties p where p.nickname in ('M223 P1', 'M223 P2');
insert into public.tenants (org_id, full_name, status, user_id)
select id, 'M223 Tenant', 'active', 'd2230000-0000-0000-0000-000000000005' from public.organizations where legal_name = 'M223 Org A';
insert into public.leases (org_id, unit_id, start_date, rent_amount, deposit_amount, status, source)
select u.org_id, u.id, current_date - 90, 5000, 0, 'active', 'manual' from public.units u where u.unit_label in ('M223 U1', 'M223 U2');
insert into public.lease_tenants (lease_id, tenant_id, is_primary)
select l.id, t.id, true from public.leases l join public.units u on u.id = l.unit_id join public.tenants t on t.full_name = 'M223 Tenant'
where u.unit_label = 'M223 U1';

select set_config('m.org', (select id::text from public.organizations where legal_name = 'M223 Org A'), true);
select set_config('m.p1', (select id::text from public.properties where nickname = 'M223 P1'), true);
select set_config('m.p2', (select id::text from public.properties where nickname = 'M223 P2'), true);
select set_config('m.lease1', (select l.id::text from public.leases l join public.units u on u.id = l.unit_id where u.unit_label = 'M223 U1'), true);
select set_config('m.lease2', (select l.id::text from public.leases l join public.units u on u.id = l.unit_id where u.unit_label = 'M223 U2'), true);

insert into public.municipal_accounts (org_id, property_id, municipality_code, municipality_name, account_number)
values (current_setting('m.org')::uuid, current_setting('m.p1')::uuid, 'ethekwini', 'eThekwini', '5000000001'),
       (current_setting('m.org')::uuid, current_setting('m.p2')::uuid, 'ethekwini', 'eThekwini', '5000000002');
select set_config('m.a1', (select id::text from public.municipal_accounts where account_number = '5000000001' and org_id = current_setting('m.org')::uuid), true);
select set_config('m.a2', (select id::text from public.municipal_accounts where account_number = '5000000002' and org_id = current_setting('m.org')::uuid), true);
-- Tenants share this account's charges (224: credits on landlord-only accounts never go to tenants;
-- that rule is tested in municipal_hardening_224.test.sql).
update public.municipal_accounts set responsibility = 'shared' where id = current_setting('m.a1')::uuid;

-- ==== privileges and column protection ====
select ok(not has_column_privilege('authenticated', 'public.municipal_accounts', 'account_number', 'select'), 'full account numbers are not client-readable');
select ok(not has_column_privilege('authenticated', 'public.municipal_accounts', 'inbound_token', 'select'), 'the inbound mail token is not client-readable');
select ok(has_column_privilege('authenticated', 'public.municipal_accounts', 'account_number_last4', 'select'), 'the last four digits are readable');
select ok(not has_function_privilege('anon', 'public.municipal_statement_confirm(uuid, text)', 'execute'), 'anon cannot confirm statements');
select ok(not has_function_privilege('anon', 'public.municipal_finding_allocate_tenant_credit(uuid, jsonb, text)', 'execute'), 'anon cannot allocate credits');
select is((select account_number_last4 from public.municipal_accounts where id = current_setting('m.a1')::uuid), '0001', 'last4 is derived from the number');

-- ==== isolation ====
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2230000-0000-0000-0000-000000000001';
select is((select count(*)::int from public.municipal_accounts where org_id = current_setting('m.org')::uuid), 2, 'principal sees both accounts');
set local "request.jwt.claim.sub" = 'd2230000-0000-0000-0000-000000000002';
select is((select count(*)::int from public.municipal_accounts where org_id = current_setting('m.org')::uuid), 1, 'selected accountant sees only P1''s account');
set local "request.jwt.claim.sub" = 'd2230000-0000-0000-0000-000000000003';
select is((select count(*)::int from public.municipal_accounts where org_id = current_setting('m.org')::uuid), 1, 'selected viewer reads P1 only');
set local "request.jwt.claim.sub" = 'd2230000-0000-0000-0000-000000000004';
select is((select count(*)::int from public.municipal_accounts where org_id = current_setting('m.org')::uuid), 0, 'another organisation sees nothing');
select throws_ok($$ insert into public.municipal_accounts (org_id, property_id, municipality_code, account_number)
  values (current_setting('m.org')::uuid, current_setting('m.p1')::uuid, 'x', '999999') $$, '42501', null, 'another organisation cannot add an account');
set local "request.jwt.claim.sub" = 'd2230000-0000-0000-0000-000000000005';
select is((select count(*)::int from public.municipal_accounts), 0, 'a tenant sees no municipal accounts');

-- ==== statements: write rules ====
set local "request.jwt.claim.sub" = 'd2230000-0000-0000-0000-000000000003';
select throws_ok($$ insert into public.municipal_statements (org_id, property_id, account_id, source, statement_date, period_start, period_end, opening_balance, closing_balance)
  values (current_setting('m.org')::uuid, current_setting('m.p1')::uuid, current_setting('m.a1')::uuid, 'manual', '2026-10-28', '2026-09-25', '2026-10-25', 0, 850) $$,
  '42501', null, 'a viewer cannot add statements');
set local "request.jwt.claim.sub" = 'd2230000-0000-0000-0000-000000000002';
select lives_ok($$ insert into public.municipal_statements (org_id, property_id, account_id, source, content_sha256, statement_date, period_start, period_end, opening_balance, closing_balance)
  values (current_setting('m.org')::uuid, current_setting('m.p1')::uuid, current_setting('m.a1')::uuid, 'manual', repeat('a', 64), '2026-10-28', '2026-09-25', '2026-10-25', 0, -500) $$,
  'the P1 accountant adds a statement for review');
select throws_ok($$ insert into public.municipal_statements (org_id, property_id, account_id, source, statement_date, period_end, opening_balance, closing_balance)
  values (current_setting('m.org')::uuid, current_setting('m.p2')::uuid, current_setting('m.a2')::uuid, 'manual', '2026-10-28', '2026-10-25', 0, 1) $$,
  '42501', null, 'but not for a property outside their selection');
select throws_ok($$ insert into public.municipal_statements (org_id, property_id, account_id, source, status, statement_date, period_end, opening_balance, closing_balance)
  values (current_setting('m.org')::uuid, current_setting('m.p1')::uuid, current_setting('m.a1')::uuid, 'manual', 'confirmed', '2026-10-28', '2026-10-25', 0, 1) $$,
  '42501', null, 'a statement cannot be inserted already confirmed');
select throws_ok($$ insert into public.municipal_statements (org_id, property_id, account_id, source, content_sha256, statement_date, period_end, opening_balance, closing_balance)
  values (current_setting('m.org')::uuid, current_setting('m.p1')::uuid, current_setting('m.a1')::uuid, 'manual', repeat('a', 64), '2026-10-28', '2026-10-25', 0, -500) $$,
  '23505', null, 'the same content cannot be imported twice');
reset role;
select throws_ok($$ insert into public.municipal_statements (org_id, property_id, account_id, source, period_end)
  values (current_setting('m.org')::uuid, current_setting('m.p1')::uuid, current_setting('m.a2')::uuid, 'manual', '2026-10-25') $$,
  '23514', null, 'an account from another property is refused');
select set_config('m.s1', (select id::text from public.municipal_statements where content_sha256 = repeat('a', 64) and account_id = current_setting('m.a1')::uuid), true);
insert into public.municipal_statements (org_id, property_id, account_id, source, period_end)
values (current_setting('m.org')::uuid, current_setting('m.p1')::uuid, current_setting('m.a1')::uuid, 'manual', '2026-08-25');
select set_config('m.sIncomplete', (select id::text from public.municipal_statements where account_id = current_setting('m.a1')::uuid and period_end = '2026-08-25'), true);

-- ==== confirm and immutability ====
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2230000-0000-0000-0000-000000000003';
select throws_ok($$ select public.municipal_statement_confirm(current_setting('m.s1')::uuid) $$, '42501', null, 'a viewer cannot confirm');
set local "request.jwt.claim.sub" = 'd2230000-0000-0000-0000-000000000002';
select throws_ok($$ select public.municipal_statement_confirm(current_setting('m.sIncomplete')::uuid) $$, '23514', null, 'confirming needs dates and balances');
select is((public.municipal_statement_confirm(current_setting('m.s1')::uuid)).status, 'confirmed', 'the accountant confirms the statement');
reset role;
select throws_ok($$ update public.municipal_statements set closing_balance = 0 where id = current_setting('m.s1')::uuid $$, '42501', null, 'a confirmed statement cannot be edited');
select throws_ok($$ insert into public.municipal_statement_lines (statement_id, org_id, property_id, line_type, description, amount)
  values (current_setting('m.s1')::uuid, current_setting('m.org')::uuid, current_setting('m.p1')::uuid, 'charge', 'late add', 1) $$,
  '42501', null, 'lines cannot be added to a confirmed statement');
select throws_ok($$ delete from public.municipal_statements where id = current_setting('m.s1')::uuid $$, '42501', null, 'a confirmed statement cannot be deleted');
insert into public.municipal_statements (org_id, property_id, account_id, source, statement_date, period_start, period_end, opening_balance, closing_balance)
values (current_setting('m.org')::uuid, current_setting('m.p1')::uuid, current_setting('m.a1')::uuid, 'manual', '2026-10-30', '2026-09-25', '2026-10-25', 0, -480);
select set_config('m.s1v2', (select id::text from public.municipal_statements where account_id = current_setting('m.a1')::uuid and closing_balance = -480), true);
set local role authenticated;
select public.municipal_statement_confirm(current_setting('m.s1v2')::uuid);
reset role;
select is((select status from public.municipal_statements where id = current_setting('m.s1')::uuid), 'superseded', 'a corrected version supersedes the earlier confirmed one');
select is((select supersedes_id::text from public.municipal_statements where id = current_setting('m.s1v2')::uuid), current_setting('m.s1'), 'and records which version it replaced');

-- ==== findings: engine-written, decided by people ====
insert into public.municipal_findings (org_id, property_id, account_id, statement_id, finding_type, classification, amount, certainty, title, explanation, recommended_action, dedupe_key)
values (current_setting('m.org')::uuid, current_setting('m.p1')::uuid, current_setting('m.a1')::uuid, current_setting('m.s1v2')::uuid,
        'confirmed_credit', 'confirmed_credit', 480, 'confirmed', 'Account in credit', 'Closing balance is a credit.', 'Decide.', 'credit:current'),
       (current_setting('m.org')::uuid, current_setting('m.p1')::uuid, current_setting('m.a1')::uuid, current_setting('m.s1v2')::uuid,
        'excess_consumption', 'estimated_overcharge', 360, 'likely', 'Billed water exceeds meter', 'Estimate.', 'Dispute.', 'meter:x:water');
select set_config('m.fCredit', (select id::text from public.municipal_findings where dedupe_key = 'credit:current' and account_id = current_setting('m.a1')::uuid), true);
select set_config('m.fEst', (select id::text from public.municipal_findings where dedupe_key = 'meter:x:water' and account_id = current_setting('m.a1')::uuid), true);
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2230000-0000-0000-0000-000000000003';
update public.municipal_findings set status = 'dismissed' where id = current_setting('m.fEst')::uuid;
set local "request.jwt.claim.sub" = 'd2230000-0000-0000-0000-000000000002';
update public.municipal_findings set status = 'dismissed' where id = current_setting('m.fEst')::uuid;
reset role;
select is((select status from public.municipal_findings where id = current_setting('m.fEst')::uuid), 'open',
  'clients (even utility writers) cannot write findings directly');
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2230000-0000-0000-0000-000000000002';
select throws_ok($$ select public.municipal_finding_decide(current_setting('m.fEst')::uuid, 'dismiss', null) $$, '23514', null, 'dismissing needs a note');
select is((public.municipal_finding_decide(current_setting('m.fEst')::uuid, 'investigate', null)).status, 'investigating', 'the accountant marks it under investigation');
select throws_ok($$ select public.municipal_finding_decide(current_setting('m.fEst')::uuid, 'resolve', 'municipality agreed') $$, '42501', null,
  'recording a money outcome needs manager or owner authority');
set local "request.jwt.claim.sub" = 'd2230000-0000-0000-0000-000000000006';
select throws_ok($$ select public.municipal_finding_decide(current_setting('m.fEst')::uuid, 'resolve', 'agreed') $$, '42501', null,
  'an all-properties accountant (auto administrator) still cannot approve money');
reset role;
select is((select count(*)::int from public.municipal_finding_events where finding_id = current_setting('m.fEst')::uuid), 1, 'each decision is logged');
select throws_ok($$ update public.municipal_finding_events set note = 'x' $$, '42501', null, 'the decision log is append-only');

-- ==== tenant credit: explicit, authorised, bounded, idempotent ====
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2230000-0000-0000-0000-000000000002';
select throws_ok($$ select public.municipal_finding_allocate_tenant_credit(current_setting('m.fCredit')::uuid,
  jsonb_build_array(jsonb_build_object('lease_id', current_setting('m.lease1'), 'amount', 100)), 'pass on') $$, '42501', null,
  'an accountant without manager authority cannot give tenants credit');
set local "request.jwt.claim.sub" = 'd2230000-0000-0000-0000-000000000001';
select throws_ok($$ select public.municipal_finding_allocate_tenant_credit(current_setting('m.fEst')::uuid,
  jsonb_build_array(jsonb_build_object('lease_id', current_setting('m.lease1'), 'amount', 100)), 'pass on') $$, '23514', null,
  'an unresolved estimate can never become tenant credit');
select is(public.municipal_finding_allocate_tenant_credit(current_setting('m.fCredit')::uuid,
  jsonb_build_array(jsonb_build_object('lease_id', current_setting('m.lease1'), 'amount', 300)), 'tenant paid the water'), 1,
  'the principal passes part of a confirmed credit to the tenant');
select throws_ok($$ select public.municipal_finding_allocate_tenant_credit(current_setting('m.fCredit')::uuid,
  jsonb_build_array(jsonb_build_object('lease_id', current_setting('m.lease2'), 'amount', 10)), 'other property lease') $$, '42501', null,
  'a lease on another property is refused');
select throws_ok($$ select public.municipal_finding_allocate_tenant_credit(current_setting('m.fCredit')::uuid,
  jsonb_build_array(jsonb_build_object('lease_id', current_setting('m.lease1'), 'amount', 200)), 'again') $$, '23514', null,
  'credits cannot exceed the finding amount');
select throws_ok($$ select public.municipal_finding_allocate_tenant_credit(current_setting('m.fCredit')::uuid,
  jsonb_build_array(jsonb_build_object('lease_id', current_setting('m.lease1'), 'amount', 50)), 'again') $$, '23505', null,
  'the same lease cannot be credited twice from one finding');
reset role;
select is((select remaining::text from public.utility_credits where source_finding_id = current_setting('m.fCredit')::uuid), '300.00', 'the tenant credit is open for the next utility invoice');
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2230000-0000-0000-0000-000000000005';
select is((select count(*)::int from public.municipal_findings), 0, 'a tenant cannot read municipal findings');

-- ==== disputes ====
set local "request.jwt.claim.sub" = 'd2230000-0000-0000-0000-000000000002';
select throws_ok($$ insert into public.municipal_disputes (org_id, property_id, account_id, status, subject, body, body_sha256)
  values (current_setting('m.org')::uuid, current_setting('m.p1')::uuid, current_setting('m.a1')::uuid, 'approved', 'Query', 'Please investigate this.', 'x') $$,
  '23514', null, 'a dispute cannot start approved');
insert into public.municipal_disputes (org_id, property_id, account_id, finding_ids, subject, body, body_sha256, approved_by)
values (current_setting('m.org')::uuid, current_setting('m.p1')::uuid, current_setting('m.a1')::uuid, array[current_setting('m.fEst')::uuid],
        'Account 5000000001: query', 'Please investigate the water charge.', 'x', 'd2230000-0000-0000-0000-000000000002');
reset role;
select set_config('m.d', (select id::text from public.municipal_disputes where account_id = current_setting('m.a1')::uuid), true);
select ok((select approved_by is null from public.municipal_disputes where id = current_setting('m.d')::uuid), 'workflow fields cannot be pre-set on a draft');
set local role authenticated;
select throws_ok($$ select public.municipal_dispute_transition(current_setting('m.d')::uuid, 'approved') $$, '42501', null, 'the accountant cannot approve a dispute');
set local "request.jwt.claim.sub" = 'd2230000-0000-0000-0000-000000000001';
select is((public.municipal_dispute_transition(current_setting('m.d')::uuid, 'approved')).status, 'approved', 'the principal approves');
set local "request.jwt.claim.sub" = 'd2230000-0000-0000-0000-000000000002';
select is((public.municipal_dispute_transition(current_setting('m.d')::uuid, 'submitted', '{"channel":"manual"}')).status, 'submitted', 'an approved dispute is recorded as submitted');
reset role;
select is((select status from public.municipal_findings where id = current_setting('m.fEst')::uuid), 'disputed', 'linked findings follow the dispute');
set local role authenticated;
select throws_ok($$ select public.municipal_dispute_transition(current_setting('m.d')::uuid, 'acknowledged', '{}') $$, '23514', null,
  'an acknowledgement needs a municipal reference or document');
select is((public.municipal_dispute_transition(current_setting('m.d')::uuid, 'acknowledged', '{"reference":"REF-77"}')).municipal_reference, 'REF-77', 'acknowledged with the municipal reference');
reset role;
select throws_ok($$ update public.municipal_disputes set status = 'resolved' where id = current_setting('m.d')::uuid $$, '42501', null,
  'status cannot be changed outside the transition function');

set local role authenticated;
set local "request.jwt.claim.sub" = 'd2230000-0000-0000-0000-000000000003';
select is((select count(*)::int from public.municipal_disputes), 0, 'read-only viewers cannot read dispute letters (they carry the full account number)');
reset role;

-- Cascade: removing an account removes its confirmed statements and append-only logs with it.
delete from public.municipal_accounts where id = current_setting('m.a1')::uuid;
select is((select count(*)::int from public.municipal_statements where account_id = current_setting('m.a1')::uuid), 0, 'account removal cascades through immutable rows');

select * from finish();
rollback;
