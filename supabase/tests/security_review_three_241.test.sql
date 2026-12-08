-- Migration 241: regressions for the third independent security review, built from the reviewer's
-- own reproductions. Written to fail at head 240. Fictional data only.
begin;
select plan(17);

insert into auth.users (id, email) values
  ('d2410000-0000-0000-0000-000000000001', 'm241-p@test.propertyvault.example'),
  ('d2410000-0000-0000-0000-000000000002', 'm241-a1@test.propertyvault.example'),
  ('d2410000-0000-0000-0000-000000000003', 'm241-a2@test.propertyvault.example'),
  ('d2410000-0000-0000-0000-000000000004', 'm241-ay@test.propertyvault.example'),
  ('d2410000-0000-0000-0000-000000000005', 'm241-mx@test.propertyvault.example'),
  ('d2410000-0000-0000-0000-000000000006', 'm241-my@test.propertyvault.example'),
  ('d2410000-0000-0000-0000-000000000008', 'm241-b@test.propertyvault.example');
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2410000-0000-0000-0000-000000000001';
select public.create_organization('M241 Group', 'owner_managed');
reset role;
select public.activate_trial_after_payment((select id from public.organizations where legal_name = 'M241 Group'));
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2410000-0000-0000-0000-000000000001';
select public.create_property((select id from public.organizations where legal_name = 'M241 Group'), 'M241 X', '1 Test St', 'Example Town', 'ZA', 'retail'::public.property_type);
select public.create_property((select id from public.organizations where legal_name = 'M241 Group'), 'M241 Y', '2 Test St', 'Example Town', 'ZA', 'retail'::public.property_type);
reset role;
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2410000-0000-0000-0000-000000000008';
select public.create_organization('M241 Other', 'owner_managed');
reset role;
insert into public.organization_members (org_id, user_id, role, status, joined_at, property_access_mode)
select o.id, v.u::uuid, v.r::public.organization_member_role, 'active', now(), v.m::public.property_access_mode
from public.organizations o, (values
  ('d2410000-0000-0000-0000-000000000002', 'accountant', 'all'),
  ('d2410000-0000-0000-0000-000000000003', 'accountant', 'all'),
  ('d2410000-0000-0000-0000-000000000004', 'accountant', 'selected'),
  ('d2410000-0000-0000-0000-000000000005', 'manager', 'selected'),
  ('d2410000-0000-0000-0000-000000000006', 'manager', 'selected')) v(u, r, m)
where o.legal_name = 'M241 Group';
insert into public.property_access (property_id, user_id, property_role, granted_by)
select p.id, v.u::uuid, v.r::public.property_role, 'd2410000-0000-0000-0000-000000000001'
from public.properties p, (values
  ('M241 Y', 'd2410000-0000-0000-0000-000000000004', 'accountant'),
  ('M241 X', 'd2410000-0000-0000-0000-000000000005', 'property_manager'),
  ('M241 Y', 'd2410000-0000-0000-0000-000000000006', 'property_manager')) v(pn, u, r)
where p.nickname = v.pn
on conflict do nothing;
insert into public.units (property_id, org_id, unit_label, status)
select p.id, p.org_id, p.nickname || '-' || v.l, 'vacant' from public.properties p, (values ('1'), ('2'), ('3')) v(l)
where p.nickname in ('M241 X', 'M241 Y');
insert into public.tenants (org_id, full_name)
select id, v.n from public.organizations, (values ('M241 Three'), ('M241 Four'), ('M241 Casey'), ('M241 Free')) v(n) where legal_name = 'M241 Group';
-- Lease X-1 with two tenants (Three, Four); lease X-2 for Casey.
insert into public.leases (org_id, unit_id, start_date, rent_amount, deposit_amount, status, source)
select u.org_id, u.id, date '2026-06-01', 5000, 0, 'active', 'manual' from public.units u where u.unit_label in ('M241 X-1', 'M241 X-2');
insert into public.lease_tenants (lease_id, tenant_id, is_primary)
select l.id, t.id, t.full_name <> 'M241 Four' from public.leases l join public.units u on u.id = l.unit_id
join public.tenants t on (u.unit_label = 'M241 X-1' and t.full_name in ('M241 Three', 'M241 Four'))
                      or (u.unit_label = 'M241 X-2' and t.full_name = 'M241 Casey');

