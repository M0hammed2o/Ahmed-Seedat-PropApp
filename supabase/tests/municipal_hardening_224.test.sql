-- Migration 224: tenant credit only from confirmed or AGREED money, landlord-only accounts, correction
-- supersession by supersedes_id, one running reconciliation per account, tariff schedules, verified
-- senders, meter multipliers. Ids are resolved with set_config BEFORE switching role.
begin;
select plan(24);

insert into auth.users (id, email) values
  ('d2240000-0000-0000-0000-000000000001', 'm224-principal@test.propertyvault.example'),
  ('d2240000-0000-0000-0000-000000000002', 'm224-accountant@test.propertyvault.example');

set local role authenticated;
set local "request.jwt.claim.sub" = 'd2240000-0000-0000-0000-000000000001';
select public.create_organization('M224 Org', 'agency');
reset role;
select public.activate_trial_after_payment(id) from public.organizations where legal_name = 'M224 Org';
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2240000-0000-0000-0000-000000000001';
select public.create_property((select id from public.organizations where legal_name = 'M224 Org'),
  'M224 P1', '1 St', 'Durban', 'ZA', 'house'::public.property_type);
reset role;
insert into public.organization_members (org_id, user_id, role, status, joined_at, property_access_mode)
select o.id, 'd2240000-0000-0000-0000-000000000002', 'accountant', 'active', now(), 'selected'
from public.organizations o where o.legal_name = 'M224 Org';
insert into public.property_access (property_id, user_id, property_role, granted_by)
select p.id, 'd2240000-0000-0000-0000-000000000002', 'accountant', 'd2240000-0000-0000-0000-000000000001'
from public.properties p where p.nickname = 'M224 P1'
on conflict (property_id, user_id) do nothing;
insert into public.units (property_id, org_id, unit_label, status)
select p.id, p.org_id, 'M224 U' || g, 'occupied' from public.properties p, generate_series(1, 2) g where p.nickname = 'M224 P1';
insert into public.leases (org_id, unit_id, start_date, rent_amount, deposit_amount, status, source)
select u.org_id, u.id, current_date - 90, 5000, 0, 'active', 'manual' from public.units u where u.unit_label in ('M224 U1', 'M224 U2');

select set_config('m.org', (select id::text from public.organizations where legal_name = 'M224 Org'), true);
select set_config('m.p1', (select id::text from public.properties where nickname = 'M224 P1'), true);
select set_config('m.lease1', (select l.id::text from public.leases l join public.units u on u.id = l.unit_id where u.unit_label = 'M224 U1'), true);
select set_config('m.lease2', (select l.id::text from public.leases l join public.units u on u.id = l.unit_id where u.unit_label = 'M224 U2'), true);

insert into public.municipal_accounts (org_id, property_id, municipality_code, municipality_name, account_number, responsibility)
values (current_setting('m.org')::uuid, current_setting('m.p1')::uuid, 'ethekwini', 'eThekwini', '6000000001', 'shared'),
       (current_setting('m.org')::uuid, current_setting('m.p1')::uuid, 'ethekwini', 'eThekwini', '6000000002', 'landlord');
select set_config('m.aShared', (select id::text from public.municipal_accounts where account_number = '6000000001' and org_id = current_setting('m.org')::uuid), true);
select set_config('m.aLandlord', (select id::text from public.municipal_accounts where account_number = '6000000002' and org_id = current_setting('m.org')::uuid), true);

insert into public.municipal_statements (org_id, property_id, account_id, source, statement_date, period_start, period_end, opening_balance, closing_balance)
values (current_setting('m.org')::uuid, current_setting('m.p1')::uuid, current_setting('m.aShared')::uuid, 'manual', '2026-10-28', '2026-09-25', '2026-10-24', 0, -300),
       (current_setting('m.org')::uuid, current_setting('m.p1')::uuid, current_setting('m.aLandlord')::uuid, 'manual', '2026-10-28', '2026-09-25', '2026-10-25', 0, -300);
select set_config('m.sOrig', (select id::text from public.municipal_statements where account_id = current_setting('m.aShared')::uuid and period_end = '2026-10-24'), true);
select set_config('m.sLand', (select id::text from public.municipal_statements where account_id = current_setting('m.aLandlord')::uuid), true);
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2240000-0000-0000-0000-000000000002';
select public.municipal_statement_confirm(current_setting('m.sOrig')::uuid);
select public.municipal_statement_confirm(current_setting('m.sLand')::uuid);
reset role;

