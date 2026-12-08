-- Verified grave locations (migration 215): only survey coordinates verified by a signed-in manager can be published,
-- a coordinate change clears the verification, direct updates cannot bypass it, and the holder portal shows a location
-- only when the cemetery publishes locations AND the grave is verified. Fictional coordinates and people only.

begin;
select plan(20);

insert into auth.users (id, email) values
  ('a5000000-0000-0000-0000-000000000001', 'vloc-a-manager@test.propertyvault.example'),
  ('a5000000-0000-0000-0000-000000000002', 'vloc-a-accountant@test.propertyvault.example'),
  ('a5000000-0000-0000-0000-000000000003', 'vloc-b-principal@test.propertyvault.example');
insert into public.organizations (id, legal_name, org_type, status, cemetery_enabled) values
  ('a5a50000-0000-0000-0000-00000000000a', 'Verified Locations A', 'agency', 'active', true),
  ('a5a50000-0000-0000-0000-00000000000b', 'Verified Locations B', 'agency', 'active', true);
insert into public.organization_members (org_id, user_id, role, status, joined_at) values
  ('a5a50000-0000-0000-0000-00000000000a', 'a5000000-0000-0000-0000-000000000001', 'manager', 'active', now()),
  ('a5a50000-0000-0000-0000-00000000000a', 'a5000000-0000-0000-0000-000000000002', 'accountant', 'active', now()),
  ('a5a50000-0000-0000-0000-00000000000b', 'a5000000-0000-0000-0000-000000000003', 'principal', 'active', now());
insert into public.cemeteries (id, org_id, name) values
  ('a5a51000-0000-0000-0000-000000000001', 'a5a50000-0000-0000-0000-00000000000a', 'Fictional Survey Park');
insert into public.cemetery_sections (id, org_id, cemetery_id, code, name, sites_per_row) values
  ('a5a52000-0000-0000-0000-000000000001', 'a5a50000-0000-0000-0000-00000000000a', 'a5a51000-0000-0000-0000-000000000001', 'V', 'Section V', 5);
select public.cemetery_generate_sites('a5a52000-0000-0000-0000-000000000001', 3);
insert into public.cemetery_purchasers (id, org_id, full_name, phone_e164) values
  ('a5a53000-0000-0000-0000-000000000001', 'a5a50000-0000-0000-0000-00000000000a', 'Fictional Holder', '+27820005001');

create temp table t (k text primary key, v text);
grant all on t to authenticated, service_role, anon;

set local role authenticated;
set local "request.jwt.claim.role" = 'authenticated';
set local "request.jwt.claim.sub" = 'a5000000-0000-0000-0000-000000000001';
select public.cemetery_set_map_settings('a5a51000-0000-0000-0000-000000000001', -32.350000, 22.580000, 500, -32.351000, 22.579000);
select public.cemetery_set_site_location((select id from public.cemetery_sites where reference = 'V-001'), -32.350100, 22.580200, 'survey', 0.05);
select public.cemetery_set_site_location((select id from public.cemetery_sites where reference = 'V-002'), -32.350150, 22.580250, 'phone', 4);
select public.cemetery_record_sale((select id from public.cemetery_sites where reference = 'V-001'),
  'a5a53000-0000-0000-0000-000000000001', 10000, public.cemetery_today() - 5, 1000);

-- ============ bypasses ============
select throws_ok(
  $$update public.cemetery_sites set gps_verified_at = now(), gps_verified_by = 'a5000000-0000-0000-0000-000000000001' where reference = 'V-001'$$,
  '42501', null, 'a direct update cannot mark a grave location verified');
select throws_ok(
  $$update public.cemeteries set publish_verified_locations = true where id = 'a5a51000-0000-0000-0000-000000000001'$$,
  '42501', null, 'a direct update cannot switch on location publishing');
select throws_ok(
  $$insert into public.cemetery_sites (org_id, cemetery_id, section_id, site_number, reference, gps_verified_at)
    values ('a5a50000-0000-0000-0000-00000000000a', 'a5a51000-0000-0000-0000-000000000001', 'a5a52000-0000-0000-0000-000000000001', 99, 'V-099', now())$$,
  '42501', null, 'a new grave cannot be inserted as verified');

-- ============ verification rules ============
select throws_ok(
  $$select public.cemetery_verify_site_locations('a5a51000-0000-0000-0000-000000000001', array['V-001'], '  ')$$,
  '22023', null, 'verification needs a note');
select throws_ok(
  $$select public.cemetery_verify_site_locations('a5a51000-0000-0000-0000-000000000001', array['V-001', 'V-002'], 'Survey batch 1')$$,
  '22023', null, 'a phone coordinate cannot be verified, and one aborts the whole batch');
select is((select count(*)::integer from public.cemetery_sites where gps_verified_at is not null
            and cemetery_id = 'a5a51000-0000-0000-0000-000000000001'), 0, 'nothing was verified');
select throws_ok(
  $$select public.cemetery_verify_site_locations('a5a51000-0000-0000-0000-000000000001', array['V-003'], 'Survey batch 1')$$,
  '22023', null, 'a grave with no coordinates cannot be verified');
