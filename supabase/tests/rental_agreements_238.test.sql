-- Migration 238 (TD-99): rental agreements without a signed lease. Fictional data only.
-- Derived from the requirement: record an occupant without a signed lease, bill them for utilities
-- and other recoverables, keep recurring rent separate, complete the paperwork later -- without
-- fabricating a signed lease or a date, and without breaking ordinary leases.
begin;
select plan(42);

insert into auth.users (id, email) values
  ('d2380000-0000-0000-0000-000000000001', 'm238-principal@test.propertyvault.example'),
  ('d2380000-0000-0000-0000-000000000002', 'm238-manager-x@test.propertyvault.example'),
  ('d2380000-0000-0000-0000-000000000003', 'm238-accountant-y@test.propertyvault.example');
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2380000-0000-0000-0000-000000000001';
select public.create_organization('M238 Group', 'owner_managed');
reset role;
select public.activate_trial_after_payment((select id from public.organizations where legal_name = 'M238 Group'));
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2380000-0000-0000-0000-000000000001';
select public.create_property((select id from public.organizations where legal_name = 'M238 Group'), 'M238 X', '1 Test St', 'Example Town', 'ZA', 'retail'::public.property_type);
select public.create_property((select id from public.organizations where legal_name = 'M238 Group'), 'M238 Y', '2 Test St', 'Example Town', 'ZA', 'retail'::public.property_type);
reset role;
insert into public.units (property_id, org_id, unit_label, status)
select p.id, p.org_id, v.l, 'vacant' from public.properties p, (values ('X1'), ('X2'), ('X3'), ('X4')) v(l) where p.nickname = 'M238 X';
insert into public.units (property_id, org_id, unit_label, status)
select id, org_id, 'Y1', 'vacant' from public.properties where nickname = 'M238 Y';
insert into public.tenants (org_id, full_name)
select id, v.n from public.organizations, (values ('M238 Occupant'), ('M238 Pending'), ('M238 Single'), ('M238 Standard')) v(n)
where legal_name = 'M238 Group';
-- Manager with operations (not finance) rights at X; accountant with finance (not operations) rights at Y.
insert into public.organization_members (org_id, user_id, role, status, joined_at, property_access_mode)
select o.id, v.u::uuid, v.r::public.organization_member_role, 'active', now(), 'selected'
from public.organizations o, (values ('d2380000-0000-0000-0000-000000000002', 'manager'), ('d2380000-0000-0000-0000-000000000003', 'accountant')) v(u, r)
where o.legal_name = 'M238 Group';
insert into public.property_access (property_id, user_id, property_role, granted_by)
select p.id, 'd2380000-0000-0000-0000-000000000002', 'property_manager', 'd2380000-0000-0000-0000-000000000001' from public.properties p where p.nickname = 'M238 X';
insert into public.property_access (property_id, user_id, property_role, granted_by)
select p.id, 'd2380000-0000-0000-0000-000000000003', 'accountant', 'd2380000-0000-0000-0000-000000000001' from public.properties p where p.nickname = 'M238 Y';

create temp table m238 as select
  (select id from public.organizations where legal_name = 'M238 Group') as org,
  (select id from public.units where unit_label = 'X1' and property_id = (select id from public.properties where nickname = 'M238 X')) as x1,
  (select id from public.units where unit_label = 'X2' and property_id = (select id from public.properties where nickname = 'M238 X')) as x2,
  (select id from public.units where unit_label = 'X3' and property_id = (select id from public.properties where nickname = 'M238 X')) as x3,
  (select id from public.units where unit_label = 'X4' and property_id = (select id from public.properties where nickname = 'M238 X')) as x4,
  (select id from public.tenants where full_name = 'M238 Occupant') as t_occ,
  (select id from public.tenants where full_name = 'M238 Pending') as t_pend,
  (select id from public.tenants where full_name = 'M238 Single') as t_single,
  (select id from public.tenants where full_name = 'M238 Standard') as t_std;
grant select on m238 to authenticated;

-- A verified two-unit occupancy (rent R10,000 excl. 15% VAT, moved in 2026-09-01) and a single-unit
-- one whose VAT is unknown.
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2380000-0000-0000-0000-000000000001';
select public.record_unit_occupancy(array[(select x1 from m238), (select x2 from m238)], (select t_occ from m238),
  10000, 15, date '2026-09-01', 'pending', 20000, 1500, date '2026-10-31');
