-- Migration 218: DATA-01 (rent marked overdue by date) and co-owner access revocation.
-- Written before the fix and run against head 217 first: the overdue and revocation checks failed there.
begin;
select plan(19);

insert into auth.users (id, email) values
  ('d2180000-0000-0000-0000-000000000001', 'm218-principal@test.propertyvault.example'),
  ('d2180000-0000-0000-0000-000000000002', 'm218-coowner@test.propertyvault.example'),
  ('d2180000-0000-0000-0000-000000000003', 'm218-second-owner@test.propertyvault.example');

set local role authenticated;
set local "request.jwt.claim.sub" = 'd2180000-0000-0000-0000-000000000001';
select isnt((select public.create_organization('M218 Test Org', 'agency')), null, 'org created');
reset role;
select public.activate_trial_after_payment((select id from public.organizations where legal_name = 'M218 Test Org'));
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2180000-0000-0000-0000-000000000001';

select public.create_property(
  (select id from public.organizations where legal_name = 'M218 Test Org'),
  'M218 Property', '1 Test Street', 'Durban', 'ZA', 'house'::public.property_type
);

-- ==== DATA-01 ====
insert into public.units (property_id, org_id, unit_label, status)
select p.id, p.org_id, 'M218 Unit', 'vacant' from public.properties p where p.nickname = 'M218 Property';

insert into public.tenants (org_id, full_name, status)
select id, 'M218 Tenant', 'active' from public.organizations where legal_name = 'M218 Test Org';

insert into public.leases (org_id, unit_id, start_date, rent_amount, deposit_amount, status, source)
select o.id, u.id, current_date - 60, 7000, 0, 'active', 'manual'
from public.organizations o join public.units u on u.org_id = o.id and u.unit_label = 'M218 Unit'
where o.legal_name = 'M218 Test Org';

insert into public.lease_tenants (lease_id, tenant_id, is_primary)
select l.id, t.id, true
from public.leases l
join public.organizations o on o.id = l.org_id and o.legal_name = 'M218 Test Org'
join public.tenants t on t.org_id = o.id and t.full_name = 'M218 Tenant';

reset role; -- fixture: since 241 rent schedules are written only by the database, not the table API
insert into public.rent_schedules (org_id, lease_id, due_date, amount, status)
select o.id, l.id, d, 7000, 'pending'
from public.leases l
join public.organizations o on o.id = l.org_id and o.legal_name = 'M218 Test Org',
     (values (current_date - 10), (current_date + 5)) as v(d);
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2180000-0000-0000-0000-000000000001';

select public.invoice_rent_schedule(rs.id)
from public.rent_schedules rs join public.organizations o on o.id = rs.org_id
where o.legal_name = 'M218 Test Org';

reset role;

select is(
  (select count(*) from public.rent_schedules rs join public.organizations o on o.id = rs.org_id
     where o.legal_name = 'M218 Test Org' and rs.status = 'invoiced'),
  2::bigint,
  'both schedules start invoiced (nothing marks the past-due one overdue on its own)'
);

select ok(not has_function_privilege('anon', 'public.mark_overdue_rent_schedules()', 'execute'),
  'anon cannot execute mark_overdue_rent_schedules');
select ok(not has_function_privilege('authenticated', 'public.mark_overdue_rent_schedules()', 'execute'),
  'authenticated cannot execute mark_overdue_rent_schedules');
select ok(has_function_privilege('service_role', 'public.mark_overdue_rent_schedules()', 'execute'),
  'service_role can execute mark_overdue_rent_schedules');

select cmp_ok(public.mark_overdue_rent_schedules(), '>=', 1, 'mark_overdue_rent_schedules reports at least one schedule');

select is(
  (select rs.status from public.rent_schedules rs join public.organizations o on o.id = rs.org_id
     where o.legal_name = 'M218 Test Org' and rs.due_date = current_date - 10),
  'overdue'::public.rent_schedule_status,
  'the unpaid schedule 10 days past due is now overdue'
);

