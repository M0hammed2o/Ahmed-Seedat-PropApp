-- Migration 205: regression tests for the independent verifier's findings on 202-203 (2026-11-18). Each block
-- reproduces a finding that passed before 205 and must now be refused or corrected.
--   F1 the older create function bypassed the plot rules; F2 archived payers were billed; F3 a confirmation survived a
--   change of rights holder; F4 a designation could be written while a charge was live; F6 an arrangement in arrears
--   parked the customer and do-not-call was permanent; F7 promise tracking and contact backdating.

begin;
select plan(30);

insert into auth.users (id, email) values
  ('e5000000-0000-0000-0000-000000000001', 'harden-manager@test.propertyvault.example'),
  ('e5000000-0000-0000-0000-000000000002', 'harden-otherorg@test.propertyvault.example');
insert into public.organizations (id, legal_name, org_type, status, cemetery_enabled) values
  ('e51a0000-0000-0000-0000-00000000000a', 'Hardening Org A', 'agency', 'active', true),
  ('e51a0000-0000-0000-0000-00000000000b', 'Hardening Org B', 'agency', 'active', true);
insert into public.organization_members (org_id, user_id, role, status, joined_at) values
  ('e51a0000-0000-0000-0000-00000000000a', 'e5000000-0000-0000-0000-000000000001', 'manager', 'active', now()),
  ('e51a0000-0000-0000-0000-00000000000b', 'e5000000-0000-0000-0000-000000000002', 'principal', 'active', now());
insert into public.cemeteries (id, org_id, name, is_demo) values
  ('e51c0000-0000-0000-0000-00000000000a', 'e51a0000-0000-0000-0000-00000000000a', 'Hardening Park', true);
insert into public.cemetery_sections (id, org_id, cemetery_id, code, name, sites_per_row) values
  ('e52c0000-0000-0000-0000-00000000000a', 'e51a0000-0000-0000-0000-00000000000a', 'e51c0000-0000-0000-0000-00000000000a', 'H', 'Section H', 6);
insert into public.cemetery_purchasers (id, org_id, full_name) values
  ('e53c0000-0000-0000-0000-000000000001', 'e51a0000-0000-0000-0000-00000000000a', 'Alpha'),
  ('e53c0000-0000-0000-0000-000000000002', 'e51a0000-0000-0000-0000-00000000000a', 'Beta'),
  ('e53c0000-0000-0000-0000-000000000003', 'e51a0000-0000-0000-0000-00000000000a', 'Gamma'),
  ('e53c0000-0000-0000-0000-000000000004', 'e51a0000-0000-0000-0000-00000000000a', 'Delta'),
  ('e53c0000-0000-0000-0000-000000000005', 'e51a0000-0000-0000-0000-00000000000a', 'Epsilon');
select public.cemetery_generate_sites('e52c0000-0000-0000-0000-00000000000a', 6);

create temporary table hx on commit drop as
select date_trunc('month', public.cemetery_today() - interval '4 months')::date as m0,
       date_trunc('month', public.cemetery_today() - interval '3 months')::date as m1,
       date_trunc('month', public.cemetery_today() - interval '2 months')::date as m2;
grant select on hx to authenticated;
create or replace function pg_temp.site(p_ref text) returns uuid language sql stable as
  $$ select id from public.cemetery_sites where reference = p_ref $$;
create or replace function pg_temp.sale(p_ref text) returns uuid language sql stable as
  $$ select s.id from public.cemetery_sales s join public.cemetery_sites t on t.id = s.site_id
      where t.reference = p_ref and s.status = 'active' $$;
create or replace function pg_temp.plan(p_ref text) returns uuid language sql stable as
  $$ select m.id from public.cemetery_maintenance_plans m join public.cemetery_sites t on t.id = m.site_id
      where t.reference = p_ref and m.status <> 'ended' $$;
-- Migration 220 removed PUBLIC's default EXECUTE on new functions; these helpers are called as authenticated.
grant execute on function pg_temp.site(text) to authenticated;
grant execute on function pg_temp.sale(text) to authenticated;
grant execute on function pg_temp.plan(text) to authenticated;