select public.record_unit_occupancy(array[(select x4 from m238)], (select t_single from m238), 4000, null, null, 'pending');
reset role;
-- An occupancy awaiting verification (as an import leaves it).
insert into public.unit_occupancies (org_id, property_id, tenant_id, status, source, source_reference, agreed_rent)
select (select org from m238), (select property_id from public.units where id = (select x3 from m238)), (select t_pend from m238),
       'pending_verification', 'rental_schedule_import', 'Sched!R9', 3000;
insert into public.unit_occupancy_units (occupancy_id, unit_id, org_id, is_primary)
select id, (select x3 from m238), (select org from m238), true from public.unit_occupancies where tenant_id = (select t_pend from m238);

create temp table m238o as select
  (select id from public.unit_occupancies where tenant_id = (select t_occ from m238)) as occ,
  (select id from public.unit_occupancies where tenant_id = (select t_pend from m238)) as pend,
  (select id from public.unit_occupancies where tenant_id = (select t_single from m238)) as single;
grant select on m238o to authenticated;

select ok(not has_function_privilege('anon', 'public.create_rental_agreement_from_occupancy(uuid, date, date, numeric)', 'execute'),
  'anon cannot create rental agreements');

-- ---- who may set up billing
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2380000-0000-0000-0000-000000000002';
select throws_ok($$ select public.create_rental_agreement_from_occupancy((select occ from m238o), date '2026-12-01') $$,
  '42501', null, 'a manager without finance rights cannot authorise billing');
reset role;
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2380000-0000-0000-0000-000000000003';
select throws_ok($$ select public.create_rental_agreement_from_occupancy((select occ from m238o), date '2026-12-01') $$,
  '42501', null, 'an accountant for another property cannot either');
reset role;

-- ---- validation
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2380000-0000-0000-0000-000000000001';
select throws_ok($$ select public.create_rental_agreement_from_occupancy((select pend from m238o), date '2026-12-01') $$,
  '22023', 'occupancy_not_verified: confirm that this tenant is in occupation before setting up billing',
  'an occupancy awaiting verification cannot be billed');
select throws_ok($$ select public.create_rental_agreement_from_occupancy((select occ from m238o), null) $$,
  '22023', 'invalid_field: the billing start date is required', 'no billing start date is ever invented');
select throws_ok($$ select public.create_rental_agreement_from_occupancy((select occ from m238o), date '2026-08-15') $$,
  '22023', 'invalid_field: billing cannot start before the recorded move-in date', 'billing cannot precede the move-in date');
select throws_ok($$ select public.create_rental_agreement_from_occupancy((select occ from m238o), date '2026-09-01', date '2026-09-01') $$,
  '22023', null, 'recurring rent cannot be backdated before the current month');
select throws_ok($$ select public.create_rental_agreement_from_occupancy((select single from m238o), current_date, date_trunc('month', current_date)::date + 31) $$,
  '22023', null, 'recurring rent with unknown VAT is refused');

-- ---- happy path: utility billing only, no recurring rent
select lives_ok($$ select public.create_rental_agreement_from_occupancy((select occ from m238o), date '2026-11-01') $$,
  'a verified occupancy becomes a rental agreement with a confirmed billing start');
reset role;

select is((select count(*) from public.leases where source_occupancy_id = (select occ from m238o)), 2::bigint,
  'one agreement row per occupied unit');
select is((select count(*) from public.leases where source_occupancy_id = (select occ from m238o)
           and agreement_basis = 'unsigned_agreement' and paperwork_status = 'pending' and status = 'active'
           and start_date = date '2026-11-01' and billing_authorised_by = 'd2380000-0000-0000-0000-000000000001'
           and billing_authorised_at is not null), 2::bigint,
  'both rows say: no signed lease, paperwork pending, billing from the confirmed date, authorised by the principal');
select is((select rent_amount from public.leases where unit_id = (select x1 from m238) and status = 'active'), 11500.00::numeric(10,2),
  'the primary unit carries the full rent including 15% VAT');
