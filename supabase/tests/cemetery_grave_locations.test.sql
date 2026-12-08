-- Cemetery grave locations (migration 199): coordinates with source, radius check, import (all or nothing), audit,
-- roles and isolation.

begin;
select plan(12);

insert into auth.users (id, email) values
  ('a4000000-0000-0000-0000-000000000001', 'gps-a-manager@test.propertyvault.example'),
  ('a4000000-0000-0000-0000-000000000002', 'gps-a-accountant@test.propertyvault.example'),
  ('a4000000-0000-0000-0000-000000000003', 'gps-b-principal@test.propertyvault.example');
insert into public.organizations (id, legal_name, org_type, status, cemetery_enabled) values
  ('a4a40000-0000-0000-0000-00000000000a', 'GPS Test A', 'agency', 'active', true),
  ('a4a40000-0000-0000-0000-00000000000b', 'GPS Test B', 'agency', 'active', true);
insert into public.organization_members (org_id, user_id, role, status, joined_at) values
  ('a4a40000-0000-0000-0000-00000000000a', 'a4000000-0000-0000-0000-000000000001', 'manager', 'active', now()),
  ('a4a40000-0000-0000-0000-00000000000a', 'a4000000-0000-0000-0000-000000000002', 'accountant', 'active', now()),
  ('a4a40000-0000-0000-0000-00000000000b', 'a4000000-0000-0000-0000-000000000003', 'principal', 'active', now());
insert into public.cemeteries (id, org_id, name) values
  ('a4a41000-0000-0000-0000-000000000001', 'a4a40000-0000-0000-0000-00000000000a', 'Mapped Park');
insert into public.cemetery_sections (id, org_id, cemetery_id, code, name, sites_per_row) values
  ('a4a42000-0000-0000-0000-000000000001', 'a4a40000-0000-0000-0000-00000000000a', 'a4a41000-0000-0000-0000-000000000001', 'A', 'Section A', 5);
select public.cemetery_generate_sites('a4a42000-0000-0000-0000-000000000001', 3);

set local role authenticated;
set local "request.jwt.claim.role" = 'authenticated';
set local "request.jwt.claim.sub" = 'a4000000-0000-0000-0000-000000000001';

select lives_ok(
  $$select public.cemetery_set_map_settings('a4a41000-0000-0000-0000-000000000001', -28.160000, 30.230000, 500, -28.161000, 30.229000)$$,
  'a manager sets the cemetery centre, radius and entrance'
);
select lives_ok(
  $$select public.cemetery_set_site_location((select id from public.cemetery_sites where reference = 'A-001'), -28.160120, 30.230340, 'survey', 0.05)$$,
  'a surveyed coordinate is recorded'
);
select is(
  (select jsonb_build_array(latitude, longitude, gps_source, gps_recorded_by is not null) from public.cemetery_sites where reference = 'A-001'),
  '[-28.160120, 30.230340, "survey", true]'::jsonb, 'with its source and who recorded it'
);
select throws_ok(
  $$select public.cemetery_set_site_location((select id from public.cemetery_sites where reference = 'A-002'), 30.230340, -28.160120, 'phone')$$,
  '22023', null, 'swapped latitude and longitude (far outside the radius) are refused'
);
select throws_ok(
  $$select public.cemetery_set_site_location((select id from public.cemetery_sites where reference = 'A-003'), 1, null, 'survey')$$,
  '22023', null, 'latitude without longitude is refused'
);
select throws_ok(
  $$select public.cemetery_import_coordinates('a4a41000-0000-0000-0000-000000000001', 'drone',
      '[{"site_reference":"A-002","latitude":-28.16015,"longitude":30.23038},{"site_reference":"Z-999","latitude":-28.16,"longitude":30.23}]')$$,
  '22023', null, 'one unknown grave aborts the coordinate import'
);
select is((select latitude from public.cemetery_sites where reference = 'A-002'), null, 'nothing was written');
select is(
  public.cemetery_import_coordinates('a4a41000-0000-0000-0000-000000000001', 'drone',
      '[{"site_reference":"a-002","latitude":-28.16015,"longitude":30.23038,"accuracy_m":0.1},{"site_reference":"A-003","latitude":-28.16018,"longitude":30.23042}]'),
  2, 'a valid coordinate import updates every listed grave'
);
select ok(
  (select count(*) from public.audit_events where entity_type = 'cemetery_sites' and after ->> 'gps_source' = 'drone') >= 2,
  'coordinate changes are audited'
);

select throws_ok(
  $$update public.cemetery_sites set latitude = 51.5, longitude = -0.1, gps_recorded_by = 'a4000000-0000-0000-0000-000000000002' where reference = 'A-001'$$,
  '42501', null, 'coordinates cannot be changed by a direct update (radius check and recorder cannot be skipped)'
);
reset role;
set local role authenticated;
set local "request.jwt.claim.sub" = 'a4000000-0000-0000-0000-000000000002';
select throws_ok(
  $$select public.cemetery_set_site_location((select id from public.cemetery_sites where reference = 'A-003'), -28.16, 30.23, 'phone')$$,
  '42501', null, 'an accountant cannot change coordinates'
);
reset role;
set local role authenticated;
set local "request.jwt.claim.sub" = 'a4000000-0000-0000-0000-000000000003';
select throws_ok(
  $$select public.cemetery_import_coordinates('a4a41000-0000-0000-0000-000000000001', 'phone', '[{"site_reference":"A-001","latitude":-28.16,"longitude":30.23}]')$$,
  '42501', null, 'another organisation cannot change this cemetery''s coordinates'
);

reset role;
select * from finish();
rollback;