-- ==== 2. a correction with a DIFFERENT period end supersedes the statement it names ====
insert into public.municipal_statements (org_id, property_id, account_id, source, statement_date, period_start, period_end, opening_balance, closing_balance, supersedes_id)
values (current_setting('m.org')::uuid, current_setting('m.p1')::uuid, current_setting('m.aShared')::uuid, 'manual', '2026-10-30', '2026-09-25', '2026-10-25', 0, -350,
        current_setting('m.sOrig')::uuid);
select set_config('m.sFix', (select id::text from public.municipal_statements where account_id = current_setting('m.aShared')::uuid and period_end = '2026-10-25'), true);
set local role authenticated;
select is((public.municipal_statement_confirm(current_setting('m.sFix')::uuid)).supersedes_id::text, current_setting('m.sOrig'), 'the correction records what it supersedes');
reset role;
select is((select status from public.municipal_statements where id = current_setting('m.sOrig')::uuid), 'superseded',
  'the named original is superseded even though its period end differs (only one confirmed version remains)');
select is((select count(*)::int from public.municipal_statements where account_id = current_setting('m.aShared')::uuid and status = 'confirmed'), 1,
  'exactly one confirmed statement for the period');

-- ==== 1. tenant credit: confirmed or agreed money only ====
insert into public.municipal_findings (org_id, property_id, account_id, statement_id, finding_type, classification, amount, certainty, title, explanation, recommended_action, dedupe_key, status)
values (current_setting('m.org')::uuid, current_setting('m.p1')::uuid, current_setting('m.aShared')::uuid, current_setting('m.sFix')::uuid,
        'excess_consumption', 'estimated_overcharge', 780, 'likely', 'Billed water exceeds meter', 'Estimate.', 'Dispute.', 'meter:t224:water', 'open'),
       (current_setting('m.org')::uuid, current_setting('m.p1')::uuid, current_setting('m.aShared')::uuid, current_setting('m.sFix')::uuid,
        'duplicate_charge', 'suspected_error', 250, 'likely', 'Refuse charged twice', 'Duplicate.', 'Dispute.', 'dup:t224', 'open'),
       (current_setting('m.org')::uuid, current_setting('m.p1')::uuid, current_setting('m.aShared')::uuid, current_setting('m.sFix')::uuid,
        'payment_missing', 'unapplied_payment', 1000, 'likely', 'Payment missing', 'Missing.', 'Send proof.', 'pay:t224', 'open'),
       (current_setting('m.org')::uuid, current_setting('m.p1')::uuid, current_setting('m.aShared')::uuid, current_setting('m.sFix')::uuid,
        'confirmed_credit', 'confirmed_credit', 350, 'confirmed', 'Account in credit', 'Credit.', 'Decide.', 'credit:t224', 'open'),
       (current_setting('m.org')::uuid, current_setting('m.p1')::uuid, current_setting('m.aLandlord')::uuid, current_setting('m.sLand')::uuid,
        'confirmed_credit', 'confirmed_credit', 300, 'confirmed', 'Account in credit', 'Credit.', 'Decide.', 'credit:t224l', 'open');
select set_config('m.fEst', (select id::text from public.municipal_findings where dedupe_key = 'meter:t224:water' and account_id = current_setting('m.aShared')::uuid), true);
select set_config('m.fDup', (select id::text from public.municipal_findings where dedupe_key = 'dup:t224' and account_id = current_setting('m.aShared')::uuid), true);
select set_config('m.fPay', (select id::text from public.municipal_findings where dedupe_key = 'pay:t224' and account_id = current_setting('m.aShared')::uuid), true);
select set_config('m.fCredit', (select id::text from public.municipal_findings where dedupe_key = 'credit:t224' and account_id = current_setting('m.aShared')::uuid), true);
select set_config('m.fLand', (select id::text from public.municipal_findings where dedupe_key = 'credit:t224l' and account_id = current_setting('m.aLandlord')::uuid), true);

set local role authenticated;
set local "request.jwt.claim.sub" = 'd2240000-0000-0000-0000-000000000001';
-- Review #1 scenario B: the owner's own missing payment, marked resolved once allocated, is not credit.
select public.municipal_finding_decide(current_setting('m.fPay')::uuid, 'resolve', 'Municipality allocated our payment');
select throws_ok($$ select public.municipal_finding_allocate_tenant_credit(current_setting('m.fPay')::uuid,
  jsonb_build_array(jsonb_build_object('lease_id', current_setting('m.lease1'), 'amount', 100)), 'pass on') $$,
  '23514', null, 'a resolved missing-payment finding cannot become tenant credit (223 allowed this)');
