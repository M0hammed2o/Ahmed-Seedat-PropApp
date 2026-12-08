-- Migration 235: a manager limited to selected properties cannot approve copilot actions that
-- touch other properties. Written first and run at head 234, where the two denial checks failed.
begin;
select plan(6);

insert into auth.users (id, email) values
  ('d2350000-0000-0000-0000-000000000001', 'm235-principal@test.propertyvault.example'),
  ('d2350000-0000-0000-0000-000000000002', 'm235-selected-manager@test.propertyvault.example');

set local role authenticated;
set local "request.jwt.claim.sub" = 'd2350000-0000-0000-0000-000000000001';
select public.create_organization('M235 Group', 'owner_managed');
reset role;
select public.activate_trial_after_payment((select id from public.organizations where legal_name = 'M235 Group'));
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2350000-0000-0000-0000-000000000001';
select public.create_property((select id from public.organizations where legal_name = 'M235 Group'),
  'M235 Own', '1 Test St', 'Example Town', 'ZA', 'house'::public.property_type);
select public.create_property((select id from public.organizations where legal_name = 'M235 Group'),
  'M235 Other', '2 Test St', 'Example Town', 'ZA', 'house'::public.property_type);
reset role;

insert into public.organization_members (org_id, user_id, role, status, joined_at, property_access_mode)
select id, 'd2350000-0000-0000-0000-000000000002', 'manager', 'active', now(), 'selected'
from public.organizations where legal_name = 'M235 Group';
insert into public.property_access (property_id, user_id, property_role, granted_by)
select id, 'd2350000-0000-0000-0000-000000000002', 'property_manager', 'd2350000-0000-0000-0000-000000000001'
from public.properties where nickname = 'M235 Own';

insert into public.units (property_id, org_id, unit_label, status)
select id, org_id, 'U1', 'vacant' from public.properties where nickname = 'M235 Other';
insert into public.leases (org_id, unit_id, start_date, rent_amount, deposit_amount, status, source)
select u.org_id, u.id, current_date - 40, 5000, 0, 'active', 'manual'
from public.units u join public.properties p on p.id = u.property_id where p.nickname = 'M235 Other';
insert into public.rent_schedules (org_id, lease_id, due_date, amount, status)
select l.org_id, l.id, current_date - 10, 5000, 'pending'
from public.leases l join public.units u on u.id = l.unit_id join public.properties p on p.id = u.property_id
where p.nickname = 'M235 Other';

insert into public.assistant_actions (org_id, source, kind, status, payload, idempotency_key) values
  ((select id from public.organizations where legal_name = 'M235 Group'), 'manager_copilot', 'send_overdue_reminders', 'proposed',
   jsonb_build_object('scheduleIds', (select jsonb_agg(rs.id) from public.rent_schedules rs join public.organizations o on o.id = rs.org_id where o.legal_name = 'M235 Group')),
   'm235-reminders-0001'),
  ((select id from public.organizations where legal_name = 'M235 Group'), 'manager_copilot', 'send_tenant_update', 'proposed',
   jsonb_build_object('propertyId', (select id from public.properties where nickname = 'M235 Other'), 'message', 'Water off Friday'),
   'm235-update-other-1'),
  ((select id from public.organizations where legal_name = 'M235 Group'), 'manager_copilot', 'send_tenant_update', 'proposed',
   jsonb_build_object('propertyId', (select id from public.properties where nickname = 'M235 Own'), 'message', 'Water off Friday'),
   'm235-update-own-01');

set local role authenticated;
set local "request.jwt.claim.sub" = 'd2350000-0000-0000-0000-000000000002';
select throws_ok($$ select public.assistant_action_decide((select id from public.assistant_actions where idempotency_key = 'm235-reminders-0001'), true) $$,
  'P0002', 'action_not_found', 'a selected-property manager cannot approve reminders for another property');
select throws_ok($$ select public.assistant_action_decide((select id from public.assistant_actions where idempotency_key = 'm235-update-other-1'), true) $$,
  'P0002', 'action_not_found', 'a selected-property manager cannot approve a broadcast to another property');
select is((public.assistant_action_decide((select id from public.assistant_actions where idempotency_key = 'm235-update-own-01'), true)).status,
  'approved', 'a selected-property manager can approve a broadcast to their own property');
reset role;

set local role authenticated;
set local "request.jwt.claim.sub" = 'd2350000-0000-0000-0000-000000000001';
select is((public.assistant_action_decide((select id from public.assistant_actions where idempotency_key = 'm235-reminders-0001'), true)).status,
  'approved', 'the principal (all properties) can approve the reminders');
select is((public.assistant_action_decide((select id from public.assistant_actions where idempotency_key = 'm235-update-other-1'), false)).status,
  'rejected', 'the principal can reject the other broadcast');
reset role;
select ok(not has_function_privilege('anon', 'public.assistant_action_decide(uuid, boolean)', 'execute'), 'anon cannot decide actions');

select * from finish();
rollback;
