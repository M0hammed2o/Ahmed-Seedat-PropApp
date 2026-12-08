-- Cemetery record import (migration 198): atomic batches, duplicate files, row validation, holder matching, history
-- import through the normal sale rules, rollback while untouched, refusal once used or for history, roles, isolation.

begin;
select plan(21);

insert into auth.users (id, email) values
  ('a3000000-0000-0000-0000-000000000001', 'imp-a-manager@test.propertyvault.example'),
  ('a3000000-0000-0000-0000-000000000002', 'imp-a-accountant@test.propertyvault.example'),
  ('a3000000-0000-0000-0000-000000000003', 'imp-b-principal@test.propertyvault.example');
insert into public.organizations (id, legal_name, org_type, status, cemetery_enabled) values
  ('a3a30000-0000-0000-0000-00000000000a', 'Import Test A', 'agency', 'active', true),
  ('a3a30000-0000-0000-0000-00000000000b', 'Import Test B', 'agency', 'active', true);
insert into public.organization_members (org_id, user_id, role, status, joined_at) values
  ('a3a30000-0000-0000-0000-00000000000a', 'a3000000-0000-0000-0000-000000000001', 'manager', 'active', now()),
  ('a3a30000-0000-0000-0000-00000000000a', 'a3000000-0000-0000-0000-000000000002', 'accountant', 'active', now()),
  ('a3a30000-0000-0000-0000-00000000000b', 'a3000000-0000-0000-0000-000000000003', 'principal', 'active', now());
insert into public.cemeteries (id, org_id, name) values
  ('a3a31000-0000-0000-0000-000000000001', 'a3a30000-0000-0000-0000-00000000000a', 'Imported Park');

set local role authenticated;
set local "request.jwt.claim.role" = 'authenticated';
set local "request.jwt.claim.sub" = 'a3000000-0000-0000-0000-000000000001';

-- ============ graves ============
select throws_ok(
  $$select public.cemetery_import_graves('a3a31000-0000-0000-0000-000000000001', 'graves.csv', repeat('1', 64),
      '[{"section_code":"A","site_number":1},{"section_code":"A","site_number":0}]')$$,
  '22023', null, 'one invalid row aborts the whole graves batch'
);
select is((select count(*)::int from public.cemetery_sites), 0, 'nothing was written');
select is(
  public.cemetery_import_graves('a3a31000-0000-0000-0000-000000000001', 'graves.csv', repeat('1', 64),
      '[{"section_code":"A","section_name":"Old section","site_number":1,"list_price":"4500"},{"section_code":"A","site_number":2,"site_type":"double"},{"section_code":"B","site_number":1,"unavailable":true}]') ->> 'created',
  '3', 'a valid graves batch creates the sites (and the missing sections)'
);
select is(
  (select string_agg(reference || ':' || sale_status || ':' || max_interments, ',' order by reference) from public.cemetery_sites),
  'A-001:available:1,A-002:available:2,B-001:unavailable:1', 'references, statuses and interment limits follow the file'
);
select throws_ok(
  $$select public.cemetery_import_graves('a3a31000-0000-0000-0000-000000000001', 'graves.csv', repeat('1', 64), '[{"section_code":"C","site_number":1}]')$$,
  '22023', null, 'the same file cannot be imported twice'
);
select throws_ok(
  $$select public.cemetery_import_graves('a3a31000-0000-0000-0000-000000000001', 'more.csv', repeat('2', 64), '[{"section_code":"A","site_number":1}]')$$,
  '22023', null, 'an existing grave is never overwritten'
);

-- ============ holders ============
select is(
  public.cemetery_import_holders('a3a30000-0000-0000-0000-00000000000a', 'holders.csv', repeat('3', 64),
      '[{"full_name":"Sipho Khumalo","phone":"082 000 0001","phone_e164":"+27820000001"},{"full_name":"Lindiwe Zulu"}]') ->> 'created',
  '2', 'holders are imported'
);
select throws_ok(
  $$select public.cemetery_import_holders('a3a30000-0000-0000-0000-00000000000a', 'bad.csv', repeat('4', 64), '[{"full_name":""}]')$$,
  '22023', null, 'a holder row without a name is refused'
);

