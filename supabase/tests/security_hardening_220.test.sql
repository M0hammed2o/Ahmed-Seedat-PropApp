-- Migration 220: SEC-02 (property-level financial isolation + cross-org budget write),
-- SEC-03 (rate limiter privileges), SEC-04 (tenant self-update guard).
begin;
select plan(30);

insert into auth.users (id, email) values
  ('d2200000-0000-0000-0000-000000000001', 'm220-principal-a@test.propertyvault.example'),
  ('d2200000-0000-0000-0000-000000000002', 'm220-accountant-sel-a@test.propertyvault.example'),
  ('d2200000-0000-0000-0000-000000000003', 'm220-viewer-sel-a@test.propertyvault.example'),
  ('d2200000-0000-0000-0000-000000000004', 'm220-principal-b@test.propertyvault.example'),
  ('d2200000-0000-0000-0000-000000000005', 'm220-tenant@test.propertyvault.example');

set local role authenticated;
set local "request.jwt.claim.sub" = 'd2200000-0000-0000-0000-000000000001';
select public.create_organization('M220 Org A', 'agency');
set local "request.jwt.claim.sub" = 'd2200000-0000-0000-0000-000000000004';
select public.create_organization('M220 Org B', 'agency');
reset role;
select public.activate_trial_after_payment(id) from public.organizations where legal_name in ('M220 Org A', 'M220 Org B');

set local role authenticated;
set local "request.jwt.claim.sub" = 'd2200000-0000-0000-0000-000000000001';
select public.create_property((select id from public.organizations where legal_name = 'M220 Org A'),
  'M220 P1', '1 St', 'Durban', 'ZA', 'house'::public.property_type);
select public.create_property((select id from public.organizations where legal_name = 'M220 Org A'),
  'M220 P2', '2 St', 'Durban', 'ZA', 'house'::public.property_type);
reset role;

insert into public.organization_members (org_id, user_id, role, status, joined_at, property_access_mode)
select o.id, u.id::uuid, u.role::public.organization_member_role, 'active', now(), 'selected'
from public.organizations o,
     (values ('d2200000-0000-0000-0000-000000000002', 'accountant'),
             ('d2200000-0000-0000-0000-000000000003', 'viewer')) as u(id, role)
where o.legal_name = 'M220 Org A';

insert into public.property_access (property_id, user_id, property_role, granted_by)
select p.id, u.id::uuid, u.prole::public.property_role, 'd2200000-0000-0000-0000-000000000001'
from public.properties p,
     (values ('d2200000-0000-0000-0000-000000000002', 'accountant'),
             ('d2200000-0000-0000-0000-000000000003', 'read_only')) as u(id, prole)
where p.nickname = 'M220 P1'
on conflict (property_id, user_id) do nothing;

insert into public.units (property_id, org_id, unit_label, status)
select p.id, p.org_id, 'M220 U' || right(p.nickname, 1), 'occupied' from public.properties p where p.nickname in ('M220 P1', 'M220 P2');
insert into public.tenants (org_id, full_name, status, user_id, phone)
select id, 'M220 Tenant 1', 'active', 'd2200000-0000-0000-0000-000000000005', '+27820000220' from public.organizations where legal_name = 'M220 Org A';
insert into public.tenants (org_id, full_name, status)
select id, 'M220 Tenant 2', 'active' from public.organizations where legal_name = 'M220 Org A';
insert into public.leases (org_id, unit_id, start_date, rent_amount, deposit_amount, status, source)
select u.org_id, u.id, date_trunc('month', current_date)::date - 60, 1000 * right(u.unit_label, 1)::int, 0, 'active', 'manual'
from public.units u where u.unit_label in ('M220 U1', 'M220 U2');
insert into public.lease_tenants (lease_id, tenant_id, is_primary)
select l.id, t.id, true from public.leases l join public.units u on u.id = l.unit_id
join public.tenants t on t.full_name = 'M220 Tenant ' || right(u.unit_label, 1)
where u.unit_label in ('M220 U1', 'M220 U2');

