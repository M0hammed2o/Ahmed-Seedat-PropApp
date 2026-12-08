-- Migration 234: commit conflicts. A schedule row whose unit is already occupied by ANOTHER tenant,
-- or governed by an active lease, is reported as a conflict and changes nothing.
begin;
select plan(7);

insert into auth.users (id, email) values
  ('d2340001-0000-0000-0000-000000000001', 'm234c-principal@test.propertyvault.example');
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2340001-0000-0000-0000-000000000001';
select public.create_organization('M234C Group', 'owner_managed');
reset role;
select public.activate_trial_after_payment((select id from public.organizations where legal_name = 'M234C Group'));
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2340001-0000-0000-0000-000000000001';
select public.create_property((select id from public.organizations where legal_name = 'M234C Group'),
  'M234C Centre', '1 Test St', 'Example Town', 'ZA', 'retail'::public.property_type);
insert into public.units (property_id, org_id, unit_label, status)
select id, org_id, v.l, 'vacant' from public.properties, (values ('A2'), ('A9')) v(l) where nickname = 'M234C Centre';
insert into public.tenants (org_id, full_name)
select id, 'Other Tenant' from public.organizations where legal_name = 'M234C Group';
select public.record_unit_occupancy(array[(select id from public.units where unit_label = 'A2' and org_id = (select id from public.organizations where legal_name = 'M234C Group'))],
  (select id from public.tenants where full_name = 'Other Tenant'), 7000);
reset role;
insert into public.leases (org_id, unit_id, start_date, rent_amount, deposit_amount, status, source)
select org_id, id, current_date - 30, 9000, 0, 'active', 'manual' from public.units
where unit_label = 'A9' and org_id = (select id from public.organizations where legal_name = 'M234C Group');

set local role authenticated;
set local "request.jwt.claim.sub" = 'd2340001-0000-0000-0000-000000000001';
select public.stage_rental_schedule_import((select id from public.organizations where legal_name = 'M234C Group'),
  'c.xlsx', repeat('c', 64), 'Sched', null, date '2026-10-01', 'test', '{}', '[]', $j$[
   {"source_row": 5, "source_key": "Sched!R5", "section_key": "S1", "property_label": "M234C Centre", "record_class": "tenant", "raw_name": "Schedule Tenant - A2", "tenant_name": "Schedule Tenant", "unit_codes": ["A2"], "amounts": {"basicRent": {"displayed": "5000"}}},
   {"source_row": 6, "source_key": "Sched!R6", "section_key": "S1", "property_label": "M234C Centre", "record_class": "tenant", "raw_name": "Leased Co - A9", "tenant_name": "Leased Co", "unit_codes": ["A9"], "amounts": {"basicRent": {"displayed": "9000"}}}
  ]$j$::jsonb);
select is((public.commit_rental_schedule_import(
  (select id from public.rental_schedule_imports where file_sha256 = repeat('c', 64)),
  jsonb_build_object('sections', jsonb_build_array(jsonb_build_object('key', 'S1', 'action', 'link',
    'property_id', (select id from public.properties where nickname = 'M234C Centre'))))))->>'rows_conflict',
  '2', 'both rows are conflicts');
reset role;

select is((select outcome_note from public.rental_schedule_import_rows where source_key = 'Sched!R5'),
  'Unit already occupied by another tenant; not changed', 'occupied-by-another conflict explained');
select is((select outcome_note from public.rental_schedule_import_rows where source_key = 'Sched!R6'),
  'Unit already has an active lease; not changed', 'active-lease conflict explained');
select is((select count(*) from public.unit_occupancies o join public.organizations g on g.id = o.org_id where g.legal_name = 'M234C Group'),
  1::bigint, 'no occupancy created');
select is((select t.full_name from public.unit_occupancies o join public.tenants t on t.id = o.tenant_id
           join public.organizations g on g.id = o.org_id where g.legal_name = 'M234C Group'),
  'Other Tenant', 'the existing occupant is unchanged');
select is((select count(*) from public.leases l join public.organizations g on g.id = l.org_id
           where g.legal_name = 'M234C Group' and l.status = 'active'), 1::bigint, 'the lease is untouched');

select is((select count(*) from public.tenants t join public.organizations g on g.id = t.org_id where g.legal_name = 'M234C Group'),
  1::bigint, 'a conflicting row creates no tenant');

select * from finish();
rollback;