select is((select rent_amount_excl_vat from public.leases where unit_id = (select x1 from m238) and status = 'active'), 10000.00::numeric(10,2),
  'and keeps the agreed rent excluding VAT');
select is((select rent_amount from public.leases where unit_id = (select x2 from m238) and status = 'active'), 0.00::numeric(10,2),
  'the second unit carries no rent, so rent is never counted twice');
select is((select count(distinct agreement_group_id) from public.leases where source_occupancy_id = (select occ from m238o)), 1::bigint,
  'both rows belong to one agreement');
select is((select status::text from public.unit_occupancies where id = (select occ from m238o)), 'superseded_by_lease',
  'the occupancy is superseded by the agreement');
select is((select superseded_by_lease_id from public.unit_occupancies where id = (select occ from m238o)),
  (select id from public.leases where unit_id = (select x1 from m238) and status = 'active'),
  'and points at the primary agreement row');
select is((select count(*) from public.units where id in ((select x1 from m238), (select x2 from m238)) and status = 'occupied'), 2::bigint,
  'both units stay occupied');
select is((select count(*) from public.rent_schedules rs join public.leases l on l.id = rs.lease_id where l.source_occupancy_id = (select occ from m238o)), 0::bigint,
  'no rent schedules (so no rent invoices or rent reminders) while recurring rent is off');
select is((select count(*) from public.invoices i join public.leases l on l.id = i.lease_id where l.source_occupancy_id = (select occ from m238o)), 0::bigint,
  'setting up billing creates no invoice');
select is((select count(*) from public.journal_lines jl join public.journal_entries je on je.id = jl.journal_entry_id
           where je.org_id = (select org from m238)), 0::bigint,
  'and posts nothing to the ledger');
select is((select count(*) from public.trust_ledgers tl join public.leases l on l.id = tl.lease_id where l.source_occupancy_id = (select occ from m238o)), 0::bigint,
  'the declared deposit is not posted as a deposit or a receipt');
select is((select public.generate_rent_schedules_for_lease(id) from public.leases where unit_id = (select x1 from m238) and status = 'active'), 0,
  'the scheduled generator skips an agreement with recurring rent off');

-- duplicates
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2380000-0000-0000-0000-000000000001';
select throws_ok($$ select public.create_rental_agreement_from_occupancy((select occ from m238o), date '2026-11-01') $$,
  '22023', 'occupancy_closed: this occupancy has ended or already has an agreement', 'the same occupancy cannot be set up twice');

-- ---- billing works without a signed lease: utilities and other recoverables
create temp table m238i as select public.create_manual_invoice(
  (select org from m238), (select id from public.leases where unit_id = (select x2 from m238) and status = 'active'), (select t_occ from m238),
  date '2026-11-30', date '2026-12-07', 'UTIL-NOV', 'Electricity and water, November 2026', null,
  '[{"description": "Electricity 412 kWh incl. VAT", "quantity": 1, "unitPrice": 1234.56}, {"description": "Water 9 kl incl. VAT", "quantity": 1, "unitPrice": 345.67}]'::jsonb
) as inv;
select is((select amount from public.invoices where id = (select inv from m238i)), 1580.23::numeric(12,2),
  'a utility invoice can be drafted for the agreement');
select lives_ok($$ select public.issue_manual_invoice((select inv from m238i)) $$, 'and issued');
select is((select sum(jl.debit) from public.journal_lines jl join public.journal_entries je on je.id = jl.journal_entry_id
           join public.chart_of_accounts a on a.id = jl.account_id
           where je.source_id = (select inv from m238i) and a.code = '1100'), 1580.23::numeric,
  'issuing posts the receivable');
select lives_ok($$ select public.record_invoice_payment((select inv from m238i), 1000, date '2026-12-05', 'eft', 'TEST-PAY', null) $$,
  'a part payment is allocated');
select throws_ok($$ select public.record_invoice_payment((select inv from m238i), 600, date '2026-12-06', 'eft', 'TEST-PAY2', null) $$,
  'P0001', null, 'overpayment is still refused');

-- ---- switching recurring rent on later
select throws_ok($$ select public.set_rental_agreement_rent_invoicing((select id from public.leases where unit_id = (select x2 from m238) and status = 'active'), date_trunc('month', current_date)::date) $$,
  '22023', null, 'the rent-free second unit row cannot carry recurring rent');
