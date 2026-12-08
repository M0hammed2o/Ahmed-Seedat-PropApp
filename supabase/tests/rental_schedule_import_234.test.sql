-- Migration 234: rental-schedule imports.
-- Fictional data only. Proves staging is idempotent; commit is one transaction that creates
-- properties/units/tenants and occupancies AWAITING VERIFICATION with no financial side effects;
-- a combined-unit record is one occupancy; vacant units get no tenant; placeholders are skipped;
-- re-importing an edited file matches instead of duplicating; revert removes only what the commit
-- created; and only a principal or an all-properties manager can import.
begin;
select plan(31);

insert into auth.users (id, email) values
  ('d2340000-0000-0000-0000-000000000001', 'm234-principal@test.propertyvault.example'),
  ('d2340000-0000-0000-0000-000000000002', 'm234-selected-manager@test.propertyvault.example'),
  ('d2340000-0000-0000-0000-000000000003', 'm234-other@test.propertyvault.example');

set local role authenticated;
set local "request.jwt.claim.sub" = 'd2340000-0000-0000-0000-000000000001';
select public.create_organization('M234 Group', 'owner_managed');
reset role;
select public.activate_trial_after_payment((select id from public.organizations where legal_name = 'M234 Group'));
insert into public.organization_members (org_id, user_id, role, status, joined_at, property_access_mode)
select id, 'd2340000-0000-0000-0000-000000000002', 'manager', 'active', now(), 'selected'
from public.organizations where legal_name = 'M234 Group';

create temp table m234 as select (select id from public.organizations where legal_name = 'M234 Group') as org;
grant select on m234 to authenticated;

-- Fictional parsed rows: one section with a two-unit tenant, a vacant unit with an amount, a
-- tenant without unit codes, a placeholder and an ambiguous label; a second section to skip.
create temp table m234_rows as select $j$[
 {"source_row": 6, "source_key": "Sched!R6", "source_ref": 1, "section_key": "S1", "entity_label": "Example Holdings", "property_label": "Example Centre", "record_class": "tenant", "raw_name": "ACME TRADERS - A2 + 3(120.00M²)", "tenant_name": "ACME TRADERS", "unit_codes": ["A2", "A3"], "area_m2": "120.00", "vat_percent": "15", "amounts": {"basicRent": {"displayed": "10000"}, "deposit": {"displayed": "20000"}, "openingBalance": {"displayed": "1500"}, "receipt": {"displayed": "-11500"}}, "issue_codes": []},
 {"source_row": 7, "source_key": "Sched!R7", "source_ref": 2, "section_key": "S1", "entity_label": "Example Holdings", "property_label": "Example Centre", "record_class": "vacant", "raw_name": "VACANT - A4 (40.00M²)", "unit_codes": ["A4"], "area_m2": "40.00", "vat_percent": "15", "amounts": {"basicRent": {"displayed": "5000"}}, "issue_codes": ["vacant_with_amount"]},
 {"source_row": 8, "source_key": "Sched!R8", "source_ref": 3, "section_key": "S1", "entity_label": "Example Holdings", "property_label": "Example Centre", "record_class": "tenant", "raw_name": "Corner Cafe", "tenant_name": "Corner Cafe", "unit_codes": [], "vat_percent": null, "amounts": {"basicRent": {"displayed": "3000"}}, "issue_codes": ["vat_unspecified"]},
 {"source_row": 9, "source_key": "Sched!R9", "source_ref": 4, "section_key": "S1", "entity_label": "Example Holdings", "property_label": "Example Centre", "record_class": "placeholder", "unit_codes": [], "amounts": {}, "issue_codes": ["blank_placeholder"]},
 {"source_row": 10, "source_key": "Sched!R10", "source_ref": 5, "section_key": "S1", "entity_label": "Example Holdings", "property_label": "Example Centre", "record_class": "ambiguous_label", "raw_name": "MAIN HOUSE", "tenant_name": "MAIN HOUSE", "unit_codes": [], "amounts": {}, "issue_codes": ["ambiguous_label"]},
 {"source_row": 20, "source_key": "Sched!R20", "source_ref": 6, "section_key": "S2", "entity_label": "Example Trust", "record_class": "tenant", "raw_name": "Trust Tenant", "tenant_name": "Trust Tenant", "unit_codes": [], "amounts": {"basicRent": {"displayed": "8000"}}, "issue_codes": ["section_without_property"]}
]$j$::jsonb as rows;
grant select on m234_rows to authenticated;

