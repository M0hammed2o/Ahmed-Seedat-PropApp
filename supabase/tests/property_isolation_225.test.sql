-- Migration 225: utility_responsibility_settings and property_expected_categories are property-scoped.
begin;
select plan(8);

insert into auth.users (id, email) values
  ('d2250000-0000-0000-0000-000000000001', 'p225-principal@test.propertyvault.example'),
  ('d2250000-0000-0000-0000-000000000002', 'p225-accountant-sel@test.propertyvault.example'),
  ('d2250000-0000-0000-0000-000000000003', 'p225-agent-sel@test.propertyvault.example');
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2250000-0000-0000-0000-000000000001';
select public.create_organization('P225 Org', 'agency');
reset role;
select public.activate_trial_after_payment(id) from public.organizations where legal_name = 'P225 Org';
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2250000-0000-0000-0000-000000000001';
select public.create_property((select id from public.organizations where legal_name = 'P225 Org'), 'P225 A', '1 St', 'Durban', 'ZA', 'house'::public.property_type);
select public.create_property((select id from public.organizations where legal_name = 'P225 Org'), 'P225 B', '2 St', 'Durban', 'ZA', 'house'::public.property_type);
reset role;
insert into public.organization_members (org_id, user_id, role, status, joined_at, property_access_mode)
select o.id, u.id::uuid, u.role::public.organization_member_role, 'active', now(), 'selected'
from public.organizations o,
     (values ('d2250000-0000-0000-0000-000000000002', 'accountant'), ('d2250000-0000-0000-0000-000000000003', 'agent')) as u(id, role)
where o.legal_name = 'P225 Org';
insert into public.property_access (property_id, user_id, property_role, granted_by)
select p.id, u.id::uuid, u.prole::public.property_role, 'd2250000-0000-0000-0000-000000000001'
from public.properties p,
     (values ('d2250000-0000-0000-0000-000000000002', 'accountant'), ('d2250000-0000-0000-0000-000000000003', 'property_manager')) as u(id, prole)
where p.nickname = 'P225 A'
on conflict (property_id, user_id) do nothing;

select set_config('t.org', (select id::text from public.organizations where legal_name = 'P225 Org'), true);
select set_config('t.a', (select id::text from public.properties where nickname = 'P225 A'), true);
select set_config('t.b', (select id::text from public.properties where nickname = 'P225 B'), true);
insert into public.utility_responsibility_settings (org_id, property_id, utility_type, responsibility_mode)
values (current_setting('t.org')::uuid, current_setting('t.a')::uuid, 'water', 'owner_paid'),
       (current_setting('t.org')::uuid, current_setting('t.b')::uuid, 'water', 'owner_paid');
insert into public.property_expected_categories (property_id, category_id)
select p.id, (select id from public.document_categories order by id limit 1) from public.properties p where p.nickname in ('P225 A', 'P225 B');

set local role authenticated;
set local "request.jwt.claim.sub" = 'd2250000-0000-0000-0000-000000000002';
select is((select count(*)::int from public.utility_responsibility_settings where org_id = current_setting('t.org')::uuid), 1,
  'a selected-property accountant reads utility settings for their property only (was every property)');
select is((select count(*)::int from public.utility_responsibility_settings where property_id = current_setting('t.b')::uuid), 0,
  'property B''s settings are invisible to them');
update public.utility_responsibility_settings set notes = 'x' where property_id = current_setting('t.b')::uuid;
reset role;
select is((select notes from public.utility_responsibility_settings where property_id = current_setting('t.b')::uuid), null,
  'and they cannot change property B''s settings');
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2250000-0000-0000-0000-000000000002';
select lives_ok($$ update public.utility_responsibility_settings set notes = 'ok' where property_id = current_setting('t.a')::uuid $$,
  'they can still change their own property''s settings');
set local "request.jwt.claim.sub" = 'd2250000-0000-0000-0000-000000000003';
select is((select count(*)::int from public.property_expected_categories e join public.properties p on p.id = e.property_id where p.org_id = current_setting('t.org')::uuid), 1,
  'a selected-property agent reads expected categories for their property only');
select throws_ok($$ insert into public.property_expected_categories (property_id, category_id)
  select current_setting('t.b')::uuid, id from public.document_categories order by id offset 1 limit 1 $$,
  '42501', null, 'and cannot add expected categories to another property');
set local "request.jwt.claim.sub" = 'd2250000-0000-0000-0000-000000000001';
select is((select count(*)::int from public.utility_responsibility_settings where org_id = current_setting('t.org')::uuid), 2,
  'the principal still sees every property');
reset role;
select is((select notes from public.utility_responsibility_settings where property_id = current_setting('t.a')::uuid), 'ok',
  'the permitted change was saved');

select * from finish();
rollback;