create temp table m241 as select
  (select id from public.organizations where legal_name = 'M241 Group') as org,
  (select id from public.properties where nickname = 'M241 X') as px,
  (select id from public.properties where nickname = 'M241 Y') as py,
  (select l.id from public.leases l join public.units u on u.id = l.unit_id where u.unit_label = 'M241 X-1') as lx1,
  (select l.id from public.leases l join public.units u on u.id = l.unit_id where u.unit_label = 'M241 X-2') as lx2,
  (select id from public.units where unit_label = 'M241 Y-3') as uy3,
  (select id from public.tenants where full_name = 'M241 Three') as t3,
  (select id from public.tenants where full_name = 'M241 Four') as t4,
  (select id from public.tenants where full_name = 'M241 Casey') as casey,
  (select id from public.tenants where full_name = 'M241 Free') as free;
grant select on m241 to authenticated;

-- ---- F5: an invoice addressed to a co-tenant of the same lease blocks an opening balance
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2410000-0000-0000-0000-000000000001';
select public.issue_manual_invoice(public.create_manual_invoice((select org from m241), (select lx1 from m241), (select t4 from m241),
  date '2026-11-01', date '2026-11-05', 'NOV', 'November rent', null, '[{"description": "Rent", "quantity": 1, "unitPrice": 5000}]'::jsonb));
reset role;

-- ---- F2: a second editor cannot approve
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2410000-0000-0000-0000-000000000002';
create temp table c241 as select public.create_accounting_cutover((select org from m241), date '2026-11-30', 'Four-eyes') as id;
select public.set_accounting_cutover_lines((select id from c241), jsonb_build_array(
  jsonb_build_object('kind', 'tenant_debit', 'tenantId', (select casey from m241), 'leaseId', (select lx2 from m241), 'amount', 1000, 'description', 'A1 line')));
reset role;
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2410000-0000-0000-0000-000000000003';
select public.set_accounting_cutover_lines((select id from c241), jsonb_build_array(
  jsonb_build_object('kind', 'tenant_debit', 'tenantId', (select casey from m241), 'leaseId', (select lx2 from m241), 'amount', 87654.32, 'description', 'A2 line')));
select throws_ok($$ select public.approve_accounting_cutover((select id from c241)) $$,
  '42501', null, 'F2: someone who edited the lines cannot approve them');
select throws_ok($$ select public.set_accounting_cutover_lines((select id from c241), jsonb_build_array(
  jsonb_build_object('kind', 'tenant_debit', 'tenantId', (select casey from m241), 'leaseId', (select lx2 from m241), 'propertyId', (select py from m241), 'amount', 10, 'description', 'x'))) $$,
  '22023', null, 'F7: a lease balance cannot be posted against another property');
select public.set_accounting_cutover_lines((select id from c241), jsonb_build_array(
  jsonb_build_object('kind', 'tenant_debit', 'tenantId', (select t3 from m241), 'leaseId', (select lx1 from m241), 'amount', 5000, 'description', 'Three, lease X-1')));
select ok(exists (select 1 from jsonb_array_elements(public.accounting_cutover_preview((select id from c241))->'issues') e
                  where e->>'code' = 'tenant_has_history'),
  'F5: an invoice to a co-tenant of the same lease blocks the opening balance');
reset role;
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2410000-0000-0000-0000-000000000001';
select is((select line_editors @> array['d2410000-0000-0000-0000-000000000002'::uuid, 'd2410000-0000-0000-0000-000000000003'::uuid]
           from public.accounting_cutovers where id = (select id from c241)), true, 'F2: every line editor is recorded');
reset role;

-- ---- P1: a selected-property accountant cannot reverse another property's journal; cutover journals
-- are reversed only through the cutover
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2410000-0000-0000-0000-000000000001';
create temp table j241 as select je.id from public.journal_entries je
  join public.journal_lines jl on jl.journal_entry_id = je.id
  where je.org_id = (select org from m241) and jl.property_id = (select px from m241) limit 1;