-- ---- permissions
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2340000-0000-0000-0000-000000000002';
select throws_ok($$ select public.stage_rental_schedule_import((select org from m234), 'x.xlsx', repeat('a', 64), 'Sched', null, date '2026-10-01', 'test', '{}', '[]', (select rows from m234_rows)) $$,
  '42501', null, 'a manager limited to selected properties cannot import');
reset role;
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2340000-0000-0000-0000-000000000003';
select throws_ok($$ select public.stage_rental_schedule_import((select org from m234), 'x.xlsx', repeat('a', 64), 'Sched', null, date '2026-10-01', 'test', '{}', '[]', (select rows from m234_rows)) $$,
  '42501', null, 'a non-member cannot import');
reset role;
select ok(not has_function_privilege('anon', 'public.commit_rental_schedule_import(uuid, jsonb)', 'execute'), 'anon cannot commit an import');

-- ---- staging is idempotent
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2340000-0000-0000-0000-000000000001';
select is((public.stage_rental_schedule_import((select org from m234), 'October.xlsx', repeat('a', 64), 'Sched', 'Tenant Schedule OCTOBER', date '2026-10-15', 'test', '{"records": 6}', '[]', (select rows from m234_rows)))->>'duplicate',
  'false', 'first staging creates an import');
select is((public.stage_rental_schedule_import((select org from m234), 'October.xlsx', repeat('A', 64), 'Sched', 'Tenant Schedule OCTOBER', date '2026-10-15', 'test', '{"records": 6}', '[]', (select rows from m234_rows)))->>'duplicate',
  'true', 'staging the same file again returns the existing import');
reset role;
select is((select count(*) from public.rental_schedule_imports where org_id = (select org from m234)), 1::bigint, 'only one import exists');
select is((select period_month from public.rental_schedule_imports where org_id = (select org from m234)), date '2026-10-01', 'the period is stored as the month');
select is((select count(*) from public.rental_schedule_import_rows r join public.rental_schedule_imports i on i.id = r.import_id where i.org_id = (select org from m234)), 6::bigint,
  'every source record is staged with provenance');

-- ---- an invalid plan rolls back everything
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2340000-0000-0000-0000-000000000001';
select throws_ok($$ select public.commit_rental_schedule_import((select id from public.rental_schedule_imports where org_id = (select org from m234)),
  '{"sections": [{"key": "S1", "action": "create", "nickname": "Example Centre", "address_line1": "1 Example Rd", "city": "Example Town", "property_type": "retail"}, {"key": "S2", "action": "bogus"}]}') $$,
  '22023', null, 'a bad plan is refused');
reset role;
select is((select count(*) from public.properties where org_id = (select org from m234)), 0::bigint, 'nothing from the failed commit persists');

-- ---- commit
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2340000-0000-0000-0000-000000000001';
select is((public.commit_rental_schedule_import((select id from public.rental_schedule_imports where org_id = (select org from m234)),
  '{"sections": [{"key": "S1", "action": "create", "nickname": "Example Centre", "address_line1": "1 Example Rd", "city": "Example Town", "property_type": "retail"}, {"key": "S2", "action": "skip"}]}'))->>'occupancies_created',
  '2', 'two occupancies are created (two-unit tenant + tenant without unit codes)');
reset role;

select is((select count(*) from public.units u join public.properties p on p.id = u.property_id where p.org_id = (select org from m234)), 4::bigint,
  'units A2, A3, A4 and one staging unit are created');
select is((select count(*) from public.units where org_id = (select org from m234) and unit_label = 'Unassigned (schedule row 8)'), 1::bigint,
  'a record without unit codes gets a clearly-labelled staging unit');
select is((select size_sqm from public.units where org_id = (select org from m234) and unit_label = 'A2'), null::numeric,
  'a combined floor area is never split between units');
select is((select size_sqm from public.units where org_id = (select org from m234) and unit_label = 'A4'), 40.00::numeric, 'a single unit keeps its area');
select is((select count(*) from public.unit_occupancy_units ou join public.unit_occupancies o on o.id = ou.occupancy_id
           join public.tenants t on t.id = o.tenant_id where t.full_name = 'ACME TRADERS'), 2::bigint,
  'the two-unit tenant has ONE occupancy covering both units');
