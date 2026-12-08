-- Migration 240 (TD-104): audit history follows property access. Fictional data only.
-- Written to fail at head 239 (a selected-access member could read the audit history of leases,
-- units, tenants and invoices of properties they cannot open).
begin;
select plan(9);

insert into auth.users (id, email) values
  ('d2400000-0000-0000-0000-000000000001', 'm240-principal@test.propertyvault.example'),
  ('d2400000-0000-0000-0000-000000000002', 'm240-agent-y@test.propertyvault.example');
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2400000-0000-0000-0000-000000000001';
select public.create_organization('M240 Group', 'owner_managed');
reset role;
select public.activate_trial_after_payment((select id from public.organizations where legal_name = 'M240 Group'));
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2400000-0000-0000-0000-000000000001';
select public.create_property((select id from public.organizations where legal_name = 'M240 Group'), 'M240 X', '1 Test St', 'Example Town', 'ZA', 'retail'::public.property_type);
select public.create_property((select id from public.organizations where legal_name = 'M240 Group'), 'M240 Y', '2 Test St', 'Example Town', 'ZA', 'retail'::public.property_type);
reset role;
insert into public.organization_members (org_id, user_id, role, status, joined_at, property_access_mode)
select id, 'd2400000-0000-0000-0000-000000000002', 'agent', 'active', now(), 'selected' from public.organizations where legal_name = 'M240 Group';
insert into public.property_access (property_id, user_id, property_role, granted_by)
select id, 'd2400000-0000-0000-0000-000000000002', 'property_manager', 'd2400000-0000-0000-0000-000000000001' from public.properties where nickname = 'M240 Y';

-- Records at X and at Y, created as the principal so the audit triggers fire as in real use.
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2400000-0000-0000-0000-000000000001';
insert into public.units (property_id, org_id, unit_label, status)
select p.id, p.org_id, case p.nickname when 'M240 X' then 'X1' else 'Y1' end, 'vacant' from public.properties p where p.nickname in ('M240 X', 'M240 Y');
insert into public.tenants (org_id, full_name)
select id, v.n from public.organizations, (values ('M240 Tenant X'), ('M240 Tenant Y'), ('M240 Removed')) v(n) where legal_name = 'M240 Group';
insert into public.leases (org_id, unit_id, start_date, rent_amount, deposit_amount, status, source)
select u.org_id, u.id, current_date - 30, 7777, 0, 'draft', 'manual' from public.units u
where u.org_id = (select id from public.organizations where legal_name = 'M240 Group');
insert into public.lease_tenants (lease_id, tenant_id, is_primary)
select l.id, t.id, true from public.leases l join public.units u on u.id = l.unit_id
join public.tenants t on t.full_name = case u.unit_label when 'X1' then 'M240 Tenant X' else 'M240 Tenant Y' end
where l.org_id = (select id from public.organizations where legal_name = 'M240 Group');
delete from public.tenants where full_name = 'M240 Removed';
reset role;

create temp table m240 as select
  (select id from public.organizations where legal_name = 'M240 Group') as org,
  (select id from public.properties where nickname = 'M240 X') as px,
  (select id from public.properties where nickname = 'M240 Y') as py,
  (select id from public.units where unit_label = 'X1' and org_id = (select id from public.organizations where legal_name = 'M240 Group')) as ux,
  (select id from public.units where unit_label = 'Y1' and org_id = (select id from public.organizations where legal_name = 'M240 Group')) as uy,
  (select id from public.tenants where full_name = 'M240 Tenant X') as tx,
  (select id from public.tenants where full_name = 'M240 Tenant Y') as ty,
  (select l.id from public.leases l where l.unit_id = (select id from public.units where unit_label = 'X1' and org_id = (select id from public.organizations where legal_name = 'M240 Group'))) as lx,
  (select l.id from public.leases l where l.unit_id = (select id from public.units where unit_label = 'Y1' and org_id = (select id from public.organizations where legal_name = 'M240 Group'))) as ly;
grant select on m240 to authenticated;

-- Precondition: the history exists (as the table owner).
select ok((select count(*) from public.audit_events where org_id = (select org from m240) and entity_type in ('leases', 'units', 'tenants')) >= 6,
  'audit history was written for units, tenants and leases at both properties');

set local role authenticated;
set local "request.jwt.claim.sub" = 'd2400000-0000-0000-0000-000000000002';
select is((select count(*) from public.audit_events where entity_type = 'leases' and entity_id = (select lx from m240)), 0::bigint,
  'a member limited to Y cannot read the history of a lease at X');
select is((select count(*) from public.audit_events where entity_type = 'units' and entity_id = (select ux from m240)), 0::bigint,
  'nor of a unit at X');
select is((select count(*) from public.audit_events where entity_type = 'tenants' and entity_id = (select tx from m240)), 0::bigint,
  'nor of a tenant leased only at X');
select is((select count(*) from public.audit_events where entity_type = 'tenants' and action like '%delete%' and org_id = (select org from m240)), 0::bigint,
  'nor of a removed tenant');
select ok((select count(*) from public.audit_events where entity_type = 'leases' and entity_id = (select ly from m240)) >= 1,
  'but still reads the history of the lease at Y');
select ok((select count(*) from public.audit_events where entity_type = 'tenants' and entity_id = (select ty from m240)) >= 1,
  'and of the tenant at Y');
reset role;

set local role authenticated;
set local "request.jwt.claim.sub" = 'd2400000-0000-0000-0000-000000000001';
select ok((select count(*) from public.audit_events where entity_type = 'leases' and entity_id = (select lx from m240)) >= 1,
  'the principal reads the history of every property');
select ok((select count(*) from public.audit_events where entity_type = 'tenants' and action like '%delete%' and org_id = (select org from m240)) >= 1,
  'including removed tenants');
reset role;

select * from finish();
rollback;
