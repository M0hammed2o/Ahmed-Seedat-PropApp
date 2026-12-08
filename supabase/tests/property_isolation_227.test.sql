-- Migration 227: property-specific announcements and tenant invitations follow property access;
-- seat-count functions are not anon-executable.
begin;
select plan(12);

insert into auth.users (id, email) values
  ('d2270000-0000-0000-0000-000000000001', 'p227-principal@test.propertyvault.example'),
  ('d2270000-0000-0000-0000-000000000002', 'p227-agent-sel@test.propertyvault.example');
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2270000-0000-0000-0000-000000000001';
select public.create_organization('P227 Org', 'agency');
reset role;
select public.activate_trial_after_payment(id) from public.organizations where legal_name = 'P227 Org';
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2270000-0000-0000-0000-000000000001';
select public.create_property((select id from public.organizations where legal_name = 'P227 Org'), 'P227 A', '1 St', 'Durban', 'ZA', 'house'::public.property_type);
select public.create_property((select id from public.organizations where legal_name = 'P227 Org'), 'P227 B', '2 St', 'Durban', 'ZA', 'house'::public.property_type);
reset role;
insert into public.organization_members (org_id, user_id, role, status, joined_at, property_access_mode)
select o.id, 'd2270000-0000-0000-0000-000000000002', 'agent', 'active', now(), 'selected' from public.organizations o where o.legal_name = 'P227 Org';
insert into public.property_access (property_id, user_id, property_role, granted_by)
select p.id, 'd2270000-0000-0000-0000-000000000002', 'property_manager', 'd2270000-0000-0000-0000-000000000001'
from public.properties p where p.nickname = 'P227 A' on conflict (property_id, user_id) do nothing;

select set_config('t.org', (select id::text from public.organizations where legal_name = 'P227 Org'), true);
select set_config('t.a', (select id::text from public.properties where nickname = 'P227 A'), true);
select set_config('t.b', (select id::text from public.properties where nickname = 'P227 B'), true);
insert into public.units (property_id, org_id, unit_label, status)
select p.id, p.org_id, 'P227 U' || right(p.nickname, 1), 'occupied' from public.properties p where p.nickname in ('P227 A', 'P227 B');
insert into public.tenants (org_id, full_name, status) values
  (current_setting('t.org')::uuid, 'P227 Tenant A', 'active'),
  (current_setting('t.org')::uuid, 'P227 Tenant B', 'active'),
  (current_setting('t.org')::uuid, 'P227 Tenant New', 'active');
insert into public.leases (org_id, unit_id, start_date, rent_amount, deposit_amount, status, source)
select u.org_id, u.id, current_date - 30, 5000, 0, 'active', 'manual' from public.units u where u.unit_label in ('P227 UA', 'P227 UB');
insert into public.lease_tenants (lease_id, tenant_id, is_primary)
select l.id, t.id, true from public.leases l join public.units u on u.id = l.unit_id
  join public.tenants t on t.full_name = 'P227 Tenant ' || right(u.unit_label, 1) and t.org_id = l.org_id
where u.unit_label in ('P227 UA', 'P227 UB');
insert into public.tenant_invitations (org_id, tenant_id, token_hash, delivery_channel, expires_at, created_by_user_id)
select t.org_id, t.id, md5(t.full_name), 'email', now() + interval '7 days', 'd2270000-0000-0000-0000-000000000001'
from public.tenants t where t.full_name like 'P227 Tenant %';
select set_config('t.tb', (select id::text from public.tenants where full_name = 'P227 Tenant B' and org_id = current_setting('t.org')::uuid), true);
insert into public.announcements (org_id, property_id, title, body) values
  (current_setting('t.org')::uuid, current_setting('t.a')::uuid, 'Water off at A', 'Friday 9-12'),
  (current_setting('t.org')::uuid, current_setting('t.b')::uuid, 'Water off at B', 'Friday 9-12'),
  (current_setting('t.org')::uuid, null, 'Office closed', 'Public holiday');

set local role authenticated;
set local "request.jwt.claim.sub" = 'd2270000-0000-0000-0000-000000000002';
select is((select count(*)::int from public.announcements where org_id = current_setting('t.org')::uuid), 2,
  'a selected-property agent sees property A''s notice and the org-wide one, not property B''s (was all 3)');
select throws_ok($$ insert into public.announcements (org_id, property_id, title, body)
  values (current_setting('t.org')::uuid, current_setting('t.b')::uuid, 'x', 'y') $$, '42501', null,
  'and cannot post a notice for property B');
select lives_ok($$ insert into public.announcements (org_id, property_id, title, body)
  values (current_setting('t.org')::uuid, current_setting('t.a')::uuid, 'Gate repair', 'Monday') $$,
  'but can post one for property A');
select is((select count(*)::int from public.tenant_invitations where org_id = current_setting('t.org')::uuid), 2,
  'they see invitations for property A''s tenant and the not-yet-leased tenant only (was all 3)');
select ok(not exists (select 1 from public.tenant_invitations where tenant_id = current_setting('t.tb')::uuid),
  'property B''s tenant invitation (destination hint, expiry) is hidden');
select throws_ok($$ insert into public.tenant_invitations (org_id, tenant_id, token_hash, delivery_channel, expires_at, created_by_user_id)
  values (current_setting('t.org')::uuid, current_setting('t.tb')::uuid, md5('again'), 'email', now() + interval '1 day', 'd2270000-0000-0000-0000-000000000002') $$,
  null, null, 'and cannot invite property B''s tenant (refused -- the org-match trigger already blocked this before 227)');
-- Before 227 the org-match trigger (running as the agent, unable to see tenant B) already refused this
-- with an error; after 227 the row is simply invisible. Either way nothing may change.
do $$ begin
  update public.tenant_invitations set revoked_at = now() where tenant_id = current_setting('t.tb')::uuid;
exception when others then null;
end $$;
set local "request.jwt.claim.sub" = 'd2270000-0000-0000-0000-000000000001';
select is((select count(*)::int from public.announcements where org_id = current_setting('t.org')::uuid), 4, 'the principal sees every notice');
select is((select revoked_at from public.tenant_invitations where tenant_id = current_setting('t.tb')::uuid), null,
  'the agent''s attempt to revoke property B''s invitation changed nothing');
select is((select count(*)::int from public.tenant_invitations where tenant_id = current_setting('t.tb')::uuid), 1, 'and no invitation was added for property B''s tenant');
select is((select count(*)::int from public.tenant_invitations where org_id = current_setting('t.org')::uuid), 3,
  'and every invitation');
reset role;
select ok(not has_function_privilege('anon', 'public.available_staff_seats(uuid)', 'execute'), 'anon cannot query staff seat counts');
select ok(not has_function_privilege('anon', 'public.available_owner_slots(uuid)', 'execute'), 'anon cannot query owner slot counts');

select * from finish();
rollback;
