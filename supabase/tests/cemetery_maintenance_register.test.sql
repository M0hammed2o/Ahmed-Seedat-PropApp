-- Migration 203: every plot appears in the maintenance register in exactly one category; customer billing still needs a
-- confirmed payer on a sold plot; unsold and reserved plots are park-maintained (never customer debt); exemptions and
-- internal designations block billing; reporting values categories at a configurable standard amount.

begin;
select plan(20);

insert into auth.users (id, email) values
  ('e3000000-0000-0000-0000-000000000001', 'register-manager@test.propertyvault.example'),
  ('e3000000-0000-0000-0000-000000000002', 'register-accountant@test.propertyvault.example'),
  ('e3000000-0000-0000-0000-000000000003', 'register-otherorg@test.propertyvault.example');
insert into public.organizations (id, legal_name, org_type, status, cemetery_enabled) values
  ('e31a0000-0000-0000-0000-00000000000a', 'Register Org A', 'agency', 'active', true),
  ('e31a0000-0000-0000-0000-00000000000b', 'Register Org B', 'agency', 'active', true);
insert into public.organization_members (org_id, user_id, role, status, joined_at) values
  ('e31a0000-0000-0000-0000-00000000000a', 'e3000000-0000-0000-0000-000000000001', 'manager', 'active', now()),
  ('e31a0000-0000-0000-0000-00000000000a', 'e3000000-0000-0000-0000-000000000002', 'accountant', 'active', now()),
  ('e31a0000-0000-0000-0000-00000000000b', 'e3000000-0000-0000-0000-000000000003', 'principal', 'active', now());
insert into public.cemeteries (id, org_id, name, is_demo) values
  ('e31c0000-0000-0000-0000-00000000000a', 'e31a0000-0000-0000-0000-00000000000a', 'Register Park', true);
insert into public.cemetery_sections (id, org_id, cemetery_id, code, name, sites_per_row) values
  ('e32c0000-0000-0000-0000-00000000000a', 'e31a0000-0000-0000-0000-00000000000a', 'e31c0000-0000-0000-0000-00000000000a', 'R', 'Section R', 4);
insert into public.cemetery_purchasers (id, org_id, full_name) values
  ('e33c0000-0000-0000-0000-000000000001', 'e31a0000-0000-0000-0000-00000000000a', 'Holder One');
select public.cemetery_generate_sites('e32c0000-0000-0000-0000-00000000000a', 8);
-- Sold: R-001..R-004 and R-008. R-005 available, R-006 reserved, R-007 available (designated internal later).
select public.cemetery_record_sale(id, 'e33c0000-0000-0000-0000-000000000001', 5000, public.cemetery_today() - 100, 0, 'eft', null, null)
  from public.cemetery_sites where reference in ('R-001', 'R-002', 'R-003', 'R-004', 'R-008');
select public.cemetery_reserve_site((select id from public.cemetery_sites where reference = 'R-006'),
                                    'e33c0000-0000-0000-0000-000000000001', null, null, public.cemetery_today() - 5);

set local role authenticated;
set local "request.jwt.claim.sub" = 'e3000000-0000-0000-0000-000000000001';
-- Exempt R-004 before enrolment; enrolment must skip it.
select lives_ok(
  $$ select public.cemetery_set_plot_designation((select id from public.cemetery_sites where reference = 'R-004'), 'exempt',
                                                 'Indigent burial, council letter 2024/17') $$,
  'a manager exempts a sold plot with a reason'
);
select results_eq(
  $$ select (r->>'to_enrol')::int, (r->>'skipped_designated')::int
       from (select public.cemetery_enrol_maintenance('e31c0000-0000-0000-0000-00000000000a', 150, date_trunc('month', public.cemetery_today())::date, 'Grave maintenance', false) r) x $$,
  $$ values (4, 1) $$,
  'enrolment skips the exempt plot'
);
-- R-001 confirmed (billable), R-002 pending, R-003 plan ended (unassigned), R-008 suspended.
select public.cemetery_confirm_maintenance_plans(
  array(select m.id from public.cemetery_maintenance_plans m join public.cemetery_sites s on s.id = m.site_id where s.reference in ('R-001', 'R-008')),
  'Register checked');
select public.cemetery_set_maintenance_plan_status(
  (select m.id from public.cemetery_maintenance_plans m join public.cemetery_sites s on s.id = m.site_id where s.reference = 'R-008'), 'suspended');
select public.cemetery_set_maintenance_plan_status(
  (select m.id from public.cemetery_maintenance_plans m join public.cemetery_sites s on s.id = m.site_id where s.reference = 'R-003'), 'ended');
select lives_ok(
  $$ select public.cemetery_set_plot_designation((select id from public.cemetery_sites where reference = 'R-007'), 'internal',
                                                 'Park-owned show grave') $$,
  'an unsold plot can be designated internal'
);

select is((select count(*)::int from public.cemetery_maintenance_register('e31c0000-0000-0000-0000-00000000000a')), 8,
          'every plot is in the register');