-- H-001 Alpha; H-002 Beta; H-003 Epsilon; H-004 Alpha then cancelled; H-005 Beta; H-006 unsold.
select public.cemetery_record_sale(pg_temp.site('H-001'), 'e53c0000-0000-0000-0000-000000000001', 5000, public.cemetery_today() - 200, 0, 'eft', null, null);
select public.cemetery_record_sale(pg_temp.site('H-002'), 'e53c0000-0000-0000-0000-000000000002', 5000, public.cemetery_today() - 200, 0, 'eft', null, null);
select public.cemetery_record_sale(pg_temp.site('H-003'), 'e53c0000-0000-0000-0000-000000000005', 5000, public.cemetery_today() - 200, 0, 'eft', null, null);
select public.cemetery_record_sale(pg_temp.site('H-004'), 'e53c0000-0000-0000-0000-000000000001', 5000, public.cemetery_today() - 200, 0, 'eft', null, null);
select public.cemetery_record_sale(pg_temp.site('H-005'), 'e53c0000-0000-0000-0000-000000000002', 5000, public.cemetery_today() - 200, 0, 'eft', null, null);
select public.cemetery_cancel_sale(pg_temp.sale('H-004'), 'Test cancellation', public.cemetery_today() - 150);

-- ===== F1: every path is plot-linked and pending =====
select throws_like(
  $$ insert into public.cemetery_maintenance_plans (org_id, purchaser_id, sale_id, description, amount, frequency, start_date, status)
     values ('e51a0000-0000-0000-0000-00000000000a', 'e53c0000-0000-0000-0000-000000000002', pg_temp.sale('H-005'), 'x', 150, 'monthly',
             (select m0 from hx), 'active') $$,
  'cemetery_responsible_unconfirmed%', 'a direct insert naming only a sale gets the plot rules: no active charge without confirmation'
);
set local role authenticated;
set local "request.jwt.claim.sub" = 'e5000000-0000-0000-0000-000000000001';
select throws_like(
  $$ select public.cemetery_create_maintenance_plan('e53c0000-0000-0000-0000-000000000001', 'Grave maintenance', 150, 'monthly', (select m0 from hx)) $$,
  'cemetery_plot_required%', 'the older create function refuses a charge that names no plot'
);
select throws_like(
  $$ select public.cemetery_create_maintenance_plan('e53c0000-0000-0000-0000-000000000001', 'Grave maintenance', 150, 'monthly', (select m0 from hx),
                                                    (select id from public.cemetery_sales where site_id = pg_temp.site('H-004'))) $$,
  'cemetery_plot_not_sold%', 'the older create function refuses a cancelled sale'
);
select lives_ok(
  $$ select public.cemetery_create_maintenance_plan('e53c0000-0000-0000-0000-000000000001', 'Grave maintenance', 150, 'monthly', (select m0 from hx),
                                                    pg_temp.sale('H-001')) $$,
  'the older create function still works for a sold plot'
);
select results_eq(
  $$ select site_id, status from public.cemetery_maintenance_plans where sale_id = pg_temp.sale('H-001') $$,
  $$ select pg_temp.site('H-001'), 'pending'::text $$,
  'its plan is linked to the plot and waits for confirmation'
);
select throws_ok(
  $$ select public.cemetery_create_maintenance_plan('e53c0000-0000-0000-0000-000000000001', 'Again', 150, 'monthly', (select m0 from hx),
                                                    pg_temp.sale('H-001')) $$,
  '23505', null, 'a second charge on the same plot is refused (no double billing)'
);

-- Enrol the other sold plots (H-002, H-003, H-005); confirm H-001 and H-003; H-002 is paid by Gamma (nominated).
select is(
  (public.cemetery_enrol_maintenance('e51c0000-0000-0000-0000-00000000000a', 150, (select m0 from hx), 'Grave maintenance', false) ->> 'to_enrol')::int,
  3, 'enrolment adds the three sold plots without a charge'
);
select is(
  (public.cemetery_confirm_maintenance_plans(array[pg_temp.plan('H-001'), pg_temp.plan('H-003')], 'Holders confirmed') ->> 'confirmed')::int,
  2, 'two charges confirmed'
);
select lives_ok(
  $$ select public.cemetery_set_maintenance_payer(pg_temp.plan('H-002'), 'e53c0000-0000-0000-0000-000000000003', 'Gamma pays (signed form)') $$,
  'a nominated payer is confirmed for H-002'
);
select results_eq(
  $$ select confirmed_sale_id, confirmed_holder_id from public.cemetery_maintenance_plans where id = pg_temp.plan('H-002') $$,
  $$ select pg_temp.sale('H-002'), 'e53c0000-0000-0000-0000-000000000002'::uuid $$,
  'the confirmation records the sale and rights holder it was given for'
);
select is(public.cemetery_run_maintenance_billing('e51a0000-0000-0000-0000-00000000000a', (select m0 from hx)), 3,
          'first month: the three confirmed charges are billed; the pending one is not');

