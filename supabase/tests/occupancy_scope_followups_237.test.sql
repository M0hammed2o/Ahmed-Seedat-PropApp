-- Migration 237: second-review follow-ups. Written to fail at head 236 on N1, N2, N3, N4 and N6.
begin;
select plan(13);

insert into auth.users (id, email) values
  ('d2370000-0000-0000-0000-000000000001', 'm237-principal@test.propertyvault.example'),
  ('d2370000-0000-0000-0000-000000000002', 'm237-agent-y@test.propertyvault.example'),
  ('d2370000-0000-0000-0000-000000000003', 'm237-manager-y@test.propertyvault.example');
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2370000-0000-0000-0000-000000000001';
select public.create_organization('M237 Group', 'owner_managed');
reset role;
select public.activate_trial_after_payment((select id from public.organizations where legal_name = 'M237 Group'));
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2370000-0000-0000-0000-000000000001';
select public.create_property((select id from public.organizations where legal_name = 'M237 Group'), 'M237 X', '1 Test St', 'Example Town', 'ZA', 'retail'::public.property_type);
select public.create_property((select id from public.organizations where legal_name = 'M237 Group'), 'M237 Y', '2 Test St', 'Example Town', 'ZA', 'retail'::public.property_type);
reset role;
insert into public.units (property_id, org_id, unit_label, status)
select id, org_id, 'X1', 'vacant' from public.properties where nickname = 'M237 X';
insert into public.tenants (org_id, full_name)
select id, 'Shared Name Tenant' from public.organizations where legal_name = 'M237 Group';
insert into public.leases (org_id, unit_id, start_date, rent_amount, deposit_amount, status, source)
select org_id, id, current_date - 40, 4000, 0, 'active', 'manual' from public.units where unit_label = 'X1' and org_id = (select id from public.organizations where legal_name = 'M237 Group');
insert into public.lease_tenants (lease_id, tenant_id, is_primary)
select l.id, t.id, true from public.leases l join public.tenants t on t.full_name = 'Shared Name Tenant' and t.org_id = l.org_id
where l.org_id = (select id from public.organizations where legal_name = 'M237 Group');
insert into public.rent_schedules (org_id, lease_id, due_date, amount, status)
select org_id, id, current_date - 5, 4000, 'pending' from public.leases where org_id = (select id from public.organizations where legal_name = 'M237 Group');
insert into public.organization_members (org_id, user_id, role, status, joined_at, property_access_mode)
select o.id, v.u::uuid, v.r::public.organization_member_role, 'active', now(), 'selected'
from public.organizations o, (values ('d2370000-0000-0000-0000-000000000002', 'agent'), ('d2370000-0000-0000-0000-000000000003', 'manager')) v(u, r)
where o.legal_name = 'M237 Group';
insert into public.property_access (property_id, user_id, property_role, granted_by)
select p.id, v.u::uuid, 'property_manager', 'd2370000-0000-0000-0000-000000000001'
from public.properties p, (values ('d2370000-0000-0000-0000-000000000002'), ('d2370000-0000-0000-0000-000000000003')) v(u)
where p.nickname = 'M237 Y';

create temp table m237 as select
  (select id from public.tenants where full_name = 'Shared Name Tenant') as shared,
  (select upper(rs.id::text) from public.rent_schedules rs join public.organizations o on o.id = rs.org_id where o.legal_name = 'M237 Group') as sched_upper;
grant select on m237 to authenticated;

-- Import at Y: one row name-matches the tenant leased at X; one row is a new tenant.
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2370000-0000-0000-0000-000000000001';
select public.stage_rental_schedule_import((select id from public.organizations where legal_name = 'M237 Group'),
  'one.xlsx', repeat('1', 64), 'Sched', null, date '2026-10-01', 'test', '{}', '[]', $j$[
   {"source_row": 5, "source_key": "Sched!R5", "section_key": "S1", "property_label": "M237 Y", "record_class": "tenant", "raw_name": "Shared Name Tenant - Y1", "tenant_name": "Shared Name Tenant", "unit_codes": ["Y1"], "amounts": {}},
   {"source_row": 6, "source_key": "Sched!R6", "section_key": "S1", "property_label": "M237 Y", "record_class": "tenant", "raw_name": "Fresh Tenant - Y9", "tenant_name": "Fresh Tenant", "unit_codes": ["Y9"], "amounts": {}}
  ]$j$::jsonb);
select public.commit_rental_schedule_import((select id from public.rental_schedule_imports where file_sha256 = repeat('1', 64)),
  jsonb_build_object('sections', jsonb_build_array(jsonb_build_object('key', 'S1', 'action', 'link', 'property_id', (select id from public.properties where nickname = 'M237 Y')))));
reset role;

