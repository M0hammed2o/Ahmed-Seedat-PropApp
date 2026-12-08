-- Migration 236: findings of the independent adversarial review of 233-235.
-- Written to fail at head 235 on F1, F2, F3, F4 and the 235 follow-up.
begin;
select plan(14);

insert into auth.users (id, email) values
  ('d2360000-0000-0000-0000-000000000001', 'm236-principal@test.propertyvault.example'),
  ('d2360000-0000-0000-0000-000000000002', 'm236-agent-b@test.propertyvault.example');
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2360000-0000-0000-0000-000000000001';
select public.create_organization('M236 Group', 'owner_managed');
reset role;
select public.activate_trial_after_payment((select id from public.organizations where legal_name = 'M236 Group'));
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2360000-0000-0000-0000-000000000001';
select public.create_property((select id from public.organizations where legal_name = 'M236 Group'), 'M236 A', '1 Test St', 'Example Town', 'ZA', 'retail'::public.property_type);
select public.create_property((select id from public.organizations where legal_name = 'M236 Group'), 'M236 B', '2 Test St', 'Example Town', 'ZA', 'retail'::public.property_type);
insert into public.units (property_id, org_id, unit_label, status)
select id, org_id, 'A1', 'vacant' from public.properties where nickname = 'M236 A';
insert into public.units (property_id, org_id, unit_label, status)
select id, org_id, 'B1', 'vacant' from public.properties where nickname = 'M236 B';
insert into public.tenants (org_id, full_name)
select id, v.n from public.organizations, (values ('M236 Occupant A'), ('M236 Leased A')) v(n) where legal_name = 'M236 Group';
select public.record_unit_occupancy(array[(select id from public.units where unit_label = 'A1' and org_id = (select id from public.organizations where legal_name = 'M236 Group'))],
  (select id from public.tenants where full_name = 'M236 Occupant A'), 5000, 15, null, 'pending', 10000, 750, date '2026-10-31');
reset role;
-- A tenant leased only at property A.
insert into public.units (property_id, org_id, unit_label, status)
select id, org_id, 'A2', 'vacant' from public.properties where nickname = 'M236 A';
insert into public.leases (org_id, unit_id, start_date, rent_amount, deposit_amount, status, source)
select org_id, id, current_date - 10, 4000, 0, 'active', 'manual' from public.units where unit_label = 'A2' and org_id = (select id from public.organizations where legal_name = 'M236 Group');
insert into public.lease_tenants (lease_id, tenant_id, is_primary)
select l.id, t.id, true from public.leases l join public.units u on u.id = l.unit_id join public.tenants t on t.full_name = 'M236 Leased A'
where u.unit_label = 'A2' and l.org_id = (select id from public.organizations where legal_name = 'M236 Group');
-- Agent with operations access to property B only.
insert into public.organization_members (org_id, user_id, role, status, joined_at, property_access_mode)
select id, 'd2360000-0000-0000-0000-000000000002', 'agent', 'active', now(), 'selected' from public.organizations where legal_name = 'M236 Group';
insert into public.property_access (property_id, user_id, property_role, granted_by)
select id, 'd2360000-0000-0000-0000-000000000002', 'property_manager', 'd2360000-0000-0000-0000-000000000001' from public.properties where nickname = 'M236 B';

create temp table m236 as select
  (select id from public.tenants where full_name = 'M236 Leased A') as leased_a,
  (select id from public.units where unit_label = 'B1' and org_id = (select id from public.organizations where legal_name = 'M236 Group')) as b1;
grant select on m236 to authenticated;

-- ---- F3: an occupancy-only tenant is scoped to the occupancy's property
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2360000-0000-0000-0000-000000000002';
select is((select count(*) from public.tenants where full_name = 'M236 Occupant A'), 0::bigint,
  'F3: an agent for property B cannot see a tenant who occupies property A');
update public.tenants set phone = '+27000000000' where full_name = 'M236 Occupant A';
reset role;
select is((select phone from public.tenants where full_name = 'M236 Occupant A'), null::text,
  'F3: nor change that tenant');

-- ---- F4: a tenant the caller cannot see cannot be attached to an occupancy
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2360000-0000-0000-0000-000000000002';
select throws_ok($$ select public.record_unit_occupancy(array[(select b1 from m236)], (select leased_a from m236)) $$,
  'P0002', null, 'F4: a tenant leased only at property A cannot be placed in B by a B-only agent');
reset role;

-- ---- F2: audit rows for occupancies carry no amounts
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2360000-0000-0000-0000-000000000002';
select is((select count(*) from public.audit_events where entity_type = 'unit_occupancies'
           and (after ? 'agreed_rent' or after ? 'declared_balance' or after ? 'declared_deposit_held')), 0::bigint,
  'F2: no occupancy audit row exposes rent, balance or deposit');
