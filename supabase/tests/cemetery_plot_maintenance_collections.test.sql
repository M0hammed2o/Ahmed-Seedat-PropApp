-- Migration 202: plot-level maintenance and collections. Requirements (owner brief 2026-11-18): R150/month per plot
-- linked to the correct responsible account; never a debt against a nonexistent customer or an unsold plot; no
-- duplicate billing; arrears tracking and a prioritised telephone follow-up list; audit; tenant isolation.

begin;
select plan(29);

insert into auth.users (id, email) values
  ('e2000000-0000-0000-0000-000000000001', 'plotmaint-manager@test.propertyvault.example'),
  ('e2000000-0000-0000-0000-000000000002', 'plotmaint-accountant@test.propertyvault.example'),
  ('e2000000-0000-0000-0000-000000000003', 'plotmaint-otherorg@test.propertyvault.example');

insert into public.organizations (id, legal_name, org_type, status, cemetery_enabled) values
  ('e21a0000-0000-0000-0000-00000000000a', 'Plot Maintenance Org A', 'agency', 'active', true),
  ('e21a0000-0000-0000-0000-00000000000b', 'Plot Maintenance Org B', 'agency', 'active', true);
insert into public.organization_members (org_id, user_id, role, status, joined_at) values
  ('e21a0000-0000-0000-0000-00000000000a', 'e2000000-0000-0000-0000-000000000001', 'manager', 'active', now()),
  ('e21a0000-0000-0000-0000-00000000000a', 'e2000000-0000-0000-0000-000000000002', 'accountant', 'active', now()),
  ('e21a0000-0000-0000-0000-00000000000b', 'e2000000-0000-0000-0000-000000000003', 'principal', 'active', now());

insert into public.cemeteries (id, org_id, name, is_demo) values
  ('e21c0000-0000-0000-0000-00000000000a', 'e21a0000-0000-0000-0000-00000000000a', 'Plot Park', true);
insert into public.cemetery_sections (id, org_id, cemetery_id, code, name, sites_per_row) values
  ('e22c0000-0000-0000-0000-00000000000a', 'e21a0000-0000-0000-0000-00000000000a', 'e21c0000-0000-0000-0000-00000000000a', 'S', 'Section S', 5);
insert into public.cemetery_purchasers (id, org_id, full_name) values
  ('e23c0000-0000-0000-0000-000000000001', 'e21a0000-0000-0000-0000-00000000000a', 'Payer One'),
  ('e23c0000-0000-0000-0000-000000000002', 'e21a0000-0000-0000-0000-00000000000a', 'Payer Two'),
  ('e23c0000-0000-0000-0000-000000000003', 'e21a0000-0000-0000-0000-00000000000a', 'Payer Archived');
select public.cemetery_generate_sites('e22c0000-0000-0000-0000-00000000000a', 5);

create temporary table pm on commit drop as
select (select id from public.cemetery_sites where reference = 'S-001') s1, (select id from public.cemetery_sites where reference = 'S-002') s2,
       (select id from public.cemetery_sites where reference = 'S-003') s3, (select id from public.cemetery_sites where reference = 'S-004') s4,
       (select id from public.cemetery_sites where reference = 'S-005') s5,
       date_trunc('month', public.cemetery_today() - interval '4 months')::date as start_m,
       date_trunc('month', public.cemetery_today() - interval '3 months')::date as p1,
       date_trunc('month', public.cemetery_today() - interval '2 months')::date as p2;
grant select on pm to authenticated;

-- Sales: S-001 -> One, S-002 -> Two, S-003 -> Archived (archived afterwards), S-004 unsold, S-005 sold then cancelled.
select public.cemetery_record_sale((select s1 from pm), 'e23c0000-0000-0000-0000-000000000001', 5000, public.cemetery_today() - 200, 0, 'eft', null, null);
select public.cemetery_record_sale((select s2 from pm), 'e23c0000-0000-0000-0000-000000000002', 5000, public.cemetery_today() - 200, 0, 'eft', null, null);
select public.cemetery_record_sale((select s3 from pm), 'e23c0000-0000-0000-0000-000000000003', 5000, public.cemetery_today() - 200, 0, 'eft', null, null);
select public.cemetery_record_sale((select s5 from pm), 'e23c0000-0000-0000-0000-000000000001', 5000, public.cemetery_today() - 200, 0, 'eft', null, null);
select public.cemetery_cancel_sale((select id from public.cemetery_sales where site_id = (select s5 from pm)), 'Test cancellation', public.cemetery_today() - 100);
update public.cemetery_purchasers set archived_at = now() where id = 'e23c0000-0000-0000-0000-000000000003';

set local role authenticated;
set local "request.jwt.claim.sub" = 'e2000000-0000-0000-0000-000000000001';

