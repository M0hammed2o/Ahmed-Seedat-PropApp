-- Migration 243: switching recurring rent off and back on within one month never charges that month
-- twice (fifth review). Written to fail at head 242. Fictional data only.
begin;
select plan(3);

insert into auth.users (id, email) values ('d2430000-0000-0000-0000-000000000001', 'm243-p@test.propertyvault.example');
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2430000-0000-0000-0000-000000000001';
select public.create_organization('M243 Group', 'owner_managed');
reset role;
select public.activate_trial_after_payment((select id from public.organizations where legal_name = 'M243 Group'));
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2430000-0000-0000-0000-000000000001';
select public.create_property((select id from public.organizations where legal_name = 'M243 Group'), 'M243 X', '1 Test St', 'Example Town', 'ZA', 'retail'::public.property_type);
reset role;
insert into public.units (property_id, org_id, unit_label, status)
select id, org_id, 'M243-1', 'vacant' from public.properties where nickname = 'M243 X';
insert into public.tenants (org_id, full_name) select id, 'M243 Tenant' from public.organizations where legal_name = 'M243 Group';

create temp table m243 as select
  date_trunc('month', current_date)::date as m0,
  (date_trunc('month', current_date) + interval '19 days')::date as first_on,
  (date_trunc('month', current_date) + interval '27 days')::date as resume_on;
grant select on m243 to authenticated;

set local role authenticated;
set local "request.jwt.claim.sub" = 'd2430000-0000-0000-0000-000000000001';
select public.record_unit_occupancy(array[(select id from public.units where unit_label = 'M243-1')],
  (select id from public.tenants where full_name = 'M243 Tenant'), 1000, 0);
select public.create_rental_agreement_from_occupancy(
  (select id from public.unit_occupancies where tenant_id = (select id from public.tenants where full_name = 'M243 Tenant')),
  (select m0 from m243), (select first_on from m243), 0);
select public.set_rental_agreement_rent_invoicing((select id from public.leases where unit_id = (select id from public.units where unit_label = 'M243-1') and status = 'active'), null);
select public.set_rental_agreement_rent_invoicing((select id from public.leases where unit_id = (select id from public.units where unit_label = 'M243-1') and status = 'active'), (select resume_on from m243), 0);
reset role;
select public.generate_rent_schedules_for_lease((select id from public.leases where unit_id = (select id from public.units where unit_label = 'M243-1') and status = 'active'),
  ((select m0 from m243) + interval '3 months')::date);

select is((select count(*) from public.rent_schedules rs join public.leases l on l.id = rs.lease_id
           where l.unit_id = (select id from public.units where unit_label = 'M243-1') and date_trunc('month', rs.due_date) = (select m0 from m243)),
  1::bigint, 'one rent charge in the month recurring rent was switched off and back on');
select is((select min(due_date) from public.rent_schedules rs join public.leases l on l.id = rs.lease_id
           where l.unit_id = (select id from public.units where unit_label = 'M243-1') and rs.due_date > (select first_on from m243)),
  ((select resume_on from m243) + interval '1 month')::date, 'the resume continues in the following month');
select is((select count(*) from (select date_trunc('month', due_date) from public.rent_schedules rs join public.leases l on l.id = rs.lease_id
           where l.unit_id = (select id from public.units where unit_label = 'M243-1') group by 1 having count(*) > 1) d),
  0::bigint, 'no month is charged twice');

select * from finish();
rollback;
