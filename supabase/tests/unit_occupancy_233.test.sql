-- Migration 233: occupancy without a lease.
-- Proves: an authorised user can record an occupied unit (or several units on one rent) without a
-- lease; nothing bills, schedules or invents a date; isolation across organisations and selected
-- property access; a lease supersedes the occupancy; ending restores vacancy; staged occupancies
-- awaiting verification do not mark a unit occupied.
begin;
select plan(34);

insert into auth.users (id, email) values
  ('d2330000-0000-0000-0000-000000000001', 'm233-principal@test.propertyvault.example'),
  ('d2330000-0000-0000-0000-000000000002', 'm233-selected-agent@test.propertyvault.example'),
  ('d2330000-0000-0000-0000-000000000003', 'm233-other-org@test.propertyvault.example');

set local role authenticated;
set local "request.jwt.claim.sub" = 'd2330000-0000-0000-0000-000000000001';
select public.create_organization('M233 Group', 'owner_managed');
reset role;
select public.activate_trial_after_payment((select id from public.organizations where legal_name = 'M233 Group'));

set local role authenticated;
set local "request.jwt.claim.sub" = 'd2330000-0000-0000-0000-000000000003';
select public.create_organization('M233 Other Org', 'owner_managed');
reset role;
select public.activate_trial_after_payment((select id from public.organizations where legal_name = 'M233 Other Org'));

set local role authenticated;
set local "request.jwt.claim.sub" = 'd2330000-0000-0000-0000-000000000001';
select public.create_property((select id from public.organizations where legal_name = 'M233 Group'),
  'M233 Centre', '7 Test Street', 'Example Town', 'ZA', 'retail'::public.property_type);
select public.create_property((select id from public.organizations where legal_name = 'M233 Group'),
  'M233 Houses', '9 Test Road', 'Example Town', 'ZA', 'house'::public.property_type);
insert into public.units (property_id, org_id, unit_label, status)
select p.id, p.org_id, v.label, 'vacant'
from public.properties p, (values ('G1'), ('G2'), ('G3'), ('G4'), ('G5')) as v(label)
where p.nickname = 'M233 Centre';
insert into public.units (property_id, org_id, unit_label, status)
select p.id, p.org_id, 'H1', 'vacant' from public.properties p where p.nickname = 'M233 Houses';
insert into public.tenants (org_id, full_name)
select id, v.n from public.organizations o, (values ('M233 Tenant A'), ('M233 Tenant B')) as v(n)
where o.legal_name = 'M233 Group';
reset role;

-- Selected-access agent: read-only on M233 Houses only.
insert into public.organization_members (org_id, user_id, role, status, joined_at, property_access_mode)
select id, 'd2330000-0000-0000-0000-000000000002', 'agent', 'active', now(), 'selected'
from public.organizations where legal_name = 'M233 Group';
insert into public.property_access (property_id, user_id, property_role, granted_by)
select id, 'd2330000-0000-0000-0000-000000000002', 'read_only', 'd2330000-0000-0000-0000-000000000001'
from public.properties where nickname = 'M233 Houses';

create temp table m233 as
select
  (select id from public.organizations where legal_name = 'M233 Group') as org,
  (select id from public.units where unit_label = 'G1' and property_id = (select id from public.properties where nickname = 'M233 Centre')) as g1,
  (select id from public.units where unit_label = 'G2' and property_id = (select id from public.properties where nickname = 'M233 Centre')) as g2,
  (select id from public.units where unit_label = 'G3' and property_id = (select id from public.properties where nickname = 'M233 Centre')) as g3,
  (select id from public.units where unit_label = 'G4' and property_id = (select id from public.properties where nickname = 'M233 Centre')) as g4,
  (select id from public.units where unit_label = 'G5' and property_id = (select id from public.properties where nickname = 'M233 Centre')) as g5,
  (select id from public.units where unit_label = 'H1') as h1,
  (select id from public.tenants where full_name = 'M233 Tenant A') as ta,
  (select id from public.tenants where full_name = 'M233 Tenant B') as tb;
grant select on m233 to authenticated;

-- ---- privileges
select ok(not has_function_privilege('anon', 'public.record_unit_occupancy(uuid[], uuid, numeric, numeric, date, public.occupancy_paperwork_status, numeric, numeric, date, text)', 'execute'),
  'anon cannot record an occupancy');
select ok(not has_function_privilege('authenticated', 'public.refresh_unit_occupancy_status(uuid)', 'execute'),
  'the status helper is internal');
select ok(not has_table_privilege('authenticated', 'public.unit_occupancies', 'insert'),
  'no direct client inserts into unit_occupancies');

-- ---- principal records a two-unit occupancy with no lease and no dates
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2330000-0000-0000-0000-000000000001';
select lives_ok($$
  select public.record_unit_occupancy(array[(select g2 from m233), (select g3 from m233)], (select ta from m233),
    10000.00, 15, null, 'pending', 20000, null, null, 'G2 + G3 on one rent')
$$, 'an occupied two-unit tenancy is recorded without a lease');
reset role;

select is((select status::text from public.units where id = (select g2 from m233)), 'occupied', 'G2 shows occupied');
select is((select status::text from public.units where id = (select g3 from m233)), 'occupied', 'G3 shows occupied');
select is((select status::text from public.units where id = (select g1 from m233)), 'vacant', 'G1 untouched');
select is((select count(*) from public.unit_occupancies where tenant_id = (select ta from m233)), 1::bigint,
  'one occupancy (one rent) covers both units');