select is(
  (select rs.status from public.rent_schedules rs join public.organizations o on o.id = rs.org_id
     where o.legal_name = 'M218 Test Org' and rs.due_date = current_date + 5),
  'invoiced'::public.rent_schedule_status,
  'the schedule due in 5 days is untouched'
);

select ok(
  exists (
    select 1 from public.rent_schedules_overdue_unreminded() r
    join public.rent_schedules rs on rs.id = r.id
    join public.organizations o on o.id = rs.org_id
    where o.legal_name = 'M218 Test Org'
  ),
  'the overdue reminder sweep now finds it'
);

select is(public.mark_overdue_rent_schedules() >= 0, true, 'running it again is harmless');

select is(
  (select count(*) from public.rent_schedules rs join public.organizations o on o.id = rs.org_id
     where o.legal_name = 'M218 Test Org' and rs.status = 'overdue'),
  1::bigint,
  'still exactly one overdue schedule after a second run'
);

-- ==== Co-owner revocation ====
insert into public.owners (org_id, user_id, name)
select id, 'd2180000-0000-0000-0000-000000000002', 'M218 Co-owner' from public.organizations where legal_name = 'M218 Test Org';
insert into public.owners (org_id, user_id, name)
select id, 'd2180000-0000-0000-0000-000000000003', 'M218 Second Owner' from public.organizations where legal_name = 'M218 Test Org';

set local role authenticated;
set local "request.jwt.claim.sub" = 'd2180000-0000-0000-0000-000000000001';
insert into public.property_owners (property_id, owner_id, ownership_pct)
select p.id, ow.id, 50
from public.properties p, public.owners ow
where p.nickname = 'M218 Property' and ow.name in ('M218 Co-owner', 'M218 Second Owner');

set local "request.jwt.claim.sub" = 'd2180000-0000-0000-0000-000000000002';
select is((select count(*) from public.properties where nickname = 'M218 Property'), 1::bigint,
  'the co-owner can see the property while they hold a share');

-- The removal the properties/[id]/owners/[ownerId] DELETE route performs, as the agent.
set local "request.jwt.claim.sub" = 'd2180000-0000-0000-0000-000000000001';
delete from public.property_owners po
using public.owners ow, public.properties p
where po.owner_id = ow.id and po.property_id = p.id and ow.name = 'M218 Co-owner' and p.nickname = 'M218 Property';

set local "request.jwt.claim.sub" = 'd2180000-0000-0000-0000-000000000002';
select is((select count(*) from public.properties where nickname = 'M218 Property'), 0::bigint,
  'after removal the former co-owner can no longer see the property');
select is((select count(*) from public.units where unit_label = 'M218 Unit'), 0::bigint,
  'nor its units');
select is((select count(*) from public.leases l join public.units u on u.id = l.unit_id where u.unit_label = 'M218 Unit'), 0::bigint,
  'nor its leases');

set local "request.jwt.claim.sub" = 'd2180000-0000-0000-0000-000000000003';
select is((select count(*) from public.properties where nickname = 'M218 Property'), 1::bigint,
  'the remaining co-owner keeps access');

reset role;
select ok(
  exists (select 1 from public.audit_events where action = 'property_access.owner_revoked'
          and before ->> 'userId' = 'd2180000-0000-0000-0000-000000000002'),
  'the revocation is written to audit_events'
);

-- Unlinking the remaining owner's login removes their access too.
update public.owners set user_id = null where name = 'M218 Second Owner';
select is(
  (select count(*) from public.property_access where user_id = 'd2180000-0000-0000-0000-000000000003'),
  0::bigint,
  'unlinking an owner login removes its owner grants'
);

-- Staff grants are never touched by the owner revocation.
select ok(
  exists (select 1 from public.property_access pa join public.properties p on p.id = pa.property_id
          where p.nickname = 'M218 Property' and pa.user_id = 'd2180000-0000-0000-0000-000000000001'
            and pa.property_role <> 'owner'),
  'the principal''s staff grant on the property is intact'
);

select * from finish();
rollback;