reset role;
select ok((select after->'changed_fields' ? 'agreed_rent' from public.audit_events
           where entity_type = 'unit_occupancies' and action = 'unit_occupancies.insert'
             and org_id = (select id from public.organizations where legal_name = 'M236 Group') limit 1),
  'F2: the audit row still names the changed fields');

set local role authenticated;
set local "request.jwt.claim.sub" = 'd2360000-0000-0000-0000-000000000002';
select is((select count(*) from public.audit_events where entity_type = 'unit_occupancies'), 0::bigint,
  'F2: an agent without access to the property sees no occupancy audit rows at all');
reset role;

-- ---- F1: revert keeps imported units/tenants that something else now references
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2360000-0000-0000-0000-000000000001';
select public.stage_rental_schedule_import((select id from public.organizations where legal_name = 'M236 Group'),
  'r.xlsx', repeat('d', 64), 'Sched', null, date '2026-10-01', 'test', '{}', '[]', $j$[
   {"source_row": 5, "source_key": "Sched!R5", "section_key": "S1", "property_label": "M236 B", "record_class": "tenant", "raw_name": "Imported One - B7", "tenant_name": "Imported One", "unit_codes": ["B7"], "amounts": {"basicRent": {"displayed": "1000"}}},
   {"source_row": 6, "source_key": "Sched!R6", "section_key": "S1", "property_label": "M236 B", "record_class": "tenant", "raw_name": "Imported Two - B8", "tenant_name": "Imported Two", "unit_codes": ["B8"], "amounts": {"basicRent": {"displayed": "1000"}}}
  ]$j$::jsonb);
select public.commit_rental_schedule_import((select id from public.rental_schedule_imports where file_sha256 = repeat('d', 64)),
  jsonb_build_object('sections', jsonb_build_array(jsonb_build_object('key', 'S1', 'action', 'link', 'property_id', (select id from public.properties where nickname = 'M236 B')))));
reset role;
-- Records created after the import: an inspection on unit B7 and an invitation for "Imported One".
insert into public.inspections (org_id, property_id, unit_id, scheduled_at)
select org_id, property_id, id, now() + interval '3 days' from public.units where unit_label = 'B7' and org_id = (select id from public.organizations where legal_name = 'M236 Group');
insert into public.tenant_invitations (org_id, tenant_id, token_hash, delivery_channel, created_by_user_id)
select org_id, id, repeat('e', 64), 'manual', 'd2360000-0000-0000-0000-000000000001'
from public.tenants where full_name = 'Imported One';
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2360000-0000-0000-0000-000000000001';
select public.revert_rental_schedule_import((select id from public.rental_schedule_imports where file_sha256 = repeat('d', 64)));
reset role;
select is((select count(*) from public.inspections i join public.units u on u.id = i.unit_id where u.unit_label = 'B7'), 1::bigint,
  'F1: the inspection created after the import survives the revert');
select is((select count(*) from public.units where unit_label = 'B7' and org_id = (select id from public.organizations where legal_name = 'M236 Group')), 1::bigint,
  'F1: the referenced unit is kept');
select is((select count(*) from public.tenant_invitations ti join public.tenants t on t.id = ti.tenant_id where t.full_name = 'Imported One'), 1::bigint,
  'F1: the invitation survives and its tenant is kept');
select is((select count(*) from public.units where unit_label = 'B8' and org_id = (select id from public.organizations where legal_name = 'M236 Group')), 0::bigint,
  'F1: an unreferenced imported unit is still removed');
select is((select count(*) from public.tenants where full_name = 'Imported Two'), 0::bigint,
  'F1: an unreferenced imported tenant is still removed');

set local role authenticated;
set local "request.jwt.claim.sub" = 'd2360000-0000-0000-0000-000000000002';
select is((select count(*) from public.audit_events where entity_type = 'rental_schedule_imports'), 0::bigint,
  'F2: a member who may not import sees no import audit rows');
reset role;

-- ---- 235 follow-up: deleted schedules and malformed payloads do not strand an action
insert into public.assistant_actions (org_id, source, kind, status, payload, idempotency_key) values
  ((select id from public.organizations where legal_name = 'M236 Group'), 'manager_copilot', 'send_overdue_reminders', 'proposed',
   jsonb_build_object('scheduleIds', jsonb_build_array(gen_random_uuid())), 'm236-gone-000001'),
  ((select id from public.organizations where legal_name = 'M236 Group'), 'manager_copilot', 'send_overdue_reminders', 'proposed',
   jsonb_build_object('scheduleIds', 'not-an-array'), 'm236-malformed-01');
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2360000-0000-0000-0000-000000000001';
select is((public.assistant_action_decide((select id from public.assistant_actions where idempotency_key = 'm236-gone-000001'), false)).status,
  'rejected', 'an action whose schedules were deleted can still be decided');
select is((public.assistant_action_decide((select id from public.assistant_actions where idempotency_key = 'm236-malformed-01'), false)).status,
  'rejected', 'a malformed scheduleIds payload does not raise');
reset role;

select * from finish();
rollback;