select lives_ok($$ select public.set_rental_agreement_rent_invoicing((select id from public.leases where unit_id = (select x1 from m238) and status = 'active'), date_trunc('month', current_date)::date) $$,
  'recurring rent can be switched on from this month');
reset role;
select ok((select count(*) from public.rent_schedules rs join public.leases l on l.id = rs.lease_id where l.unit_id = (select x1 from m238) and l.status = 'active') >= 1,
  'rent schedules now exist');
select is((select min(due_date) from public.rent_schedules rs join public.leases l on l.id = rs.lease_id where l.unit_id = (select x1 from m238) and l.status = 'active'),
  date_trunc('month', current_date)::date, 'starting this month, never earlier');
select is((select distinct amount from public.rent_schedules rs join public.leases l on l.id = rs.lease_id where l.unit_id = (select x1 from m238) and l.status = 'active'),
  11500.00::numeric, 'for the VAT-inclusive rent');

-- ---- the table API cannot fabricate or edit billing authorisation
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2380000-0000-0000-0000-000000000001';
select throws_ok($$ update public.leases set rent_amount = 1 where unit_id = (select x1 from m238) and status = 'active' $$,
  '42501', null, 'an agreement''s rent cannot be edited directly');
select throws_ok($$ update public.leases set billing_authorised_by = 'd2380000-0000-0000-0000-000000000002' where unit_id = (select x1 from m238) and status = 'active' $$,
  '42501', null, 'billing authorisation cannot be rewritten');
select throws_ok($$ insert into public.leases (org_id, unit_id, start_date, rent_amount, status, agreement_basis, paperwork_status, billing_authorised_at, rent_amount_excl_vat)
                    values ((select org from m238), (select x3 from m238), current_date, 100, 'draft', 'unsigned_agreement', 'pending', now(), 100) $$,
  '42501', null, 'an unsigned agreement cannot be inserted directly');

-- ---- paperwork later
select throws_ok($$ select public.record_rental_agreement_paperwork((select id from public.leases where unit_id = (select x1 from m238) and status = 'active')) $$,
  '22023', null, 'paperwork needs a document or a note');
select lives_ok($$ select public.record_rental_agreement_paperwork((select id from public.leases where unit_id = (select x1 from m238) and status = 'active'), null, 'Signed copy in the office file, 2026-12-06') $$,
  'paperwork can be recorded later');
reset role;
select is((select count(*) from public.leases where source_occupancy_id = (select occ from m238o) and paperwork_status = 'on_file' and agreement_basis = 'unsigned_agreement'), 2::bigint,
  'it covers every unit row and the agreement keeps its history');

-- ---- ordinary leases are unchanged
insert into public.leases (org_id, unit_id, start_date, rent_amount, deposit_amount, status, source)
values ((select org from m238), (select x3 from m238), date_trunc('month', current_date)::date, 5000, 0, 'active', 'manual');
select ok((select public.generate_rent_schedules_for_lease(id) from public.leases where unit_id = (select x3 from m238) and status = 'active') >= 1,
  'an ordinary active lease still generates rent schedules');

-- ---- the first unit chosen stays primary whatever the ids are (DISTINCT used to reorder them)
insert into public.units (property_id, org_id, unit_label, status)
select id, org_id, v.l, 'vacant' from public.properties, (values ('Y2'), ('Y3')) v(l) where nickname = 'M238 Y';
create temp table m238y as select
  (select max(id::text)::uuid from public.units where unit_label in ('Y2', 'Y3') and org_id = (select org from m238)) as hi,
  (select min(id::text)::uuid from public.units where unit_label in ('Y2', 'Y3') and org_id = (select org from m238)) as lo;
grant select on m238y to authenticated;
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2380000-0000-0000-0000-000000000001';
select public.record_unit_occupancy(array[(select hi from m238y), (select lo from m238y)], (select t_std from m238), 1000, 0);
reset role;
select is((select unit_id from public.unit_occupancy_units ou join public.unit_occupancies o on o.id = ou.occupancy_id
           where o.tenant_id = (select t_std from m238) and ou.is_primary), (select hi from m238y),
  'the first unit chosen is the primary unit even when its id sorts last');

select * from finish();
rollback;