insert into public.rent_schedules (org_id, lease_id, due_date, amount)
select l.org_id, l.id, date_trunc('month', current_date)::date, l.rent_amount
from public.leases l join public.units u on u.id = l.unit_id where u.unit_label in ('M220 U1', 'M220 U2');
insert into public.invoices (org_id, lease_id, tenant_id, invoice_number, period, amount, status, issued_at, source)
select l.org_id, l.id, lt.tenant_id, 'M220-' || u.unit_label, date_trunc('month', current_date)::date, l.rent_amount, 'issued', now(), 'manual'
from public.leases l join public.units u on u.id = l.unit_id join public.lease_tenants lt on lt.lease_id = l.id
where u.unit_label in ('M220 U1', 'M220 U2');
insert into public.property_budgets (org_id, property_id, month, planned_amount, created_by)
select p.org_id, p.id, date_trunc('month', current_date)::date, 500, 'd2200000-0000-0000-0000-000000000001'
from public.properties p where p.nickname in ('M220 P1', 'M220 P2');

-- Resolve ids before switching role: RLS would hide P2 from the restricted users and turn a
-- name lookup into NULL, which would make the "cannot" checks pass for the wrong reason.
select set_config('m220.org_a', (select id::text from public.organizations where legal_name = 'M220 Org A'), true);
select set_config('m220.org_b', (select id::text from public.organizations where legal_name = 'M220 Org B'), true);
select set_config('m220.p1', (select id::text from public.properties where nickname = 'M220 P1'), true);
select set_config('m220.p2', (select id::text from public.properties where nickname = 'M220 P2'), true);
select set_config('m220.inv1', (select id::text from public.invoices where invoice_number = 'M220-M220 U1'), true);
select set_config('m220.inv2', (select id::text from public.invoices where invoice_number = 'M220-M220 U2'), true);
select set_config('m220.lease2', (select l.id::text from public.leases l join public.units u on u.id = l.unit_id where u.unit_label = 'M220 U2'), true);
select set_config('m220.tenant2', (select id::text from public.tenants where full_name = 'M220 Tenant 2'), true);

-- ==== SEC-02: reads ====
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2200000-0000-0000-0000-000000000001';
select is((select count(*) from public.invoices where invoice_number like 'M220-%'), 2::bigint, 'principal (all mode) sees both properties'' invoices');
select is((select rent_planned from public.owner_portfolio_financial_summary(
  current_setting('m220.org_a')::uuid, current_date)), 3000::numeric,
  'principal portfolio rent_planned covers both properties');

set local "request.jwt.claim.sub" = 'd2200000-0000-0000-0000-000000000003';
select is((select count(*) from public.invoices where invoice_number like 'M220-%'), 1::bigint, 'selected viewer sees only P1 invoices');
select is((select count(*) from public.rent_schedules), 1::bigint, 'selected viewer sees only P1 rent schedules');
select is((select count(*) from public.property_budgets), 1::bigint, 'selected viewer sees only the P1 budget');
select is((select count(*) from public.lease_tenants), 1::bigint, 'selected viewer sees only P1 lease-tenant links');
select is((select rent_planned from public.owner_portfolio_financial_summary(
  current_setting('m220.org_a')::uuid, current_date)), 1000::numeric,
  'selected viewer portfolio totals exclude P2');
select is((select property_count from public.owner_portfolio_financial_summary(
  current_setting('m220.org_a')::uuid, current_date)), 1,
  'selected viewer portfolio property count excludes P2');
select throws_ok(
  $$ select * from public.owner_financial_summary(current_setting('m220.p2')::uuid, current_date) $$,
  '42501', null, 'selected viewer cannot read P2 financial summary');
select throws_ok(
  $$ select * from public.budget_vs_actual(current_setting('m220.p2')::uuid, current_date) $$,
  '42501', null, 'selected viewer cannot read P2 budget vs actual');
select lives_ok(
  $$ select * from public.owner_financial_summary(current_setting('m220.p1')::uuid, current_date) $$,
  'selected viewer can still read P1 financial summary');