-- ===== Enrolment =====
select results_eq(
  $$ select (r->>'to_enrol')::int, (r->>'skipped_not_sold')::int, (r->>'skipped_holder_archived')::int, (r->>'dry_run')::boolean
       from (select public.cemetery_enrol_maintenance('e21c0000-0000-0000-0000-00000000000a', 150, (select start_m from pm)) r) x $$,
  $$ values (2, 2, 1, true) $$,
  'dry run: two sold plots to enrol; unsold and cancelled plots and an archived holder are skipped'
);
select is((select count(*)::int from public.cemetery_maintenance_plans), 0, 'a dry run creates nothing');
select is(
  (public.cemetery_enrol_maintenance('e21c0000-0000-0000-0000-00000000000a', 150, (select start_m from pm), 'Grave maintenance', false) ->> 'to_enrol')::int,
  2, 'enrolment creates one plan per sold plot');
select results_eq(
  $$ select status, responsible_basis, purchaser_id from public.cemetery_maintenance_plans where site_id = (select s1 from pm) $$,
  $$ values ('pending'::text, 'rights_holder'::text, 'e23c0000-0000-0000-0000-000000000001'::uuid) $$,
  'an enrolled plan is pending, for the current rights holder'
);
select results_eq(
  $$ select (r->>'to_enrol')::int, (r->>'skipped_already_enrolled')::int
       from (select public.cemetery_enrol_maintenance('e21c0000-0000-0000-0000-00000000000a', 150, (select start_m from pm), 'x', false) r) x $$,
  $$ values (0, 2) $$,
  're-running enrolment creates nothing new'
);

-- ===== Guards =====
reset role;
select throws_ok(
  $$ insert into public.cemetery_maintenance_plans (org_id, purchaser_id, site_id, description, amount, frequency, start_date, status, responsible_basis)
     select 'e21a0000-0000-0000-0000-00000000000a', 'e23c0000-0000-0000-0000-000000000001', s1, 'dup', 150, 'monthly', start_m, 'pending', 'rights_holder' from pm $$,
  '23505', null, 'a second open plan on the same plot is impossible (no double billing)'
);
select throws_like(
  $$ insert into public.cemetery_maintenance_plans (org_id, purchaser_id, site_id, description, amount, frequency, start_date, status, responsible_basis)
     select 'e21a0000-0000-0000-0000-00000000000a', 'e23c0000-0000-0000-0000-000000000001', s4, 'unsold', 150, 'monthly', start_m, 'pending', 'nominated_payer' from pm $$,
  'cemetery_plot_not_sold%', 'an unsold plot cannot carry a maintenance charge'
);
select throws_like(
  $$ update public.cemetery_maintenance_plans set purchaser_id = 'e23c0000-0000-0000-0000-000000000001'
      where site_id = (select s2 from pm) $$,
  'cemetery_not_rights_holder%', 'a rights-holder plan cannot name someone who is not the holder'
);
set local role authenticated;
set local "request.jwt.claim.sub" = 'e2000000-0000-0000-0000-000000000001';
select throws_like(
  $$ select public.cemetery_set_maintenance_plan_status((select id from public.cemetery_maintenance_plans where site_id = (select s1 from pm)), 'active') $$,
  'cemetery_responsible_unconfirmed%', 'a plan cannot be switched on without confirming who pays'
);
select is(public.cemetery_run_maintenance_billing('e21a0000-0000-0000-0000-00000000000a', (select p1 from pm)), 0,
          'pending plans are never billed');

-- ===== Confirmation and billing =====
select throws_ok(
  $$ select public.cemetery_confirm_maintenance_plans(array(select id from public.cemetery_maintenance_plans), ' ') $$,
  '22023', 'cemetery_reason_required', 'confirmation needs a note'
);
select is(
  (public.cemetery_confirm_maintenance_plans(array(select id from public.cemetery_maintenance_plans), 'Checked against the 2025 register') ->> 'confirmed')::int,
  2, 'a manager confirms the responsible accounts');
select is(public.cemetery_run_maintenance_billing('e21a0000-0000-0000-0000-00000000000a', (select p1 from pm)), 2,
          'confirmed plans are billed once each');
select is(public.cemetery_run_maintenance_billing('e21a0000-0000-0000-0000-00000000000a', (select p1 from pm)), 0,
          'a repeated run for the same month bills nothing (duplicate billing prevented)');
select is((select sum(gross_total) from public.cemetery_invoices where billing_period = (select p1 from pm) and source = 'maintenance'),
          300.00::numeric, 'two plots x R150');

set local "request.jwt.claim.sub" = 'e2000000-0000-0000-0000-000000000002';
select throws_ok(
  $$ select public.cemetery_enrol_maintenance('e21c0000-0000-0000-0000-00000000000a', 150, current_date, 'x', false) $$,
  '42501', null, 'an accountant cannot enrol plots'
);

-- ===== Reconciliation =====
select results_eq(
  $$ select reference, issue from public.cemetery_maintenance_reconciliation('e21c0000-0000-0000-0000-00000000000a') $$,
  $$ values ('S-001'::text, 'ok'::text), ('S-002', 'ok'), ('S-003', 'not_enrolled'), ('S-004', 'unsold'), ('S-005', 'unsold') $$,
  'reconciliation classifies every plot'
);

