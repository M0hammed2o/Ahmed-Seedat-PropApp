-- Migration 242: fourth-review follow-ups. Written to fail at head 241. Fictional data only.
begin;
select plan(5);

insert into auth.users (id, email) values
  ('d2420000-0000-0000-0000-000000000001', 'm242-p@test.propertyvault.example'),
  ('d2420000-0000-0000-0000-000000000006', 'm242-my@test.propertyvault.example');
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2420000-0000-0000-0000-000000000001';
select public.create_organization('M242 Group', 'owner_managed');
reset role;
select public.activate_trial_after_payment((select id from public.organizations where legal_name = 'M242 Group'));
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2420000-0000-0000-0000-000000000001';
select public.create_property((select id from public.organizations where legal_name = 'M242 Group'), 'M242 X', '1 Test St', 'Example Town', 'ZA', 'retail'::public.property_type);
select public.create_property((select id from public.organizations where legal_name = 'M242 Group'), 'M242 Y', '2 Test St', 'Example Town', 'ZA', 'retail'::public.property_type);
reset role;
insert into public.organization_members (org_id, user_id, role, status, joined_at, property_access_mode)
select id, 'd2420000-0000-0000-0000-000000000006', 'manager', 'active', now(), 'selected' from public.organizations where legal_name = 'M242 Group';
insert into public.property_access (property_id, user_id, property_role, granted_by)
select id, 'd2420000-0000-0000-0000-000000000006', 'property_manager', 'd2420000-0000-0000-0000-000000000001' from public.properties where nickname = 'M242 Y';
insert into public.units (property_id, org_id, unit_label, status)
select id, org_id, nickname || '-1', 'vacant' from public.properties where nickname in ('M242 X', 'M242 Y');
insert into public.tenants (org_id, full_name, email)
select id, 'Dana Gone', 'dana@example.invalid' from public.organizations where legal_name = 'M242 Group';

create temp table m242 as select
  (select id from public.organizations where legal_name = 'M242 Group') as org,
  (select id from public.properties where nickname = 'M242 Y') as py,
  (select id from public.units where unit_label = 'M242 X-1') as ux,
  (select id from public.units where unit_label = 'M242 Y-1') as uy,
  (select id from public.tenants where full_name = 'Dana Gone') as dana;
grant select on m242 to authenticated;

-- Dana had a verified occupancy at X that has ended.
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2420000-0000-0000-0000-000000000001';
select public.record_unit_occupancy(array[(select ux from m242)], (select dana from m242), 1000, 0);
select public.end_unit_occupancy((select id from public.unit_occupancies where tenant_id = (select dana from m242)), 'Moved out');
-- An import at Y names "Dana Gone".
select public.stage_rental_schedule_import((select org from m242), 'y.xlsx', repeat('c', 64), 'S', null, date '2026-10-01', 'test', '{}', '[]', $j$[
  {"source_row": 5, "source_key": "S!R5", "section_key": "S1", "property_label": "Y", "record_class": "tenant", "raw_name": "Dana Gone - Y7", "tenant_name": "Dana Gone", "unit_codes": ["Y7"], "amounts": {}}]$j$::jsonb);
select public.commit_rental_schedule_import((select id from public.rental_schedule_imports where file_sha256 = repeat('c', 64)),
  jsonb_build_object('sections', jsonb_build_array(jsonb_build_object('key', 'S1', 'action', 'link', 'property_id', (select py from m242)))));
reset role;
select is((select count(*) from public.tenants where full_name = 'Dana Gone' and org_id = (select org from m242)), 2::bigint,
  'F3 residual: a tenant whose only other link is an ended occupancy is not linked by an import elsewhere');
select ok((select outcome_note from public.rental_schedule_import_rows where source_key = 'S!R5'
           and import_id = (select id from public.rental_schedule_imports where file_sha256 = repeat('c', 64))) like '%Possible duplicate%',
  'F3 residual: and the new tenant is flagged as a possible duplicate');
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2420000-0000-0000-0000-000000000006';
select is((select count(*) from public.tenants where email = 'dana@example.invalid'), 0::bigint,
  'F3 residual: Y staff cannot read the X tenant');
select throws_ok($$ select public.caller_sees_every_tenant_link((select dana from m242)) $$,
  '42501', null, 'the tenant-link helper is not callable by clients');
reset role;

-- Month-end anchor: an agreement whose recurring rent starts on 31 December keeps month-end due dates.
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2420000-0000-0000-0000-000000000001';
select public.record_unit_occupancy(array[(select uy from m242)], (select id from public.tenants where full_name = 'Dana Gone' and id <> (select dana from m242)), 3000, 0);
select public.create_rental_agreement_from_occupancy(
  (select id from public.unit_occupancies where tenant_id <> (select dana from m242) and status = 'occupied' and org_id = (select org from m242)),
  date_trunc('month', current_date)::date);
select public.set_rental_agreement_rent_invoicing((select id from public.leases where unit_id = (select uy from m242) and status = 'active'),
  (date_trunc('month', current_date) + interval '1 month - 1 day')::date);
reset role;
select public.generate_rent_schedules_for_lease((select id from public.leases where unit_id = (select uy from m242) and status = 'active'),
  (date_trunc('month', current_date) + interval '5 months')::date);
select is((select array_agg(extract(day from (due_date + 1))::int order by due_date) from public.rent_schedules
           where lease_id = (select id from public.leases where unit_id = (select uy from m242) and status = 'active')),
          (select array_agg(1) from generate_series(1, (select count(*)::int from public.rent_schedules
             where lease_id = (select id from public.leases where unit_id = (select uy from m242) and status = 'active')))),
  'every due date of a month-end agreement is the last day of its month');

select * from finish();
rollback;