reset role;
grant select on j241 to authenticated;
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2410000-0000-0000-0000-000000000004';
select throws_ok($$ select public.reverse_journal_entry((select id from j241), current_date, 'no') $$,
  'Journal entry not found (or not visible to the caller)', 'P1: an accountant for Y cannot reverse an X journal');
reset role;

-- ---- P2: a Y manager cannot attach a tenant leased only at X to a Y lease
insert into public.leases (org_id, unit_id, start_date, rent_amount, deposit_amount, status, source)
select org_id, id, current_date, 100, 0, 'draft', 'manual' from public.units where unit_label = 'M241 Y-1';
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2410000-0000-0000-0000-000000000006';
select throws_ok($$ insert into public.lease_tenants (lease_id, tenant_id, is_primary)
                    select l.id, (select casey from m241), true from public.leases l join public.units u on u.id = l.unit_id where u.unit_label = 'M241 Y-1' $$,
  '42501', null, 'P2: a Y manager cannot take over an X tenant through a Y lease');
reset role;

-- ---- P3: rent schedules cannot be added or re-priced through the table API
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2410000-0000-0000-0000-000000000005';
select throws_ok($$ insert into public.rent_schedules (org_id, lease_id, due_date, amount) values ((select org from m241), (select lx2 from m241), date '2026-02-01', 25000) $$,
  '42501', null, 'P3: a manager cannot insert a backdated rent schedule');
reset role;
insert into public.rent_schedules (org_id, lease_id, due_date, amount) values ((select org from m241), (select lx2 from m241), date '2026-07-01', 5000);
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2410000-0000-0000-0000-000000000005';
select throws_ok($$ update public.rent_schedules set amount = 1 where lease_id = (select lx2 from m241) $$,
  '42501', null, 'P3: nor re-price one');
reset role;

-- ---- F3: a same-name import at Y never links (or exposes) a tenant of X
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2410000-0000-0000-0000-000000000001';
select public.stage_rental_schedule_import((select org from m241), 'x.xlsx', repeat('a', 64), 'S', null, date '2026-10-01', 'test', '{}', '[]', $j$[
  {"source_row": 5, "source_key": "S!R5", "section_key": "S1", "property_label": "X", "record_class": "tenant", "raw_name": "Jordan Sample - X9", "tenant_name": "Jordan Sample", "unit_codes": ["X9"], "amounts": {}}]$j$::jsonb);
select public.commit_rental_schedule_import((select id from public.rental_schedule_imports where file_sha256 = repeat('a', 64)),
  jsonb_build_object('sections', jsonb_build_array(jsonb_build_object('key', 'S1', 'action', 'link', 'property_id', (select px from m241)))));
reset role;
-- One test transaction has one now(); make the commit look an hour old so a later edit is "after" it.
update public.rental_schedule_imports set committed_at = now() - interval '1 hour' where file_sha256 = repeat('a', 64);
update public.unit_occupancies set updated_at = now() - interval '1 hour'
  where import_id = (select id from public.rental_schedule_imports where file_sha256 = repeat('a', 64));
alter table public.tenants disable trigger set_tenants_updated_at;
update public.tenants set updated_at = now() - interval '1 hour' where full_name = 'Jordan Sample';
alter table public.tenants enable trigger set_tenants_updated_at;
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2410000-0000-0000-0000-000000000005';
update public.tenants set email = 'jordan.x@example.invalid' where full_name = 'Jordan Sample';
reset role;
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2410000-0000-0000-0000-000000000001';
select public.stage_rental_schedule_import((select org from m241), 'y.xlsx', repeat('b', 64), 'S', null, date '2026-10-01', 'test', '{}', '[]', $j$[
  {"source_row": 5, "source_key": "S!R5", "section_key": "S1", "property_label": "Y", "record_class": "tenant", "raw_name": "Jordan  sample - Y9", "tenant_name": "Jordan  sample", "unit_codes": ["Y9"], "amounts": {}}]$j$::jsonb);