-- ===== F2 / F3: archived payer; change of rights holder under a nominated payer =====
reset role;
update public.cemetery_purchasers set archived_at = now() where id = 'e53c0000-0000-0000-0000-000000000005';
insert into public.cemetery_rights_transfers (id, org_id, sale_id, from_purchaser_id, to_purchaser_id, reason, effective_date, status, decided_at)
values ('e54c0000-0000-0000-0000-000000000001', 'e51a0000-0000-0000-0000-00000000000a', pg_temp.sale('H-002'),
        'e53c0000-0000-0000-0000-000000000002', 'e53c0000-0000-0000-0000-000000000004', 'sale', public.cemetery_today(), 'approved', now());
select set_config('cemetery.transfer_id', 'e54c0000-0000-0000-0000-000000000001', true);
update public.cemetery_sales set holder_purchaser_id = 'e53c0000-0000-0000-0000-000000000004' where id = pg_temp.sale('H-002');
select set_config('cemetery.transfer_id', '', true);
set local role authenticated;
set local "request.jwt.claim.sub" = 'e5000000-0000-0000-0000-000000000001';
select is(public.cemetery_run_maintenance_billing('e51a0000-0000-0000-0000-00000000000a', (select m1 from hx)), 1,
          'next month: the archived payer and the nominated payer of a transferred plot are not billed');
select results_eq(
  $$ select reference, category from public.cemetery_maintenance_register('e51c0000-0000-0000-0000-00000000000a') order by reference $$,
  $$ values ('H-001'::text, 'customer_billable'::text), ('H-002', 'awaiting_confirmation'), ('H-003', 'awaiting_confirmation'),
            ('H-004', 'internal'), ('H-005', 'awaiting_confirmation'), ('H-006', 'internal') $$,
  'the register shows both as awaiting confirmation, matching the billing run'
);
select is(
  (select issue from public.cemetery_maintenance_reconciliation('e51c0000-0000-0000-0000-00000000000a') where reference = 'H-002'),
  'holder_changed', 'reconciliation flags the transferred plot'
);
reset role;
select throws_like(
  $$ update public.cemetery_maintenance_plans set amount = 160 where id = pg_temp.plan('H-002') $$,
  'cemetery_responsible_unconfirmed%', 'a stale confirmation cannot be carried forward by editing the plan'
);
set local role authenticated;
set local "request.jwt.claim.sub" = 'e5000000-0000-0000-0000-000000000001';
select lives_ok(
  $$ select public.cemetery_set_maintenance_payer(pg_temp.plan('H-002'), 'e53c0000-0000-0000-0000-000000000003', 'New owner Delta agrees Gamma keeps paying') $$,
  'the payer is re-confirmed for the new owner'
);
select is(public.cemetery_run_maintenance_billing('e51a0000-0000-0000-0000-00000000000a', (select m2 from hx)), 2,
          'after re-confirmation H-002 is billed again');
select is(
  (select sale_id from public.cemetery_invoices where maintenance_plan_id = pg_temp.plan('H-002') and billing_period = (select m2 from hx)),
  pg_temp.sale('H-002'), 'the invoice carries the current sale'
);

-- ===== F4: designations and live charges cannot coexist, whatever the path =====
reset role;
select throws_like(
  $$ insert into public.cemetery_plot_designations (org_id, site_id, kind, reason)
     values ('e51a0000-0000-0000-0000-00000000000a', pg_temp.site('H-005'), 'exempt', 'direct write') $$,
  'cemetery_plot_has_charge%', 'a designation cannot be written directly while the plot has a pending charge'
);
select lives_ok(
  $$ insert into public.cemetery_plot_designations (org_id, site_id, kind, reason)
     values ('e51a0000-0000-0000-0000-00000000000a', pg_temp.site('H-006'), 'internal', 'Show grave') $$,
  'a plot without a charge can be designated'
);

-- ===== F6 / F7: arrears =====
set local role authenticated;
set local "request.jwt.claim.sub" = 'e5000000-0000-0000-0000-000000000001';
-- Epsilon: one overdue invoice under an arrangement whose instalments are already overdue (behind).
select public.cemetery_create_payment_plan(
  (select id from public.cemetery_invoices where purchaser_id = 'e53c0000-0000-0000-0000-000000000005'), 0, 2, 'monthly', public.cemetery_today() - 40);