-- ===== A transfer: the old holder is never billed again =====
reset role;
insert into public.cemetery_rights_transfers (id, org_id, sale_id, from_purchaser_id, to_purchaser_id, reason, effective_date, status, decided_at)
select 'e24c0000-0000-0000-0000-000000000001', 'e21a0000-0000-0000-0000-00000000000a', s.id,
       'e23c0000-0000-0000-0000-000000000002', 'e23c0000-0000-0000-0000-000000000001', 'inheritance', public.cemetery_today(), 'approved', now()
  from public.cemetery_sales s where s.site_id = (select s2 from pm);
select set_config('cemetery.transfer_id', 'e24c0000-0000-0000-0000-000000000001', true);
update public.cemetery_sales set holder_purchaser_id = 'e23c0000-0000-0000-0000-000000000001' where site_id = (select s2 from pm);
select set_config('cemetery.transfer_id', '', true);
set local role authenticated;
set local "request.jwt.claim.sub" = 'e2000000-0000-0000-0000-000000000001';
select is(
  (select issue from public.cemetery_maintenance_reconciliation('e21c0000-0000-0000-0000-00000000000a') where reference = 'S-002'),
  'holder_changed', 'after a transfer the plot is flagged for a new confirmation'
);
select is(public.cemetery_run_maintenance_billing('e21a0000-0000-0000-0000-00000000000a', (select p2 from pm)), 1,
          'the next run bills S-001 only: the former holder of S-002 is not billed');
select lives_ok(
  $$ select public.cemetery_set_maintenance_payer((select id from public.cemetery_maintenance_plans where site_id = (select s2 from pm)),
                                                  'e23c0000-0000-0000-0000-000000000001', 'New holder after inheritance') $$,
  'a manager re-confirms the payer for the transferred plot'
);
select lives_ok(
  $$ select public.cemetery_set_maintenance_payer((select id from public.cemetery_maintenance_plans where site_id = (select s1 from pm)),
                                                  'e23c0000-0000-0000-0000-000000000002', 'Sister agreed to pay (signed form)') $$,
  'another customer on record can be nominated to pay'
);
select results_eq(
  $$ select reference, responsible_basis, issue from public.cemetery_maintenance_reconciliation('e21c0000-0000-0000-0000-00000000000a')
      where reference in ('S-001', 'S-002') $$,
  $$ values ('S-001'::text, 'nominated_payer'::text, 'ok'::text), ('S-002', 'rights_holder', 'ok') $$,
  'nominated payer and re-confirmed holder are both reconciled'
);

-- ===== Arrears and follow-up =====
set local "request.jwt.claim.sub" = 'e2000000-0000-0000-0000-000000000002';
select ok(
  (select count(*) = 2 and bool_and(overdue_total > 0 and maintenance_overdue > 0) from public.cemetery_arrears()),
  'both payers are in arrears on maintenance'
);
insert into public.cemetery_collection_contacts (org_id, purchaser_id, channel, outcome, promise_date, promise_amount, recorded_by)
values ('e21a0000-0000-0000-0000-00000000000a', 'e23c0000-0000-0000-0000-000000000001', 'phone', 'promise_to_pay',
        public.cemetery_today() + 7, 300, 'e2000000-0000-0000-0000-000000000001');
-- The call was five days ago; the promised date (three days ago) has passed with no payment (208: a promise date
-- cannot precede the call it was made in).
insert into public.cemetery_collection_contacts (org_id, purchaser_id, contacted_at, channel, outcome, promise_date)
values ('e21a0000-0000-0000-0000-00000000000a', 'e23c0000-0000-0000-0000-000000000002', now() - interval '5 days', 'phone',
        'promise_to_pay', public.cemetery_today() - 3);
select results_eq(
  $$ select full_name, promise_status, priority = 0 from public.cemetery_arrears() order by full_name $$,
  $$ values ('Payer One'::text, 'pending'::text, true), ('Payer Two', 'broken', false) $$,
  'a promise not yet due parks the customer; a broken promise keeps them on the call list'
);
select is((select full_name from public.cemetery_arrears() limit 1), 'Payer Two', 'the broken promise is first on the call list');
select is(
  (select recorded_by from public.cemetery_collection_contacts where purchaser_id = 'e23c0000-0000-0000-0000-000000000001'),
  'e2000000-0000-0000-0000-000000000002'::uuid, 'the recorder is the signed-in user, not a client-supplied value'
);
select throws_ok(
  $$ insert into public.cemetery_collection_contacts (org_id, purchaser_id, channel, outcome)
     values ('e21a0000-0000-0000-0000-00000000000a', 'e23c0000-0000-0000-0000-000000000001', 'phone', 'promise_to_pay') $$,
  '23514', null, 'a promise to pay needs a date'
);
reset role;
select throws_like(
  $$ update public.cemetery_collection_contacts set outcome = 'reached' $$,
  'cemetery_history_immutable%', 'the contact log cannot be edited'
);
set local role authenticated;
set local "request.jwt.claim.sub" = 'e2000000-0000-0000-0000-000000000003';
select results_eq(
  $$ select (select count(*) from public.cemetery_collection_contacts)::int, (select count(*) from public.cemetery_arrears())::int $$,
  $$ values (0, 0) $$,
  'another organisation sees none of these contacts or arrears'
);
reset role;

select * from finish();
rollback;