-- Review #1 scenario A: an estimate resolved with no agreed credit is not money either.
select public.municipal_finding_decide(current_setting('m.fEst')::uuid, 'resolve', 'Municipality explained the reading');
select throws_ok($$ select public.municipal_finding_allocate_tenant_credit(current_setting('m.fEst')::uuid,
  jsonb_build_array(jsonb_build_object('lease_id', current_setting('m.lease1'), 'amount', 100)), 'pass on') $$,
  '23514', null, 'a resolved estimate without an agreed credit cannot become tenant credit (223 allowed this)');
select is(public.municipal_finding_allocate_tenant_credit(current_setting('m.fCredit')::uuid,
  jsonb_build_array(jsonb_build_object('lease_id', current_setting('m.lease1'), 'amount', 200)), 'tenant share'), 1,
  'a confirmed credit can still be allocated');
select throws_ok($$ select public.municipal_finding_allocate_tenant_credit(current_setting('m.fCredit')::uuid,
  jsonb_build_array(jsonb_build_object('lease_id', current_setting('m.lease2'), 'amount', 151)), 'tenant share') $$,
  '23514', null, 'allocations across leases cannot exceed the confirmed credit (200 + 151 > 350)');
select throws_ok($$ select public.municipal_finding_allocate_tenant_credit(current_setting('m.fLand')::uuid,
  jsonb_build_array(jsonb_build_object('lease_id', current_setting('m.lease1'), 'amount', 10)), 'tenant share') $$,
  '23514', null, 'a credit on a landlord-only account cannot be given to tenants');
reset role;

-- An agreed credit on a resolved dispute covering TWO findings: capped at the agreed amount in total.
insert into public.municipal_findings (org_id, property_id, account_id, statement_id, finding_type, classification, amount, certainty, title, explanation, recommended_action, dedupe_key, status)
values (current_setting('m.org')::uuid, current_setting('m.p1')::uuid, current_setting('m.aShared')::uuid, current_setting('m.sFix')::uuid,
        'excess_consumption', 'estimated_overcharge', 780, 'likely', 'Second estimate', 'Estimate.', 'Dispute.', 'meter:t224b:water', 'open');
select set_config('m.fEst2', (select id::text from public.municipal_findings where dedupe_key = 'meter:t224b:water' and account_id = current_setting('m.aShared')::uuid), true);
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2240000-0000-0000-0000-000000000002';
insert into public.municipal_disputes (org_id, property_id, account_id, finding_ids, subject, body, body_sha256)
values (current_setting('m.org')::uuid, current_setting('m.p1')::uuid, current_setting('m.aShared')::uuid,
        array[current_setting('m.fDup')::uuid, current_setting('m.fEst2')::uuid], 'Query 6000000001', 'Please correct these charges.', 'x');
reset role;
select set_config('m.d', (select id::text from public.municipal_disputes where account_id = current_setting('m.aShared')::uuid), true);
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2240000-0000-0000-0000-000000000001';
select throws_ok($$ select public.municipal_finding_allocate_tenant_credit(current_setting('m.fDup')::uuid,
  jsonb_build_array(jsonb_build_object('lease_id', current_setting('m.lease1'), 'amount', 50)), 'pass on') $$,
  '23514', null, 'nothing can be allocated while the dispute is open');
select public.municipal_dispute_transition(current_setting('m.d')::uuid, 'approved');
select public.municipal_dispute_transition(current_setting('m.d')::uuid, 'submitted', '{"channel":"manual"}');
select public.municipal_dispute_transition(current_setting('m.d')::uuid, 'acknowledged', '{"reference":"REF-224"}');
select public.municipal_dispute_transition(current_setting('m.d')::uuid, 'resolved', '{"note":"Credit of R200 agreed in writing","agreed_credit_amount":"200"}');
select is(public.municipal_finding_allocate_tenant_credit(current_setting('m.fDup')::uuid,
  jsonb_build_array(jsonb_build_object('lease_id', current_setting('m.lease1'), 'amount', 150)), 'agreed credit share'), 1,
  'a finding on a resolved dispute with an agreed credit can be allocated');
select throws_ok($$ select public.municipal_finding_allocate_tenant_credit(current_setting('m.fEst2')::uuid,
  jsonb_build_array(jsonb_build_object('lease_id', current_setting('m.lease2'), 'amount', 60)), 'agreed credit share') $$,
  '23514', null, 'the agreed amount is shared across the dispute''s findings (150 + 60 > 200), not the estimate''s R780');
select is(public.municipal_finding_allocate_tenant_credit(current_setting('m.fEst2')::uuid,
  jsonb_build_array(jsonb_build_object('lease_id', current_setting('m.lease2'), 'amount', 50)), 'agreed credit share'), 1,
  'the remaining agreed R50 can be allocated');