select is((select agreed_rent from public.unit_occupancies o join public.tenants t on t.id = o.tenant_id where t.full_name = 'ACME TRADERS'), 10000.00::numeric,
  'the rent is recorded once, not per unit');
select is((select count(*) from public.unit_occupancies where org_id = (select org from m234) and status = 'pending_verification'), 2::bigint,
  'imported occupancies await verification');
select is((select count(*) from public.units where org_id = (select org from m234) and status = 'occupied'), 0::bigint,
  'no unit is shown occupied until someone verifies it');
select is((select market_rent from public.units where org_id = (select org from m234) and unit_label = 'A4'), null::numeric,
  'the vacant unit''s schedule amount is not applied as rent');
select is((select count(*) from public.tenants where org_id = (select org from m234)), 2::bigint,
  'no tenant for the vacant unit, the placeholder, the unconfirmed label or the skipped section');
select is((select count(*) from public.leases where org_id = (select org from m234)) + (select count(*) from public.rent_schedules where org_id = (select org from m234))
        + (select count(*) from public.invoices where org_id = (select org from m234)) + (select count(*) from public.journal_entries where org_id = (select org from m234))
        + (select count(*) from public.invoice_payments ip join public.invoices i on i.id = ip.invoice_id where i.org_id = (select org from m234))
        + (select count(*) from public.trust_ledgers where org_id = (select org from m234)),
  0::bigint, 'no lease, schedule, invoice, payment, journal entry or trust posting is created');
select is((select count(*) from public.unit_occupancies where org_id = (select org from m234) and declared_balance is not null), 0::bigint,
  'historical balances are not presented as current declared balances');

set local role authenticated;
set local "request.jwt.claim.sub" = 'd2340000-0000-0000-0000-000000000001';
select throws_ok($$ select public.commit_rental_schedule_import((select id from public.rental_schedule_imports where org_id = (select org from m234)), '{"sections": []}') $$,
  '22023', null, 'an import cannot be committed twice');

-- ---- re-importing an edited copy (new hash) matches existing records instead of duplicating
select public.stage_rental_schedule_import((select org from m234), 'October-v2.xlsx', repeat('b', 64), 'Sched', 'Tenant Schedule OCTOBER', date '2026-10-01', 'test', '{}', '[]', (select rows from m234_rows));
select is((public.commit_rental_schedule_import((select id from public.rental_schedule_imports where org_id = (select org from m234) and file_sha256 = repeat('b', 64)),
  jsonb_build_object('sections', jsonb_build_array(jsonb_build_object('key', 'S1', 'action', 'link', 'property_id', (select id from public.properties where org_id = (select org from m234))), jsonb_build_object('key', 'S2', 'action', 'skip')))))->>'occupancies_matched',
  '2', 'a re-import matches the existing occupancies');
reset role;
select is((select count(*) from public.unit_occupancies where org_id = (select org from m234)), 2::bigint, 'no duplicate occupancy');
select is((select count(*) from public.tenants where org_id = (select org from m234)), 2::bigint, 'no duplicate tenant');

-- ---- revert: confirmed occupancy is kept, the rest is removed
set local role authenticated;
set local "request.jwt.claim.sub" = 'd2340000-0000-0000-0000-000000000001';
select public.confirm_unit_occupancy((select o.id from public.unit_occupancies o join public.tenants t on t.id = o.tenant_id where t.full_name = 'Corner Cafe'));
-- The newer (matched-only) import is reverted first: a committed import that still points at these
-- records keeps them (237), so imports are unwound newest first.
select public.revert_rental_schedule_import((select id from public.rental_schedule_imports where org_id = (select org from m234) and file_sha256 = repeat('b', 64)));
select is((public.revert_rental_schedule_import((select id from public.rental_schedule_imports where org_id = (select org from m234) and file_sha256 = repeat('a', 64))))->>'occupancies_kept',
  '1', 'the occupancy confirmed after import is kept');
reset role;
select is((select count(*) from public.tenants where org_id = (select org from m234) and full_name = 'ACME TRADERS'), 0::bigint,
  'the unconfirmed imported tenant is removed');
select is((select count(*) from public.units where org_id = (select org from m234) and unit_label in ('A2', 'A3', 'A4')), 0::bigint,
  'unused imported units are removed');
select is((select status::text from public.properties where org_id = (select org from m234)), 'active',
  'a property still holding an in-use unit is kept');

select * from finish();
rollback;