-- ============ history ============
select throws_ok(
  $$select public.cemetery_import_sales('a3a31000-0000-0000-0000-000000000001', 'sales.csv', repeat('5', 64),
      '[{"site_reference":"Z-999","holder_name":"X","price":1000,"sale_date":"2020-01-01"}]')$$,
  '22023', null, 'a sale for a grave that does not exist is refused'
);
select throws_ok(
  $$select public.cemetery_import_sales('a3a31000-0000-0000-0000-000000000001', 'sales.csv', repeat('5', 64),
      '[{"site_reference":"A-001","holder_name":"Sipho Khumalo","price":1000,"sale_date":"2020-01-01","amount_paid":1500}]')$$,
  '22023', null, 'an amount paid above the price is refused'
);
savepoint twins;
insert into public.cemetery_purchasers (org_id, full_name) values
  ('a3a30000-0000-0000-0000-00000000000a', 'Twin Name'), ('a3a30000-0000-0000-0000-00000000000a', 'twin name');
select throws_ok(
  $$select public.cemetery_import_sales('a3a31000-0000-0000-0000-000000000001', 'sales.csv', repeat('7', 64),
      '[{"site_reference":"A-001","holder_name":"Twin Name","price":1000,"sale_date":"2020-01-01"}]')$$,
  '22023', null, 'two holders with the same name and no phone: the import refuses to guess'
);
rollback to savepoint twins;
select is(
  public.cemetery_import_sales('a3a31000-0000-0000-0000-000000000001', 'sales.csv', repeat('5', 64),
      '[{"site_reference":"a-001","holder_name":"sipho khumalo","holder_phone_e164":"+27820000001","price":4500,"sale_date":"2019-03-01","amount_paid":4500},
        {"site_reference":"A-002","holder_name":"New Person","price":6000,"sale_date":"2021-07-15","amount_paid":2000}]') ->> 'created',
  '2', 'historical sales are imported through the normal sale rules'
);
select is(
  (select count(*)::int from public.cemetery_purchasers where full_name = 'Sipho Khumalo'),
  1, 'an existing holder is matched by name and number instead of duplicated'
);
select is(
  (select jsonb_agg(jsonb_build_array(s.reference, s.sale_status, b.balance_due) order by s.reference)
     from public.cemetery_sites s join public.cemetery_sales sa on sa.site_id = s.id join public.cemetery_sale_balances b on b.sale_id = sa.id),
  '[["A-001", "sold", 0.00], ["A-002", "sold", 4000.00]]'::jsonb,
  'imported sales mark the graves sold with the right balances'
);
select is(
  public.cemetery_final_document_blockers((select sa.id from public.cemetery_sales sa join public.cemetery_sites s on s.id = sa.site_id where s.reference = 'A-001'))
    @> array['No approved final-document template.'],
  true, 'imported payments carry no evidence, so final documents still need staff action'
);

-- ============ rollback ============
select throws_ok(
  $$select public.cemetery_rollback_import((select id from public.cemetery_import_batches where kind = 'sales'))$$,
  '22023', null, 'imported history cannot be rolled back'
);
select throws_ok(
  $$select public.cemetery_rollback_import((select id from public.cemetery_import_batches where kind = 'graves'))$$,
  '22023', null, 'a graves batch whose graves were sold cannot be rolled back'
);
select throws_ok(
  $$select public.cemetery_rollback_import((select id from public.cemetery_import_batches where kind = 'holders'))$$,
  '22023', null, 'a holders batch whose holders are in use cannot be rolled back'
);
select public.cemetery_import_holders('a3a30000-0000-0000-0000-00000000000a', 'unused.csv', repeat('6', 64), '[{"full_name":"Unused One"},{"full_name":"Unused Two"}]');
select is(
  public.cemetery_rollback_import((select id from public.cemetery_import_batches where file_name = 'unused.csv')) ->> 'removed',
  '2', 'an untouched holders batch is rolled back completely'
);

-- ============ roles and isolation ============
reset role;
set local role authenticated;
set local "request.jwt.claim.sub" = 'a3000000-0000-0000-0000-000000000002';
select throws_ok(
  $$select public.cemetery_import_holders('a3a30000-0000-0000-0000-00000000000a', 'x.csv', repeat('7', 64), '[{"full_name":"A"}]')$$,
  '42501', null, 'an accountant cannot import'
);
reset role;
set local role authenticated;
set local "request.jwt.claim.sub" = 'a3000000-0000-0000-0000-000000000003';
select throws_ok(
  $$select public.cemetery_import_graves('a3a31000-0000-0000-0000-000000000001', 'x.csv', repeat('8', 64), '[{"section_code":"Q","site_number":1}]')$$,
  '42501', null, 'another organisation cannot import into this cemetery'
);

reset role;
select * from finish();
rollback;