select is((select occupied_since from public.unit_occupancies where tenant_id = (select ta from m233)), null::date,
  'no commencement date is invented');
select is((select status::text from public.tenants where id = (select ta from m233)), 'active',
  'the tenant becomes a current (active) tenant');
select is((select count(*) from public.leases where org_id = (select org from m233)), 0::bigint, 'no lease is fabricated');
select is((select count(*) from public.rent_schedules where org_id = (select org from m233)), 0::bigint, 'no rent schedule is created');
select is((select count(*) from public.invoices where org_id = (select org from m233)), 0::bigint, 'no invoice is created');
select is((select count(*) from public.whatsapp_messages where org_id = (select org from m233)), 0::bigint, 'no message is queued');
select is((select count(*) from public.journal_entries where org_id = (select org from m233)), 0::bigint, 'nothing is posted to the ledger');
select is((select count(*) from public.audit_events where entity_type = 'unit_occupancies' and org_id = (select org from m233)), 1::bigint,
  'the occupancy is audited');

-- ---- conflicts and guards
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2330000-0000-0000-0000-000000000001';
select throws_ok($$ select public.record_unit_occupancy(array[(select g2 from m233)], (select tb from m233)) $$,
  '23505', null, 'a unit cannot be occupied twice');
select throws_ok($$ select public.record_unit_occupancy(array[(select g4 from m233), (select h1 from m233)], (select tb from m233)) $$,
  '22023', null, 'units of one occupancy must share a property');
select throws_ok($$ select public.update_unit_occupancy((select id from public.unit_occupancies where tenant_id = (select ta from m233)), '{"tenant_id": "x"}') $$,
  '22023', null, 'only whitelisted fields can be changed');
reset role;

-- ---- isolation: another organisation and a selected-access agent
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2330000-0000-0000-0000-000000000003';
select is((select count(*) from public.unit_occupancies), 0::bigint, 'another organisation sees no occupancies');
select throws_ok($$ select public.record_unit_occupancy(array[(select g4 from m233)], (select tb from m233)) $$,
  '42501', null, 'another organisation cannot record an occupancy here');
reset role;

set local role authenticated;
set local "request.jwt.claim.sub" = 'd2330000-0000-0000-0000-000000000002';
select is((select count(*) from public.unit_occupancies), 0::bigint, 'a selected agent sees no occupancy of a property outside their access');
select throws_ok($$ select public.record_unit_occupancy(array[(select h1 from m233)], (select tb from m233)) $$,
  '42501', null, 'read-only property access cannot record occupancy');
reset role;

-- ---- an activated lease supersedes the occupancy of that unit only
insert into public.leases (org_id, unit_id, start_date, rent_amount, deposit_amount, status, source)
select (select org from m233), (select g2 from m233), current_date, 20000, 0, 'active', 'manual';
select is((select released_at is not null from public.unit_occupancy_units where unit_id = (select g2 from m233)), true,
  'G2 is released from the occupancy when its lease activates');
select is((select status::text from public.unit_occupancies where tenant_id = (select ta from m233)), 'occupied',
  'the occupancy stays current for G3');
select is((select status::text from public.units where id = (select g2 from m233)), 'occupied', 'G2 stays occupied (lease)');

update public.leases set status = 'terminated' where unit_id = (select g2 from m233);
select is((select status::text from public.units where id = (select g2 from m233)), 'vacant',
  'G2 is vacant once its lease ends and no occupancy remains');

set local role authenticated;
set local "request.jwt.claim.sub" = 'd2330000-0000-0000-0000-000000000001';
select throws_ok($$ select public.archive_unit((select g3 from m233)) $$,
  'P0001', 'unit_has_current_occupancy: this unit cannot be archived while it is occupied -- end the occupancy first',
  'an occupied unit cannot be archived');
select lives_ok($$ select public.end_unit_occupancy((select id from public.unit_occupancies where tenant_id = (select ta from m233)), 'Moved out') $$,
  'the occupancy can be ended');
reset role;
select is((select status::text from public.units where id = (select g3 from m233)), 'vacant', 'G3 is vacant after the occupancy ends');
select isnt((select ended_at from public.unit_occupancies where tenant_id = (select ta from m233)), null, 'ended_at is recorded');

-- ---- a staged occupancy awaiting verification does not mark the unit occupied
insert into public.unit_occupancies (org_id, property_id, tenant_id, status, source, source_reference)
select (select org from m233), (select property_id from public.units where id = (select g5 from m233)), (select tb from m233),
       'pending_verification', 'rental_schedule_import', 'Schedule!R30';
insert into public.unit_occupancy_units (occupancy_id, unit_id, org_id, is_primary)
select id, (select g5 from m233), (select org from m233), true from public.unit_occupancies where tenant_id = (select tb from m233);
select is((select status::text from public.units where id = (select g5 from m233)), 'vacant',
  'an occupancy awaiting verification leaves the unit vacant');
select is((select status::text from public.tenants where id = (select tb from m233)), 'pending',
  'an unverified tenant is not made active');

set local role authenticated;
set local "request.jwt.claim.sub" = 'd2330000-0000-0000-0000-000000000001';
select public.confirm_unit_occupancy((select id from public.unit_occupancies where tenant_id = (select tb from m233)));
reset role;
select is((select status::text from public.units where id = (select g5 from m233)), 'occupied', 'confirming marks the unit occupied');

select * from finish();
rollback;