-- ---- N1 (updated for 241, review F3): a same-name tenant leased at X is never linked by an import
-- at Y any more -- the 237 version let the match exist and only hid it, but a pending match still
-- let Y staff edit and confirm (and so take over) X's tenant. The import now creates a separate
-- tenant at Y and flags it as a possible duplicate.
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2370000-0000-0000-0000-000000000002';
select is((select count(*) from public.tenants where id = (select shared from m237)), 0::bigint,
  'N1: a tenant leased at X stays invisible to Y staff after a same-name import at Y');
select is((select count(*) from public.unit_occupancies o where o.tenant_id = (select shared from m237)), 0::bigint,
  'N1: the import gave the X tenant no occupancy at Y');
select is((select count(*) from public.tenants where full_name = 'Fresh Tenant'), 1::bigint,
  'N1: a tenant created by the import is visible to staff of its property');
reset role;
select is((select count(*) from public.tenants where full_name = 'Shared Name Tenant'
           and org_id = (select id from public.organizations where legal_name = 'M237 Group')), 2::bigint,
  'N1: a separate tenant was created for the Y row');
select ok((select outcome_note from public.rental_schedule_import_rows where source_key = 'Sched!R5'
           and import_id = (select id from public.rental_schedule_imports where file_sha256 = repeat('1', 64))) like '%Possible duplicate%',
  'N1: and the row is flagged as a possible duplicate for review');

-- ---- N3 / N6
select is((select property_id from public.audit_events
           where entity_type = 'unit_occupancies' and action = 'unit_occupancies.insert'
             and (after->>'tenant_id')::uuid = (select id from public.tenants where full_name = 'Fresh Tenant') limit 1),
  (select id from public.properties where nickname = 'M237 Y'), 'N3: occupancy audit rows carry the property');
select ok(not exists (select 1 from public.audit_events where entity_type = 'unit_occupancies'
                      and org_id = (select id from public.organizations where legal_name = 'M237 Group') and after ? 'source_reference'),
  'N6: occupancy audit rows carry no source reference');

-- ---- N2
insert into public.assistant_actions (org_id, source, kind, status, payload, idempotency_key) values
  ((select id from public.organizations where legal_name = 'M237 Group'), 'manager_copilot', 'send_overdue_reminders', 'proposed',
   jsonb_build_object('scheduleIds', jsonb_build_array((select sched_upper from m237))), 'm237-upper-0001'),
  ((select id from public.organizations where legal_name = 'M237 Group'), 'manager_copilot', 'send_overdue_reminders', 'proposed',
   jsonb_build_object('scheduleIds', '[1]'::jsonb), 'm237-junk-00001');
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2370000-0000-0000-0000-000000000003';
select throws_ok($$ select public.assistant_action_decide((select id from public.assistant_actions where idempotency_key = 'm237-upper-0001'), true) $$,
  'P0002', 'action_not_found', 'N2: an upper-case id of a live X schedule is still out of scope for a Y manager');
reset role;
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2370000-0000-0000-0000-000000000001';
select is((public.assistant_action_decide((select id from public.assistant_actions where idempotency_key = 'm237-upper-0001'), true)).status,
  'approved', 'N2: the principal can approve it');
select throws_ok($$ select public.assistant_action_decide((select id from public.assistant_actions where idempotency_key = 'm237-junk-00001'), true) $$,
  'P0002', 'action_not_found', 'N2: an unparseable id fails closed for approval');
select is((public.assistant_action_decide((select id from public.assistant_actions where idempotency_key = 'm237-junk-00001'), false)).status,
  'rejected', 'N2: but an all-properties user can still reject it');
reset role;

-- ---- N4: a second import of an edited copy points at the units/tenants of the first
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2370000-0000-0000-0000-000000000001';
select public.stage_rental_schedule_import((select id from public.organizations where legal_name = 'M237 Group'),
  'two.xlsx', repeat('2', 64), 'Sched', null, date '2026-10-01', 'test', '{}', '[]', $j$[
   {"source_row": 6, "source_key": "Sched!R6", "section_key": "S1", "property_label": "M237 Y", "record_class": "tenant", "raw_name": "Fresh Tenant - Y9", "tenant_name": "Fresh Tenant", "unit_codes": ["Y9"], "amounts": {}}
  ]$j$::jsonb);
select public.commit_rental_schedule_import((select id from public.rental_schedule_imports where file_sha256 = repeat('2', 64)),
  jsonb_build_object('sections', jsonb_build_array(jsonb_build_object('key', 'S1', 'action', 'link', 'property_id', (select id from public.properties where nickname = 'M237 Y')))));
select public.revert_rental_schedule_import((select id from public.rental_schedule_imports where file_sha256 = repeat('1', 64)));
reset role;
select is((select count(*) from public.units where unit_label = 'Y9' and org_id = (select id from public.organizations where legal_name = 'M237 Group')), 1::bigint,
  'N4: a unit the other import still points at is kept');
select is((select count(*) from public.tenants where full_name = 'Fresh Tenant'), 1::bigint,
  'N4: a tenant the other import still points at is kept');

select * from finish();
rollback;