-- Gamma: both overdue invoices under arrangements that start in the future (up to date).
select public.cemetery_create_payment_plan(i.id, 0, 2, 'monthly', public.cemetery_today() + 10)
  from public.cemetery_invoices i where i.purchaser_id = 'e53c0000-0000-0000-0000-000000000003';
select results_eq(
  $$ select full_name, has_arrangement, priority > 0 from public.cemetery_arrears()
      where full_name in ('Epsilon', 'Gamma') order by full_name $$,
  $$ values ('Epsilon'::text, true, true), ('Gamma', true, false) $$,
  'an arrangement parks the customer only while its instalments are up to date'
);
-- Alpha: do-not-call, later a promise of R300, later still no answer.
insert into public.cemetery_collection_contacts (org_id, purchaser_id, contacted_at, channel, outcome) values
  ('e51a0000-0000-0000-0000-00000000000a', 'e53c0000-0000-0000-0000-000000000001', now() - interval '5 days', 'phone', 'do_not_call');
insert into public.cemetery_collection_contacts (org_id, purchaser_id, contacted_at, channel, outcome, promise_date, promise_amount) values
  ('e51a0000-0000-0000-0000-00000000000a', 'e53c0000-0000-0000-0000-000000000001', now() - interval '3 days', 'phone', 'promise_to_pay',
   public.cemetery_today() - 1, 300);
insert into public.cemetery_collection_contacts (org_id, purchaser_id, contacted_at, channel, outcome) values
  ('e51a0000-0000-0000-0000-00000000000a', 'e53c0000-0000-0000-0000-000000000001', now() - interval '1 day', 'phone', 'no_answer');
select public.cemetery_record_ledger_payment('e53c0000-0000-0000-0000-000000000001', 100, public.cemetery_today(), 'cash', 'cash_receipt', 'CR 501');
select results_eq(
  $$ select last_outcome, promise_status, priority > 0 from public.cemetery_arrears() where full_name = 'Alpha' $$,
  $$ values ('no_answer'::text, 'broken'::text, true) $$,
  'do-not-call lapses once a later contact happens; a later no-answer keeps the broken promise; a part-payment does not keep it'
);
select public.cemetery_record_ledger_payment('e53c0000-0000-0000-0000-000000000001', 250, public.cemetery_today(), 'cash', 'cash_receipt', 'CR 502');
select is((select promise_status from public.cemetery_arrears() where full_name = 'Alpha'), 'kept',
          'the promise is kept once payments since the call reach the promised amount');
insert into public.cemetery_collection_contacts (org_id, purchaser_id, contacted_at, channel, outcome) values
  ('e51a0000-0000-0000-0000-00000000000a', 'e53c0000-0000-0000-0000-000000000001', now() - interval '1 hour', 'phone', 'do_not_call');
select is((select priority from public.cemetery_arrears() where full_name = 'Alpha'), 0::numeric,
          'do-not-call applies while it is the latest outcome');
select throws_like(
  $$ insert into public.cemetery_collection_contacts (org_id, purchaser_id, contacted_at, channel, outcome)
     values ('e51a0000-0000-0000-0000-00000000000a', 'e53c0000-0000-0000-0000-000000000001', now() - interval '40 days', 'phone', 'reached') $$,
  'cemetery_contact_too_old%', 'a contact cannot be backdated more than 30 days'
);

-- ===== Roles and isolation =====
reset role;
create temporary table ids on commit drop as select pg_temp.plan('H-005') as p5, pg_temp.sale('H-005') as s5;
grant select on ids to authenticated;
set local role authenticated;
set local "request.jwt.claim.sub" = 'e5000000-0000-0000-0000-000000000002';
select throws_ok(
  $$ select public.cemetery_create_maintenance_plan('e53c0000-0000-0000-0000-000000000001', 'x', 150, 'monthly', (select m0 from hx), (select s5 from ids)) $$,
  '42501', null, 'another organisation cannot create a charge here'
);
select throws_ok(
  $$ select public.cemetery_confirm_maintenance_plans(array[(select p5 from ids)], 'x') $$,
  '42501', null, 'another organisation cannot confirm a charge here'
);
select is((select count(*)::int from public.cemetery_arrears()), 0, 'another organisation sees no arrears here');
reset role;
select is(
  (select count(*)::int from public.cemetery_maintenance_plans m
     where m.org_id = 'e51a0000-0000-0000-0000-00000000000a' and m.site_id is null),
  0, 'no plan without a plot exists'
);
select ok(
  not has_function_privilege('authenticated', 'public.cemetery_designation_guard()', 'execute'),
  'the designation guard is not callable directly'
);

select * from finish();
rollback;