set local "request.jwt.claim.sub" = 'd2240000-0000-0000-0000-000000000002';
select throws_ok($$ select public.municipal_finding_allocate_tenant_credit(current_setting('m.fCredit')::uuid,
  jsonb_build_array(jsonb_build_object('lease_id', current_setting('m.lease2'), 'amount', 10)), 'tenant share') $$,
  '42501', null, 'an accountant cannot allocate tenant credit');
reset role;
select is((select (details ->> 'basis') from public.municipal_finding_events where finding_id = current_setting('m.fEst2')::uuid and event = 'tenant_credit_allocated'),
  'agreed_dispute_credit', 'the allocation records its basis');

-- ==== 3. one running reconciliation per account ====
insert into public.municipal_reconciliation_runs (org_id, property_id, account_id, engine_version, input_sha256, status)
values (current_setting('m.org')::uuid, current_setting('m.p1')::uuid, current_setting('m.aShared')::uuid, 'test', repeat('b', 64), 'running');
select throws_ok($$ insert into public.municipal_reconciliation_runs (org_id, property_id, account_id, engine_version, input_sha256, status)
  values (current_setting('m.org')::uuid, current_setting('m.p1')::uuid, current_setting('m.aShared')::uuid, 'test', repeat('c', 64), 'running') $$,
  '23505', null, 'a second concurrent run on the same account is refused');
select lives_ok($$ insert into public.municipal_reconciliation_runs (org_id, property_id, account_id, engine_version, input_sha256, status)
  values (current_setting('m.org')::uuid, current_setting('m.p1')::uuid, current_setting('m.aLandlord')::uuid, 'test', repeat('c', 64), 'running') $$,
  'another account can run at the same time');

-- ==== 4/5. multiplier and verified senders ====
select throws_ok($$ update public.municipal_accounts set statement_sender_domains = array['not a domain'] where id = current_setting('m.aShared')::uuid $$,
  '23514', null, 'sender domains are validated');
select lives_ok($$ update public.municipal_accounts set statement_sender_domains = array['durban.gov.za'] where id = current_setting('m.aShared')::uuid $$,
  'a valid sender domain is stored');
select ok(has_column_privilege('authenticated', 'public.municipal_accounts', 'statement_sender_domains', 'select'), 'verified senders are readable by permitted users');
insert into public.municipal_statements (org_id, property_id, account_id, source, period_end)
values (current_setting('m.org')::uuid, current_setting('m.p1')::uuid, current_setting('m.aLandlord')::uuid, 'manual', '2026-11-25');
select set_config('m.sPending', (select id::text from public.municipal_statements where account_id = current_setting('m.aLandlord')::uuid and status = 'needs_review'), true);
select throws_ok($$ insert into public.municipal_statement_lines (statement_id, org_id, property_id, line_type, description, amount, meter_multiplier)
  values (current_setting('m.sPending')::uuid, current_setting('m.org')::uuid, current_setting('m.p1')::uuid, 'charge', 'x', 1, 0) $$,
  '23514', null, 'a zero multiplier is refused');

-- ==== 6. tariff schedules ====
select throws_ok($$ insert into public.municipal_tariff_schedules (municipality_code, service, tariff_code, customer_category, effective_from, vat_inclusive, threshold_basis, blocks, source_title)
  values ('capetown', 'water', 'W', 'Domestic', '2026-07-01', false, 'period', '[{"upTo":6,"rate":1},{"upTo":5,"rate":2}]', 'Official tariff book') $$,
  '23514', null, 'block limits must increase');
insert into public.municipal_tariff_schedules (municipality_code, service, tariff_code, customer_category, effective_from, vat_inclusive, threshold_basis, blocks, source_title)
values ('capetown', 'water', 'W-T224', 'Domestic', '2026-07-01', false, 'period', '[{"upTo":6,"rate":"21.78"},{"upTo":null,"rate":"29.93"}]', 'Official tariff book');
set local role authenticated;
select is((select count(*)::int from public.municipal_tariff_schedules where tariff_code = 'W-T224'), 1, 'signed-in users can read published tariffs');
select throws_ok($$ update public.municipal_tariff_schedules set verified_at = now(), verified_by = 'me' where tariff_code = 'W-T224' $$,
  '42501', null, 'clients cannot mark a tariff verified');
reset role;
select ok(not has_table_privilege('anon', 'public.municipal_tariff_schedules', 'select'), 'anon cannot read tariff schedules');

select * from finish();
rollback;