select public.commit_rental_schedule_import((select id from public.rental_schedule_imports where file_sha256 = repeat('b', 64)),
  jsonb_build_object('sections', jsonb_build_array(jsonb_build_object('key', 'S1', 'action', 'link', 'property_id', (select py from m241)))));
reset role;
select is((select count(*) from public.tenants where lower(regexp_replace(full_name, '\s+', ' ', 'g')) = 'jordan sample' and org_id = (select org from m241)), 2::bigint,
  'F3: the Y row became a separate tenant');
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2410000-0000-0000-0000-000000000006';
select is((select count(*) from public.tenants where email = 'jordan.x@example.invalid'), 0::bigint,
  'F3: Y staff cannot read the X tenant''s details');
reset role;

-- ---- F8: revert keeps an imported tenant someone changed after the commit
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2410000-0000-0000-0000-000000000001';
select public.revert_rental_schedule_import((select id from public.rental_schedule_imports where file_sha256 = repeat('a', 64)));
reset role;
select is((select count(*) from public.tenants where email = 'jordan.x@example.invalid'), 1::bigint,
  'F8: revert keeps a tenant someone edited after the commit');

-- ---- F4: resuming recurring rent never back-fills the paused months
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2410000-0000-0000-0000-000000000001';
select public.record_unit_occupancy(array[(select uy3 from m241)], (select t4 from m241), 3000, 0, date '2026-05-01', 'pending');
select public.create_rental_agreement_from_occupancy(
  (select id from public.unit_occupancies where tenant_id = (select t4 from m241) and status = 'occupied'), date '2026-05-01');
reset role;
-- The state the RPCs would have produced earlier in the year: recurring rent ran in June and July, then paused.
update public.leases set recurring_rent_invoicing = false, rent_tracking_start_date = date '2026-06-01', rent_vat_percent = 0
  where unit_id = (select uy3 from m241) and status = 'active';
insert into public.rent_schedules (org_id, lease_id, due_date, amount)
select org_id, id, d, rent_amount from public.leases, (values (date '2026-06-01'), (date '2026-07-01')) v(d)
where unit_id = (select uy3 from m241) and status = 'active';
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2410000-0000-0000-0000-000000000001';
select lives_ok($$ select public.set_rental_agreement_rent_invoicing(
  (select id from public.leases where unit_id = (select uy3 from m241) and status = 'active'), date_trunc('month', current_date)::date) $$,
  'F4: recurring rent can resume from the current month');
reset role;
select is((select count(*) from public.rent_schedules rs join public.leases l on l.id = rs.lease_id
           where l.unit_id = (select uy3 from m241) and rs.due_date > date '2026-07-01' and rs.due_date < date_trunc('month', current_date)::date), 0::bigint,
  'F4: no paused month is back-filled');
select ok((select min(rs.due_date) from public.rent_schedules rs join public.leases l on l.id = rs.lease_id
           where l.unit_id = (select uy3 from m241) and rs.due_date > date '2026-07-01') = date_trunc('month', current_date)::date,
  'F4: schedules continue from the current month');

-- ---- F10: an agreement cannot be sent back to draft or deleted through the table API
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2410000-0000-0000-0000-000000000006';
select throws_ok($$ update public.leases set status = 'draft' where unit_id = (select uy3 from m241) and status = 'active' $$,
  '42501', null, 'F10: an agreement cannot be set back to draft');
reset role;
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2410000-0000-0000-0000-000000000001';
do $$ begin
  delete from public.leases where unit_id = (select uy3 from m241) and agreement_basis = 'unsigned_agreement';
exception when others then null;
end $$;
reset role;
select is((select count(*) from public.leases where unit_id = (select uy3 from m241) and agreement_basis = 'unsigned_agreement'), 1::bigint,
  'F10: nor deleted');

-- ---- F9: another organisation cannot probe tenant ids through the audit helper
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2410000-0000-0000-0000-000000000008';
select is(public.audit_event_property_visible('tenants', (select free from m241), null, null, null),
          public.audit_event_property_visible('tenants', gen_random_uuid(), null, null, null),
  'F9: a tenant of another organisation looks the same as a random id');
reset role;

select * from finish();
rollback;