-- ==== SEC-02: writes ====
set local "request.jwt.claim.sub" = 'd2200000-0000-0000-0000-000000000002';
select throws_ok(
  $$ select public.record_invoice_payment(current_setting('m220.inv2')::uuid, 100, current_date, 'eft', 'r', null) $$,
  '42501', null, 'selected accountant cannot record a payment on a P2 invoice');
select isnt(
  public.record_invoice_payment(current_setting('m220.inv1')::uuid, 100, current_date, 'eft', 'r', null),
  null, 'selected accountant can record a payment on a P1 invoice');
select throws_ok(
  $$ select public.set_monthly_budget(current_setting('m220.org_a')::uuid,
       current_setting('m220.p2')::uuid, current_date, 1) $$,
  '42501', null, 'selected accountant cannot set the P2 budget');
select throws_ok(
  $$ insert into public.invoices (org_id, lease_id, tenant_id, invoice_number, period, amount, status, source)
     values (current_setting('m220.org_a')::uuid, current_setting('m220.lease2')::uuid,
             current_setting('m220.tenant2')::uuid, 'M220-X', current_date, 1, 'draft', 'manual') $$,
  '42501', null, 'selected accountant cannot create an invoice on a P2 lease');
select is((select count(*) from public.invoice_payments), 1::bigint, 'selected accountant sees only the P1 payment');

-- ==== SEC-02: cross-organisation budget overwrite ====
set local "request.jwt.claim.sub" = 'd2200000-0000-0000-0000-000000000004';
select throws_ok(
  $$ select public.set_monthly_budget(current_setting('m220.org_b')::uuid,
       current_setting('m220.p1')::uuid, current_date, 1) $$,
  '42501', null, 'org B principal cannot write a budget for an org A property');
select is((select count(*) from public.invoices where invoice_number like 'M220-%'), 0::bigint, 'org B sees no org A invoices');
reset role;
select is((select planned_amount from public.property_budgets pb join public.properties p on p.id = pb.property_id
  where p.nickname = 'M220 P1'), 500::numeric, 'org A P1 budget unchanged after the cross-org attempt');

-- ==== SEC-03 ====
select ok(not has_function_privilege('anon', 'public.check_rate_limit(text, integer, integer)', 'execute'), 'anon cannot call check_rate_limit');
select ok(not has_function_privilege('authenticated', 'public.check_rate_limit(text, integer, integer)', 'execute'), 'authenticated cannot call check_rate_limit');
select ok(has_function_privilege('service_role', 'public.check_rate_limit(text, integer, integer)', 'execute'), 'service_role can call check_rate_limit');

-- ==== SEC-04 ====
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2200000-0000-0000-0000-000000000005';
select lives_ok($$ update public.tenants set phone = '+27820000221' where full_name = 'M220 Tenant 1' $$, 'tenant can change own phone');
select lives_ok($$ update public.tenants set email = 'm220-new@test.propertyvault.example' where full_name = 'M220 Tenant 1' $$, 'tenant can change own email');
select throws_ok($$ update public.tenants set full_name = 'Someone Else' where user_id = auth.uid() $$, '42501', null, 'tenant cannot change own full_name');
select throws_ok($$ update public.tenants set status = 'expired' where user_id = auth.uid() $$, '42501', null, 'tenant cannot change own status');
select throws_ok($$ update public.tenants set org_id = current_setting('m220.org_b')::uuid where user_id = auth.uid() $$,
  '42501', null, 'tenant cannot move own row to another org');
select throws_ok($$ update public.tenants set created_at = created_at - interval '1 day' where user_id = auth.uid() $$, '42501', null, 'tenant cannot change any other column (created_at)');

set local "request.jwt.claim.sub" = 'd2200000-0000-0000-0000-000000000001';
select lives_ok($$ update public.tenants set full_name = 'M220 Tenant 1 Renamed' where full_name = 'M220 Tenant 1' $$, 'staff can still edit the tenant record');
reset role;
select is((select status::text from public.tenants where user_id = 'd2200000-0000-0000-0000-000000000005'), 'active', 'tenant status unchanged');

select * from finish();
rollback;