select throws_ok(
  $$select public.cemetery_verify_site_locations('a5a51000-0000-0000-0000-000000000001', array['V-001', 'Z-404'], 'Survey batch 1')$$,
  'P0002', null, 'an unknown grave aborts the batch');
select is(
  (public.cemetery_verify_site_locations('a5a51000-0000-0000-0000-000000000001', array['v-001'], 'Fictional survey batch 1') ->> 'verified')::integer,
  1, 'a manager verifies survey coordinates');
select is(
  (select jsonb_build_array(site_count, note, verified_by) from public.cemetery_location_verifications
    where cemetery_id = 'a5a51000-0000-0000-0000-000000000001'),
  '[1, "Fictional survey batch 1", "a5000000-0000-0000-0000-000000000001"]'::jsonb, 'and the batch is recorded with who verified it');
select throws_ok(
  $$delete from public.cemetery_location_verifications where cemetery_id = 'a5a51000-0000-0000-0000-000000000001'$$,
  null, null, 'verification records cannot be deleted');

-- ============ portal: published only when switched on and verified ============
select lives_ok($$select public.cemetery_save_public_settings('a5a50000-0000-0000-0000-00000000000a', jsonb_build_object(
    'enabled', true, 'published_cemetery_ids', jsonb_build_array('a5a51000-0000-0000-0000-000000000001'),
    'portal_enabled', true))$$, 'the portal is enabled');
insert into t select 'key', public_key from public.cemetery_public_settings where org_id = 'a5a50000-0000-0000-0000-00000000000a';
reset role;
set local role service_role;
set local "request.jwt.claim.role" = 'service_role';
set local "request.jwt.claim.sub" = '';
insert into t select 'start', public.cemetery_portal_start((select v from t where k = 'key'), '+27820005001', 'V-001', null)::text;
insert into t select 'sess', public.cemetery_portal_verify((select v from t where k = 'key'),
  (select (v::jsonb ->> 'challenge_id')::uuid from t where k = 'start'), (select v::jsonb -> 'delivery' ->> 'code' from t where k = 'start'))::text;
select is(
  public.cemetery_portal_overview((select v from t where k = 'key'), (select v::jsonb ->> 'token' from t where k = 'sess')) -> 'graves' -> 0 -> 'location',
  'null'::jsonb, 'a verified grave is not shown while the cemetery does not publish locations');
select throws_ok(
  $$select public.cemetery_set_location_publishing('a5a51000-0000-0000-0000-000000000001', true)$$,
  null, null, 'the service role cannot switch on location publishing');
select throws_ok(
  $$select public.cemetery_verify_site_locations('a5a51000-0000-0000-0000-000000000001', array['V-001'], 'x')$$,
  null, null, 'the service role cannot verify locations');
reset role;
set local role authenticated;
set local "request.jwt.claim.role" = 'authenticated';
set local "request.jwt.claim.sub" = 'a5000000-0000-0000-0000-000000000002';
select throws_ok(
  $$select public.cemetery_set_location_publishing('a5a51000-0000-0000-0000-000000000001', true)$$,
  '42501', null, 'an accountant cannot switch on location publishing');
set local "request.jwt.claim.sub" = 'a5000000-0000-0000-0000-000000000003';
select throws_ok(
  $$select public.cemetery_verify_site_locations('a5a51000-0000-0000-0000-000000000001', array['V-001'], 'x')$$,
  '42501', null, 'another organisation cannot verify these graves');
set local "request.jwt.claim.sub" = 'a5000000-0000-0000-0000-000000000001';
select public.cemetery_set_location_publishing('a5a51000-0000-0000-0000-000000000001', true);
reset role;
set local role service_role;
set local "request.jwt.claim.role" = 'service_role';
set local "request.jwt.claim.sub" = '';
select is(
  public.cemetery_portal_overview((select v from t where k = 'key'), (select v::jsonb ->> 'token' from t where k = 'sess')) -> 'graves' -> 0 -> 'location',
  '{"latitude": -32.350100, "longitude": 22.580200}'::jsonb, 'once published, the holder sees the verified location of their grave');

-- ============ a coordinate change clears the verification ============
reset role;
set local role authenticated;
set local "request.jwt.claim.role" = 'authenticated';
set local "request.jwt.claim.sub" = 'a5000000-0000-0000-0000-000000000001';
select public.cemetery_set_site_location((select id from public.cemetery_sites where reference = 'V-001'), -32.350110, 22.580210, 'survey', 0.05);
select is((select gps_verified_at from public.cemetery_sites where reference = 'V-001'
            and cemetery_id = 'a5a51000-0000-0000-0000-000000000001'), null, 'moving a verified coordinate clears its verification');
reset role;
set local role service_role;
set local "request.jwt.claim.role" = 'service_role';
set local "request.jwt.claim.sub" = '';
select is(
  public.cemetery_portal_overview((select v from t where k = 'key'), (select v::jsonb ->> 'token' from t where k = 'sess')) -> 'graves' -> 0 -> 'location',
  'null'::jsonb, 'and the portal stops showing it until it is verified again');

select * from finish();
rollback;