select results_eq(
  $$ select reference, category from public.cemetery_maintenance_register('e31c0000-0000-0000-0000-00000000000a') $$,
  $$ values ('R-001'::text, 'customer_billable'::text), ('R-002', 'awaiting_confirmation'), ('R-003', 'unassigned'),
            ('R-004', 'exempt'), ('R-005', 'internal'), ('R-006', 'internal'), ('R-007', 'internal'), ('R-008', 'suspended') $$,
  'each plot has exactly one category'
);
select is(
  (select reserved from public.cemetery_maintenance_summary('e31c0000-0000-0000-0000-00000000000a') where category = 'internal'),
  1, 'the reserved plot is counted within internal (park-maintained, no customer debt)'
);
select is(
  (select value_at_standard from public.cemetery_maintenance_summary('e31c0000-0000-0000-0000-00000000000a') where category = 'internal'),
  null::numeric, 'without a configured standard amount nothing is invented'
);
select lives_ok(
  $$ select public.cemetery_set_maintenance_standard('e31c0000-0000-0000-0000-00000000000a', 150) $$,
  'a manager sets the standard monthly amount'
);
select results_eq(
  $$ select category, plots, billed_monthly, value_at_standard from public.cemetery_maintenance_summary('e31c0000-0000-0000-0000-00000000000a') $$,
  $$ values ('awaiting_confirmation'::text, 1, 0::numeric, 150::numeric), ('customer_billable', 1, 150, 150), ('exempt', 1, 0, 150),
            ('internal', 3, 0, 450), ('suspended', 1, 0, 150), ('unassigned', 1, 0, 150) $$,
  'summary: counts, billed value (plans) and value at the standard amount per category'
);

-- ===== Guards =====
select throws_like(
  $$ select public.cemetery_set_plot_designation((select id from public.cemetery_sites where reference = 'R-001'), 'exempt', 'x') $$,
  'cemetery_plot_has_charge%', 'a plot with a live charge cannot be exempted until the charge is suspended or ended'
);
select throws_ok(
  $$ select public.cemetery_set_plot_designation((select id from public.cemetery_sites where reference = 'R-003'), 'exempt', ' ') $$,
  '22023', 'cemetery_reason_required', 'a designation needs a reason'
);
reset role;
select throws_like(
  $$ insert into public.cemetery_maintenance_plans (org_id, purchaser_id, site_id, description, amount, frequency, start_date, status, responsible_basis)
     select 'e31a0000-0000-0000-0000-00000000000a', 'e33c0000-0000-0000-0000-000000000001', id, 'x', 150, 'monthly', date_trunc('month', public.cemetery_today())::date, 'pending', 'rights_holder'
       from public.cemetery_sites where reference = 'R-004' $$,
  'cemetery_plot_designated%', 'no charge can be created on an exempt plot, whatever the path'
);
select throws_like(
  $$ insert into public.cemetery_maintenance_plans (org_id, purchaser_id, site_id, description, amount, frequency, start_date, status, responsible_basis)
     select 'e31a0000-0000-0000-0000-00000000000a', 'e33c0000-0000-0000-0000-000000000001', id, 'x', 150, 'monthly', date_trunc('month', public.cemetery_today())::date, 'pending', 'nominated_payer'
       from public.cemetery_sites where reference = 'R-006' $$,
  'cemetery_plot_not_sold%', 'a reserved (unsold) plot cannot carry a customer charge'
);
set local role authenticated;
set local "request.jwt.claim.sub" = 'e3000000-0000-0000-0000-000000000001';
select is(public.cemetery_run_maintenance_billing('e31a0000-0000-0000-0000-00000000000a', date_trunc('month', public.cemetery_today())::date), 1,
          'billing invoices only the customer-billable plot');

set local "request.jwt.claim.sub" = 'e3000000-0000-0000-0000-000000000002';
select throws_ok(
  $$ select public.cemetery_set_maintenance_standard('e31c0000-0000-0000-0000-00000000000a', 200) $$,
  '42501', null, 'an accountant cannot change the standard amount'
);
select throws_ok(
  $$ select public.cemetery_set_plot_designation((select id from public.cemetery_sites where reference = 'R-003'), 'internal', 'x') $$,
  '42501', null, 'an accountant cannot designate plots'
);
select is((select count(*)::int from public.cemetery_maintenance_register('e31c0000-0000-0000-0000-00000000000a')), 8,
          'an accountant can read the register');

set local "request.jwt.claim.sub" = 'e3000000-0000-0000-0000-000000000001';
select lives_ok(
  $$ select public.cemetery_set_plot_designation((select id from public.cemetery_sites where reference = 'R-004'), null, 'Exemption withdrawn by the board') $$,
  'a manager ends an exemption with a reason'
);
select is(
  (select category from public.cemetery_maintenance_register('e31c0000-0000-0000-0000-00000000000a') where reference = 'R-004'),
  'unassigned', 'the plot returns to unassigned; the ended exemption stays in the history'
);
set local "request.jwt.claim.sub" = 'e3000000-0000-0000-0000-000000000003';
select is((select count(*)::int from public.cemetery_maintenance_register('e31c0000-0000-0000-0000-00000000000a')), 0,
          'another organisation sees none of these plots');
reset role;

select * from finish();
rollback;
