-- Cemetery pricing catalogue (migration 191): module switch and role RLS, cross-organisation isolation, the price-book
-- lifecycle (draft -> active -> retired, frozen when active, no overlapping active books), activation validation,
-- copying, the date resolver, and the quote arithmetic (fixed, percentage and discount lines, packages, VAT
-- inclusive / exclusive / not registered / exempt lines, rounding) with its refusals.

begin;
select plan(98);

insert into auth.users (id, email) values
  ('cf000000-0000-0000-0000-000000000001', 'price-a-manager@test.propertyvault.example'),
  ('cf000000-0000-0000-0000-000000000002', 'price-a-accountant@test.propertyvault.example'),
  ('cf000000-0000-0000-0000-000000000003', 'price-a-agent@test.propertyvault.example'),
  ('cf000000-0000-0000-0000-000000000004', 'price-b-principal@test.propertyvault.example'),
  ('cf000000-0000-0000-0000-000000000005', 'price-c-principal@test.propertyvault.example');

insert into public.organizations (id, legal_name, org_type, status) values
  ('cfcf0000-0000-0000-0000-00000000000a', 'Pricing Test A', 'agency', 'active'),
  ('cfcf0000-0000-0000-0000-00000000000b', 'Pricing Test B', 'agency', 'active'),
  ('cfcf0000-0000-0000-0000-00000000000c', 'Pricing Test C (module off)', 'agency', 'active');
update public.organizations set cemetery_enabled = true
 where id in ('cfcf0000-0000-0000-0000-00000000000a', 'cfcf0000-0000-0000-0000-00000000000b');

insert into public.organization_members (org_id, user_id, role, status, joined_at) values
  ('cfcf0000-0000-0000-0000-00000000000a', 'cf000000-0000-0000-0000-000000000001', 'manager', 'active', now()),
  ('cfcf0000-0000-0000-0000-00000000000a', 'cf000000-0000-0000-0000-000000000002', 'accountant', 'active', now()),
  ('cfcf0000-0000-0000-0000-00000000000a', 'cf000000-0000-0000-0000-000000000003', 'agent', 'active', now()),
  ('cfcf0000-0000-0000-0000-00000000000b', 'cf000000-0000-0000-0000-000000000004', 'principal', 'active', now()),
  ('cfcf0000-0000-0000-0000-00000000000c', 'cf000000-0000-0000-0000-000000000005', 'principal', 'active', now());

insert into public.cemeteries (id, org_id, name) values
  ('cfcf1000-0000-0000-0000-000000000001', 'cfcf0000-0000-0000-0000-00000000000a', 'A Memorial Park'),
  ('cfcf1000-0000-0000-0000-000000000002', 'cfcf0000-0000-0000-0000-00000000000a', 'A Second Park'),
  ('cfcf1000-0000-0000-0000-000000000005', 'cfcf0000-0000-0000-0000-00000000000a', 'A Third Park'),
  ('cfcf1000-0000-0000-0000-000000000003', 'cfcf0000-0000-0000-0000-00000000000b', 'B Memorial Park'),
  ('cfcf1000-0000-0000-0000-000000000004', 'cfcf0000-0000-0000-0000-00000000000c', 'C Memorial Park');

-- ============ Org A manager builds a draft book through RLS ============
set local role authenticated;
set local "request.jwt.claim.sub" = 'cf000000-0000-0000-0000-000000000001';

insert into public.cemetery_price_books (id, org_id, cemetery_id, name, valid_from) values
  ('cfcf2000-0000-0000-0000-000000000001', 'cfcf0000-0000-0000-0000-00000000000a', 'cfcf1000-0000-0000-0000-000000000001', '2027 prices', '2027-01-01');

select throws_ok(
  $$insert into public.cemetery_price_books (org_id, cemetery_id, name, valid_from, status) values
    ('cfcf0000-0000-0000-0000-00000000000a', 'cfcf1000-0000-0000-0000-000000000001', 'Born active', '2027-01-01', 'active')$$,
  '22023', null, 'a price book cannot be created already active'
);

select throws_ok(
  $$select public.cemetery_activate_price_book('cfcf2000-0000-0000-0000-000000000001')$$,
  '22023', 'cemetery_price_book_empty: the price book has no items', 'an empty price book cannot be activated'
);

insert into public.cemetery_price_items (org_id, price_book_id, code, name, category, basis, amount, percent, percent_of, is_discount, tax_treatment, sort_order) values
  ('cfcf0000-0000-0000-0000-00000000000a', 'cfcf2000-0000-0000-0000-000000000001', 'GRAVE_SINGLE', 'Single grave (rights)', 'grave', 'fixed', 9500, null, null, false, 'standard', 10),
  ('cfcf0000-0000-0000-0000-00000000000a', 'cfcf2000-0000-0000-0000-000000000001', 'OPENING', 'Grave opening and closing', 'opening', 'fixed', 2300, null, null, false, 'standard', 20),
  ('cfcf0000-0000-0000-0000-00000000000a', 'cfcf2000-0000-0000-0000-000000000001', 'PREP', 'Area preparation', 'preparation', 'fixed', 450, null, null, false, 'standard', 30),
  ('cfcf0000-0000-0000-0000-00000000000a', 'cfcf2000-0000-0000-0000-000000000001', 'TENT', 'Tent and chairs', 'product', 'fixed', 800, null, null, false, 'standard', 40),
  ('cfcf0000-0000-0000-0000-00000000000a', 'cfcf2000-0000-0000-0000-000000000001', 'DEED_ADMIN', 'Document administration', 'administration', 'fixed', 115, null, null, false, 'exempt', 50),
  ('cfcf0000-0000-0000-0000-00000000000a', 'cfcf2000-0000-0000-0000-000000000001', 'FLAT_DISC', 'Goodwill discount', 'other', 'fixed', 100, null, null, true, 'standard', 60),
  ('cfcf0000-0000-0000-0000-00000000000a', 'cfcf2000-0000-0000-0000-000000000001', 'SERVICE', 'Burial service fee', 'burial_service', 'percent', null, 10, '{OPENING,PREP}', false, 'standard', 70),
  ('cfcf0000-0000-0000-0000-00000000000a', 'cfcf2000-0000-0000-0000-000000000001', 'PENSIONER', 'Pensioner discount', 'other', 'percent', null, 5, '{GRAVE_SINGLE}', true, 'standard', 80),
  ('cfcf0000-0000-0000-0000-00000000000a', 'cfcf2000-0000-0000-0000-000000000001', 'BAD_REF', 'Refers to nothing', 'other', 'percent', null, 1, '{NOPE}', false, 'standard', 90);

select throws_ok(
  $$insert into public.cemetery_price_items (org_id, price_book_id, code, name, category, basis, amount) values
    ('cfcf0000-0000-0000-0000-00000000000a', 'cfcf2000-0000-0000-0000-000000000001', 'NOAMT', 'x', 'other', 'percent', 10)$$,
  '23514', null, 'a percentage item needs percent and percent_of, not an amount'
);
select throws_ok(
  $$insert into public.cemetery_price_items (org_id, price_book_id, code, name, category, basis) values
    ('cfcf0000-0000-0000-0000-00000000000a', 'cfcf2000-0000-0000-0000-000000000001', 'NOPRICE', 'x', 'other', 'fixed')$$,
  '23514', null, 'a fixed item needs an amount'
);
select throws_ok(
  $$insert into public.cemetery_price_items (org_id, price_book_id, code, name, category, basis, amount) values
    ('cfcf0000-0000-0000-0000-00000000000a', 'cfcf2000-0000-0000-0000-000000000001', 'bad code', 'x', 'other', 'fixed', 1)$$,
  '23514', null, 'item codes are upper-case letters, digits, _ and -'
);
select throws_ok(
  $$insert into public.cemetery_price_items (org_id, price_book_id, code, name, category, basis, amount) values
    ('cfcf0000-0000-0000-0000-00000000000a', 'cfcf2000-0000-0000-0000-000000000001', 'OPENING', 'dup', 'other', 'fixed', 1)$$,
  '23505', null, 'an item code is unique within its price book'
);

select throws_ok(
  $$select public.cemetery_activate_price_book('cfcf2000-0000-0000-0000-000000000001')$$,
  '22023', 'cemetery_percent_reference_invalid: BAD_REF refers to NOPE which is not a fixed-price item in this book',
  'activation refuses a percentage that refers to a missing item'
);

update public.cemetery_price_items set percent_of = '{SERVICE}'
 where price_book_id = 'cfcf2000-0000-0000-0000-000000000001' and code = 'BAD_REF';
select throws_ok(
  $$select public.cemetery_activate_price_book('cfcf2000-0000-0000-0000-000000000001')$$,
  '22023', 'cemetery_percent_reference_invalid: BAD_REF refers to SERVICE which is not a fixed-price item in this book',
  'activation refuses a percentage of a percentage (no chains or cycles)'
);
select throws_ok(
  $$update public.cemetery_price_books set status = 'active' where id = 'cfcf2000-0000-0000-0000-000000000001'$$,
  '22023', null, 'a direct UPDATE to active gets the same validation as the function'
);

delete from public.cemetery_price_items
 where price_book_id = 'cfcf2000-0000-0000-0000-000000000001' and code = 'BAD_REF';
select is(
  (select count(*)::int from public.cemetery_price_items where price_book_id = 'cfcf2000-0000-0000-0000-000000000001'),
  8, 'draft items can be deleted'
);

insert into public.cemetery_packages (id, org_id, price_book_id, code, name) values
  ('cfcf3000-0000-0000-0000-000000000001', 'cfcf0000-0000-0000-0000-00000000000a', 'cfcf2000-0000-0000-0000-000000000001', 'STANDARD', 'Standard burial'),
  ('cfcf3000-0000-0000-0000-000000000002', 'cfcf0000-0000-0000-0000-00000000000a', 'cfcf2000-0000-0000-0000-000000000001', 'EMPTY', 'Nothing yet');

select throws_ok(
  $$select public.cemetery_activate_price_book('cfcf2000-0000-0000-0000-000000000001')$$,
  '22023', 'cemetery_package_empty: package EMPTY has no items', 'activation refuses an empty package'
);
delete from public.cemetery_packages where id = 'cfcf3000-0000-0000-0000-000000000002';

insert into public.cemetery_package_items (org_id, package_id, price_item_id, quantity, is_optional)
select 'cfcf0000-0000-0000-0000-00000000000a', 'cfcf3000-0000-0000-0000-000000000001', i.id, 1, i.code = 'TENT'
  from public.cemetery_price_items i
 where i.price_book_id = 'cfcf2000-0000-0000-0000-000000000001' and i.code in ('OPENING', 'PREP', 'SERVICE', 'TENT');

-- ============ quotes: VAT not registered (no settings row) ============
select is(
  (public.cemetery_price_quote('cfcf2000-0000-0000-0000-000000000001',
    '{"items":[{"code":"GRAVE_SINGLE"},{"code":"OPENING"},{"code":"PREP"},{"code":"SERVICE"},{"code":"PENSIONER"}]}') ->> 'gross_total')::numeric,
  12050.00::numeric,
  'quote: 9,500 + 2,300 + 450 + 10% of (2,300 + 450) - 5% of 9,500 = 12,050'
);
select is(
  (public.cemetery_price_quote('cfcf2000-0000-0000-0000-000000000001',
    '{"items":[{"code":"OPENING"},{"code":"PREP"},{"code":"SERVICE"}]}') ->> 'vat_total')::numeric,
  0::numeric,
  'an organisation without pricing settings is treated as not VAT registered'
);
select is(
  (select l ->> 'gross_amount' from jsonb_array_elements(public.cemetery_price_quote('cfcf2000-0000-0000-0000-000000000001',
    '{"items":[{"code":"OPENING"},{"code":"SERVICE"}]}') -> 'lines') l where l ->> 'code' = 'SERVICE')::numeric,
  230.00::numeric,
  'a percentage is taken only from the referenced items that are selected (10% of 2,300)'
);
select is(
  (public.cemetery_price_quote('cfcf2000-0000-0000-0000-000000000001',
    '{"items":[{"code":"TENT","quantity":3}]}') ->> 'gross_total')::numeric,
  2400.00::numeric,
  'fixed lines multiply by quantity'
);
select is(
  (public.cemetery_price_quote('cfcf2000-0000-0000-0000-000000000001',
    '{"items":[{"code":"opening "}]}') -> 'lines' -> 0 ->> 'code'),
  'OPENING',
  'codes in a selection are trimmed and upper-cased'
);

-- packages
select is(
  (public.cemetery_price_quote('cfcf2000-0000-0000-0000-000000000001', '{"packages":[{"code":"STANDARD"}]}') ->> 'gross_total')::numeric,
  3025.00::numeric,
  'a package prices its non-optional lines: 2,300 + 450 + 275'
);
select is(
  (public.cemetery_price_quote('cfcf2000-0000-0000-0000-000000000001',
    '{"packages":[{"code":"STANDARD","optional":["TENT"]}]}') ->> 'gross_total')::numeric,
  3825.00::numeric,
  'a chosen optional line is added (+ 800 tent)'
);
select is(
  (select string_agg(l ->> 'source', ',' order by l ->> 'code') from jsonb_array_elements(
    public.cemetery_price_quote('cfcf2000-0000-0000-0000-000000000001',
      '{"items":[{"code":"GRAVE_SINGLE"}],"packages":[{"code":"STANDARD"}]}') -> 'lines') l),
  'item,package:STANDARD,package:STANDARD,package:STANDARD',
  'each quote line says whether it came from a direct item or a package'
);

-- refusals
select throws_ok(
  $$select public.cemetery_price_quote('cfcf2000-0000-0000-0000-000000000001', '{"items":[{"code":"SERVICE"}]}')$$,
  '22023', 'cemetery_percent_base_missing: SERVICE is a percentage of items that are not selected',
  'a percentage fee with none of its base items selected is refused, not silently zero'
);
select throws_ok(
  $$select public.cemetery_price_quote('cfcf2000-0000-0000-0000-000000000001', '{"items":[{"code":"OPENING"}],"packages":[{"code":"STANDARD"}]}')$$,
  '22023', 'cemetery_duplicate_line: OPENING is selected more than once',
  'an item selected twice (directly and through a package) is refused: no double charge'
);
select throws_ok(
  $$select public.cemetery_price_quote('cfcf2000-0000-0000-0000-000000000001', '{"items":[{"code":"NOPE"}]}')$$,
  'P0002', 'cemetery_price_item_not_found: NOPE', 'an unknown item code is refused'
);
select throws_ok(
  $$select public.cemetery_price_quote('cfcf2000-0000-0000-0000-000000000001', '{"packages":[{"code":"NOPE"}]}')$$,
  'P0002', 'cemetery_package_not_found: NOPE', 'an unknown package code is refused'
);
select throws_ok(
  $$select public.cemetery_price_quote('cfcf2000-0000-0000-0000-000000000001', '{"packages":[{"code":"STANDARD","optional":["GRAVE_SINGLE"]}]}')$$,
  '22023', 'cemetery_package_option_invalid: package STANDARD does not offer GRAVE_SINGLE as an option',
  'only the package''s own optional lines can be chosen'
);
select throws_ok(
  $$select public.cemetery_price_quote('cfcf2000-0000-0000-0000-000000000001', '{"packages":[{"code":"STANDARD","optional":"TENT"}]}')$$,
  '22023', null, 'a package''s optional list must be a list (not silently ignored)'
);
select throws_ok(
  $$select public.cemetery_price_quote('cfcf2000-0000-0000-0000-000000000001', '{"items":[{"code":"TENT","quantity":0}]}')$$,
  '22023', null, 'a zero quantity is refused'
);
select throws_ok(
  $$select public.cemetery_price_quote('cfcf2000-0000-0000-0000-000000000001', '{"items":[{"code":"TENT","quantity":"2"}]}')$$,
  '22023', 'cemetery_invalid_quantity: quantities must be numbers', 'a quantity must be a JSON number'
);
select throws_ok(
  $$select public.cemetery_price_quote('cfcf2000-0000-0000-0000-000000000001', '{"items":[{"code":"OPENING"},{"code":"SERVICE","quantity":2}]}')$$,
  '22023', 'cemetery_invalid_quantity: SERVICE is a percentage and its quantity must be 1', 'a percentage line has quantity 1'
);
select throws_ok(
  $$select public.cemetery_price_quote('cfcf2000-0000-0000-0000-000000000001', '{"items":[]}')$$,
  '22023', 'cemetery_invalid_selection: choose at least one item or package', 'an empty selection is refused'
);
select throws_ok(
  $$select public.cemetery_price_quote('cfcf2000-0000-0000-0000-000000000001', '[]')$$,
  '22023', null, 'a selection must be an object'
);
select throws_ok(
  $$select public.cemetery_price_quote('cfcf2000-0000-0000-0000-000000000001', '{"items":[{"code":"FLAT_DISC"}]}')$$,
  '22023', 'cemetery_quote_negative: the discounts are larger than the charges', 'a quote below zero is refused'
);
select is(
  (public.cemetery_price_quote('cfcf2000-0000-0000-0000-000000000001', '{"items":[{"code":"TENT"}]}') ->> 'price_book_status'),
  'draft',
  'a draft can be previewed, and the quote says it is a draft (later slices must require an active book)'
);

-- ============ VAT ============
insert into public.cemetery_pricing_settings (org_id, vat_registered, vat_rate, prices_include_vat) values
  ('cfcf0000-0000-0000-0000-00000000000a', true, 15, true);

select is(
  (select jsonb_build_array(q ->> 'net_total', q ->> 'vat_total', q ->> 'gross_total')
     from public.cemetery_price_quote('cfcf2000-0000-0000-0000-000000000001',
       '{"items":[{"code":"GRAVE_SINGLE"},{"code":"OPENING"},{"code":"PREP"},{"code":"SERVICE"},{"code":"PENSIONER"}]}') q),
  '["10478.26", "1571.74", "12050.00"]'::jsonb,
  'VAT-inclusive: VAT is extracted per line (1,239.13 + 300.00 + 58.70 + 35.87 - 61.96 = 1,571.74)'
);
select is(
  (select l ->> 'vat_amount' from jsonb_array_elements(public.cemetery_price_quote('cfcf2000-0000-0000-0000-000000000001',
    '{"items":[{"code":"GRAVE_SINGLE"},{"code":"PENSIONER"}]}') -> 'lines') l where l ->> 'code' = 'PENSIONER')::numeric,
  -61.96::numeric,
  'a discount line carries negative VAT, rounded half away from zero (-475 x 15/115 = -61.957)'
);
select is(
  (select l ->> 'vat_amount' from jsonb_array_elements(public.cemetery_price_quote('cfcf2000-0000-0000-0000-000000000001',
    '{"items":[{"code":"DEED_ADMIN"}]}') -> 'lines') l)::numeric,
  0::numeric,
  'an exempt line has no VAT even when the organisation is VAT registered'
);

update public.cemetery_pricing_settings set prices_include_vat = false where org_id = 'cfcf0000-0000-0000-0000-00000000000a';
select is(
  (select jsonb_build_array(q ->> 'net_total', q ->> 'vat_total', q ->> 'gross_total')
     from public.cemetery_price_quote('cfcf2000-0000-0000-0000-000000000001',
       '{"items":[{"code":"GRAVE_SINGLE"},{"code":"OPENING"},{"code":"PREP"},{"code":"SERVICE"},{"code":"PENSIONER"}]}') q),
  '["12050.00", "1807.50", "13857.50"]'::jsonb,
  'VAT-exclusive: 15% is added (12,050 x 0.15 = 1,807.50)'
);

update public.cemetery_pricing_settings set vat_registered = false where org_id = 'cfcf0000-0000-0000-0000-00000000000a';
select is(
  (public.cemetery_price_quote('cfcf2000-0000-0000-0000-000000000001', '{"items":[{"code":"GRAVE_SINGLE"}]}') ->> 'vat_rate')::numeric,
  0::numeric,
  'switching VAT registration off removes VAT from quotes'
);
update public.cemetery_pricing_settings set vat_registered = true, prices_include_vat = true
 where org_id = 'cfcf0000-0000-0000-0000-00000000000a';

select ok(
  exists (select 1 from public.cemetery_price_items i where i.price_book_id = 'cfcf2000-0000-0000-0000-000000000001'),
  'sanity: the draft still has its items'
);

-- ============ activation and the frozen book ============
select is(
  public.cemetery_activate_price_book('cfcf2000-0000-0000-0000-000000000001') ->> 'status',
  'active',
  'a valid draft activates'
);
select isnt(
  (select activated_by from public.cemetery_price_books where id = 'cfcf2000-0000-0000-0000-000000000001'),
  null,
  'activation records who activated the book'
);
select throws_ok(
  $$update public.cemetery_price_items set amount = 1 where price_book_id = 'cfcf2000-0000-0000-0000-000000000001' and code = 'OPENING'$$,
  '22023', null, 'an active book''s items cannot be changed'
);
select throws_ok(
  $$insert into public.cemetery_price_items (org_id, price_book_id, code, name, category, basis, amount) values
    ('cfcf0000-0000-0000-0000-00000000000a', 'cfcf2000-0000-0000-0000-000000000001', 'LATE', 'x', 'other', 'fixed', 1)$$,
  '22023', null, 'no item can be added to an active book'
);
select throws_ok(
  $$delete from public.cemetery_price_items where price_book_id = 'cfcf2000-0000-0000-0000-000000000001' and code = 'TENT'$$,
  '22023', null, 'no item can be deleted from an active book'
);
select throws_ok(
  $$delete from public.cemetery_package_items where package_id = 'cfcf3000-0000-0000-0000-000000000001'$$,
  '22023', null, 'an active book''s package lines cannot be deleted'
);
select throws_ok(
  $$update public.cemetery_price_books set name = 'Renamed' where id = 'cfcf2000-0000-0000-0000-000000000001'$$,
  '22023', null, 'an active book can only be closed or retired'
);
select throws_ok(
  $$update public.cemetery_price_books set valid_to = public.cemetery_today() - 1 where id = 'cfcf2000-0000-0000-0000-000000000001'$$,
  '22023', null, 'an active book cannot be closed in the past'
);
select is(
  (select jsonb_build_array(vat_registered, vat_rate, prices_include_vat) from public.cemetery_price_books
    where id = 'cfcf2000-0000-0000-0000-000000000001'),
  '[true, 15, true]'::jsonb,
  'activation freezes the organisation''s VAT treatment onto the book'
);
update public.cemetery_pricing_settings set prices_include_vat = false, vat_rate = 20
 where org_id = 'cfcf0000-0000-0000-0000-00000000000a';
select is(
  (select jsonb_build_array(q ->> 'vat_total', q ->> 'gross_total')
     from public.cemetery_price_quote('cfcf2000-0000-0000-0000-000000000001',
       '{"items":[{"code":"GRAVE_SINGLE"},{"code":"OPENING"},{"code":"PREP"},{"code":"SERVICE"},{"code":"PENSIONER"}]}') q),
  '["1571.74", "12050.00"]'::jsonb,
  'changing the VAT settings later does not change an active book''s quotes'
);
update public.cemetery_pricing_settings set prices_include_vat = true, vat_rate = 15
 where org_id = 'cfcf0000-0000-0000-0000-00000000000a';
select throws_ok(
  $$update public.cemetery_price_books set vat_rate = 0 where id = 'cfcf2000-0000-0000-0000-000000000001'$$,
  '22023', null, 'an active book''s frozen VAT treatment cannot be edited'
);
select throws_ok(
  $$delete from public.cemetery_price_books where id = 'cfcf2000-0000-0000-0000-000000000001'$$,
  '42501', null, 'price books are never deleted'
);

-- ============ copy, overlap and the date resolver ============
select lives_ok(
  $$select public.cemetery_copy_price_book('cfcf2000-0000-0000-0000-000000000001', '2028 prices', '2027-06-01')$$,
  'an active book can be copied into a new draft'
);
select is(
  (select jsonb_build_array(
            (select count(*) from public.cemetery_price_items i where i.price_book_id = b.id),
            (select count(*) from public.cemetery_packages p where p.price_book_id = b.id),
            (select count(*) from public.cemetery_package_items pi join public.cemetery_packages p on p.id = pi.package_id where p.price_book_id = b.id),
            b.status)
     from public.cemetery_price_books b where b.name = '2028 prices'),
  '[8, 1, 4, "draft"]'::jsonb,
  'the copy has every item, package and package line, as a draft'
);
update public.cemetery_price_items set amount = 2600
 where code = 'OPENING' and price_book_id = (select id from public.cemetery_price_books where name = '2028 prices');
select is(
  (select amount from public.cemetery_price_items where code = 'OPENING' and price_book_id = 'cfcf2000-0000-0000-0000-000000000001'),
  2300.00::numeric,
  'editing the copy does not change the original'
);
select throws_ok(
  $$update public.cemetery_package_items
       set package_id = (select p.id from public.cemetery_packages p join public.cemetery_price_books b on b.id = p.price_book_id
                          where b.name = '2028 prices' and p.code = 'STANDARD'),
           price_item_id = (select i.id from public.cemetery_price_items i join public.cemetery_price_books b on b.id = i.price_book_id
                             where b.name = '2028 prices' and i.code = 'PREP')
     where package_id = 'cfcf3000-0000-0000-0000-000000000001'
       and price_item_id = (select id from public.cemetery_price_items where price_book_id = 'cfcf2000-0000-0000-0000-000000000001' and code = 'PREP')$$,
  '22023', null, 'a line cannot be moved out of an active book''s package into a draft one'
);
select throws_ok(
  $$update public.cemetery_package_items set quantity = 2 where package_id = 'cfcf3000-0000-0000-0000-000000000001'$$,
  '22023', null, 'an active book''s package line quantities cannot change'
);
select is(
  (public.cemetery_price_quote('cfcf2000-0000-0000-0000-000000000001', '{"packages":[{"code":"STANDARD"}]}') ->> 'gross_total')::numeric,
  3025.00::numeric,
  'the active book''s package still prices exactly as before'
);
select throws_ok(
  $$select public.cemetery_activate_price_book((select id from public.cemetery_price_books where name = '2028 prices'))$$,
  '23P01', 'cemetery_price_book_overlap: another active or retired price book of this cemetery covers some of these dates',
  'two active books of one cemetery cannot overlap (the 2027 book is open-ended)'
);
update public.cemetery_price_books set valid_from = '2028-01-01' where name = '2028 prices';
update public.cemetery_price_books set valid_to = '2027-12-31' where id = 'cfcf2000-0000-0000-0000-000000000001';
select throws_ok(
  $$update public.cemetery_price_books set valid_to = '2028-06-30' where id = 'cfcf2000-0000-0000-0000-000000000001'$$,
  '22023', null, 'an active book''s end date cannot move later (no reopening of closed periods)'
);
select throws_ok(
  $$update public.cemetery_price_books set valid_to = null where id = 'cfcf2000-0000-0000-0000-000000000001'$$,
  '22023', null, 'a closed active book cannot be made open-ended again'
);
select lives_ok(
  $$select public.cemetery_activate_price_book((select id from public.cemetery_price_books where name = '2028 prices'))$$,
  'once the 2027 book is closed on 31 Dec, the 2028 book activates'
);
select is(
  public.cemetery_active_price_book('cfcf1000-0000-0000-0000-000000000001', '2027-12-31'),
  'cfcf2000-0000-0000-0000-000000000001'::uuid,
  'the resolver finds the 2027 book on its last day'
);
select is(
  public.cemetery_active_price_book('cfcf1000-0000-0000-0000-000000000001', '2028-01-01'),
  (select id from public.cemetery_price_books where name = '2028 prices'),
  'the resolver finds the 2028 book from 1 Jan 2028'
);
select is(
  public.cemetery_active_price_book('cfcf1000-0000-0000-0000-000000000001', '2026-06-30'),
  null,
  'no book applies before the first one starts'
);
insert into public.cemetery_price_books (id, org_id, cemetery_id, name, valid_from) values
  ('cfcf2000-0000-0000-0000-000000000002', 'cfcf0000-0000-0000-0000-00000000000a', 'cfcf1000-0000-0000-0000-000000000002', 'Second park 2027', '2027-01-01');
insert into public.cemetery_price_items (org_id, price_book_id, code, name, category, amount) values
  ('cfcf0000-0000-0000-0000-00000000000a', 'cfcf2000-0000-0000-0000-000000000002', 'GRAVE_SINGLE', 'Grave', 'grave', 7000);
insert into public.cemetery_price_items (org_id, price_book_id, code, name, category, basis, amount, percent, percent_of, is_discount) values
  ('cfcf0000-0000-0000-0000-00000000000a', 'cfcf2000-0000-0000-0000-000000000002', 'LOYAL', 'Loyalty discount', 'other', 'fixed', 1000, null, null, true),
  ('cfcf0000-0000-0000-0000-00000000000a', 'cfcf2000-0000-0000-0000-000000000002', 'LEVY', 'Levy', 'administration', 'percent', null, 10, '{GRAVE_SINGLE,LOYAL}', false);
select is(
  (public.cemetery_price_quote('cfcf2000-0000-0000-0000-000000000002',
    '{"items":[{"code":"GRAVE_SINGLE"},{"code":"LOYAL"},{"code":"LEVY"}]}') ->> 'gross_total')::numeric,
  6600.00::numeric,
  'a discount named in a percentage base reduces that base: 7,000 - 1,000 + 10% of 6,000'
);
select throws_ok(
  $$select public.cemetery_price_quote('cfcf2000-0000-0000-0000-000000000002',
    '{"items":[{"code":"GRAVE_SINGLE"},{"code":"LOYAL","quantity":8},{"code":"LEVY"}]}')$$,
  '22023', 'cemetery_negative_fee: LEVY would be negative because the discounts in its base are larger than the charges',
  'a fee (not a discount) is never priced below zero'
);
insert into public.cemetery_packages (id, org_id, price_book_id, code, name) values
  ('cfcf3000-0000-0000-0000-000000000009', 'cfcf0000-0000-0000-0000-00000000000a', 'cfcf2000-0000-0000-0000-000000000002', 'BADPKG', 'Bad package');
insert into public.cemetery_package_items (org_id, package_id, price_item_id, quantity)
select 'cfcf0000-0000-0000-0000-00000000000a', 'cfcf3000-0000-0000-0000-000000000009', i.id, case when i.code = 'LEVY' then 2 else 1 end
  from public.cemetery_price_items i where i.price_book_id = 'cfcf2000-0000-0000-0000-000000000002' and i.code in ('LEVY', 'GRAVE_SINGLE');
select throws_ok(
  $$select public.cemetery_activate_price_book('cfcf2000-0000-0000-0000-000000000002')$$,
  '22023', 'cemetery_package_invalid: package BADPKG line LEVY is a percentage and its quantity must be 1',
  'activation refuses a package percentage line with a quantity other than 1'
);
update public.cemetery_package_items set quantity = 1 where package_id = 'cfcf3000-0000-0000-0000-000000000009';
delete from public.cemetery_package_items where package_id = 'cfcf3000-0000-0000-0000-000000000009'
   and price_item_id = (select id from public.cemetery_price_items where price_book_id = 'cfcf2000-0000-0000-0000-000000000002' and code = 'GRAVE_SINGLE');
select throws_ok(
  $$select public.cemetery_activate_price_book('cfcf2000-0000-0000-0000-000000000002')$$,
  '22023', 'cemetery_package_invalid: package BADPKG line LEVY is a percentage of items the package does not include',
  'activation refuses a package that could never be quoted on its own'
);
delete from public.cemetery_packages where id = 'cfcf3000-0000-0000-0000-000000000009';
insert into public.cemetery_price_items (org_id, price_book_id, code, name, category, basis, percent, percent_of) values
  ('cfcf0000-0000-0000-0000-00000000000a', 'cfcf2000-0000-0000-0000-000000000002', 'FEEDISC', 'Fee on a discount', 'other', 'percent', 10, '{LOYAL}');
select throws_ok(
  $$select public.cemetery_activate_price_book('cfcf2000-0000-0000-0000-000000000002')$$,
  '22023', 'cemetery_percent_reference_invalid: FEEDISC is a percentage calculated only from discounts',
  'activation refuses a fee that could only ever be negative'
);
delete from public.cemetery_price_items where price_book_id = 'cfcf2000-0000-0000-0000-000000000002' and code = 'FEEDISC';
insert into public.cemetery_price_items (org_id, price_book_id, code, name, category, basis, percent, percent_of, is_discount) values
  ('cfcf0000-0000-0000-0000-00000000000a', 'cfcf2000-0000-0000-0000-000000000002', 'DISCDISC', 'Discount on a discount', 'other', 'percent', 50, '{LOYAL}', true);
select throws_ok(
  $$select public.cemetery_activate_price_book('cfcf2000-0000-0000-0000-000000000002')$$,
  '22023', 'cemetery_percent_reference_invalid: DISCDISC is a percentage calculated only from discounts',
  'activation refuses a percentage discount taken only from discounts (it would become a charge)'
);
update public.cemetery_price_items set percent_of = '{GRAVE_SINGLE,LOYAL}' where price_book_id = 'cfcf2000-0000-0000-0000-000000000002' and code = 'DISCDISC';
select throws_ok(
  $$select public.cemetery_price_quote('cfcf2000-0000-0000-0000-000000000002', '{"items":[{"code":"GRAVE_SINGLE"},{"code":"LOYAL","quantity":8},{"code":"DISCDISC"}]}')$$,
  '22023', 'cemetery_positive_discount: DISCDISC would add to the price because its base is below zero',
  'a discount line is never priced above zero'
);
delete from public.cemetery_price_items where price_book_id = 'cfcf2000-0000-0000-0000-000000000002' and code = 'DISCDISC';
insert into public.cemetery_packages (id, org_id, price_book_id, code, name) values
  ('cfcf3000-0000-0000-0000-00000000000a', 'cfcf0000-0000-0000-0000-00000000000a', 'cfcf2000-0000-0000-0000-000000000002', 'NEGPKG', 'Discount only');
insert into public.cemetery_package_items (org_id, package_id, price_item_id)
select 'cfcf0000-0000-0000-0000-00000000000a', 'cfcf3000-0000-0000-0000-00000000000a', id from public.cemetery_price_items where price_book_id = 'cfcf2000-0000-0000-0000-000000000002' and code = 'LOYAL';
select throws_ok(
  $$select public.cemetery_activate_price_book('cfcf2000-0000-0000-0000-000000000002')$$,
  '22023', 'cemetery_package_invalid: package NEGPKG cannot be quoted (cemetery_quote_negative)',
  'activation refuses a package whose total would be below zero'
);
delete from public.cemetery_packages where id = 'cfcf3000-0000-0000-0000-00000000000a';
insert into public.cemetery_packages (id, org_id, price_book_id, code, name) values
  ('cfcf3000-0000-0000-0000-00000000000b', 'cfcf0000-0000-0000-0000-00000000000a', 'cfcf2000-0000-0000-0000-000000000002', 'PCTPKG', 'Levy on a discount');
insert into public.cemetery_package_items (org_id, package_id, price_item_id)
select 'cfcf0000-0000-0000-0000-00000000000a', 'cfcf3000-0000-0000-0000-00000000000b', id from public.cemetery_price_items where price_book_id = 'cfcf2000-0000-0000-0000-000000000002' and code in ('LEVY', 'LOYAL');
select throws_ok(
  $$select public.cemetery_activate_price_book('cfcf2000-0000-0000-0000-000000000002')$$,
  '22023', 'cemetery_package_invalid: package PCTPKG cannot be quoted (cemetery_negative_fee)',
  'activation refuses a package whose fee would be taken only from its discount'
);
delete from public.cemetery_packages where id = 'cfcf3000-0000-0000-0000-00000000000b';
select lives_ok(
  $$select public.cemetery_activate_price_book('cfcf2000-0000-0000-0000-000000000002')$$,
  'another cemetery of the same organisation has its own, independent dates'
);
select throws_ok(
  $$select public.cemetery_retire_price_book('cfcf2000-0000-0000-0000-000000000002')$$,
  '22023', 'cemetery_price_book_not_started: this price book has not started; return it to draft instead',
  'a book that has not started is not retired'
);
update public.cemetery_price_books set status = 'draft' where id = 'cfcf2000-0000-0000-0000-000000000002';
select is(
  (select jsonb_build_array(status, vat_rate, activated_at) from public.cemetery_price_books where id = 'cfcf2000-0000-0000-0000-000000000002'),
  '["draft", null, null]'::jsonb,
  'an active book that has not started can return to draft (its frozen VAT and activation are cleared)'
);

-- A book that has started: from today (activation is never backdated).
insert into public.cemetery_price_books (id, org_id, cemetery_id, name, valid_from) values
  ('cfcf2000-0000-0000-0000-000000000003', 'cfcf0000-0000-0000-0000-00000000000a', 'cfcf1000-0000-0000-0000-000000000005', 'Third park now', public.cemetery_today()),
  ('cfcf2000-0000-0000-0000-000000000004', 'cfcf0000-0000-0000-0000-00000000000a', 'cfcf1000-0000-0000-0000-000000000005', 'Third park backdated', public.cemetery_today() - 30),
  ('cfcf2000-0000-0000-0000-000000000005', 'cfcf0000-0000-0000-0000-00000000000a', 'cfcf1000-0000-0000-0000-000000000005', 'Third park same day', public.cemetery_today()),
  ('cfcf2000-0000-0000-0000-000000000006', 'cfcf0000-0000-0000-0000-00000000000a', 'cfcf1000-0000-0000-0000-000000000005', 'Third park tomorrow', public.cemetery_today() + 1);
insert into public.cemetery_price_items (org_id, price_book_id, code, name, category, amount)
select 'cfcf0000-0000-0000-0000-00000000000a', b, 'PREP', 'Preparation', 'preparation', 500
  from unnest(array['cfcf2000-0000-0000-0000-000000000003', 'cfcf2000-0000-0000-0000-000000000004',
                    'cfcf2000-0000-0000-0000-000000000005', 'cfcf2000-0000-0000-0000-000000000006']::uuid[]) as b;
select lives_ok(
  $$select public.cemetery_activate_price_book('cfcf2000-0000-0000-0000-000000000003')$$,
  'a book starting today activates'
);
select throws_ok(
  $$update public.cemetery_price_books set status = 'draft' where id = 'cfcf2000-0000-0000-0000-000000000003'$$,
  '22023', null, 'a book that has started cannot return to draft'
);
select is(
  public.cemetery_retire_price_book('cfcf2000-0000-0000-0000-000000000003') ->> 'status',
  'retired',
  'a started book can be retired'
);
select is(
  (select valid_to from public.cemetery_price_books where id = 'cfcf2000-0000-0000-0000-000000000003'),
  public.cemetery_today(),
  'retiring ends the book today and keeps the dates it covered'
);
select throws_ok(
  $$select public.cemetery_activate_price_book('cfcf2000-0000-0000-0000-000000000004')$$,
  '22023', 'cemetery_price_book_backdated: a price book can only be activated from today onwards',
  'a backdated book cannot be activated (past prices cannot be rewritten)'
);
select throws_ok(
  $$select public.cemetery_activate_price_book('cfcf2000-0000-0000-0000-000000000005')$$,
  '23P01', 'cemetery_price_book_overlap: another active or retired price book of this cemetery covers some of these dates',
  'a retired book still owns its dates: nothing can be activated over them'
);
select lives_ok(
  $$select public.cemetery_activate_price_book('cfcf2000-0000-0000-0000-000000000006')$$,
  'the next book can start the day after the retired one ended'
);
select is(
  public.cemetery_active_price_book('cfcf1000-0000-0000-0000-000000000005', public.cemetery_today()),
  'cfcf2000-0000-0000-0000-000000000003'::uuid,
  'the resolver still finds the retired book for the dates it priced'
);
select throws_ok(
  $$select public.cemetery_activate_price_book('cfcf2000-0000-0000-0000-000000000003')$$,
  '22023', 'cemetery_price_book_not_draft: only a draft price book can be activated', 'retired is terminal'
);
select ok(
  (select count(*) from public.audit_events where entity_type = 'cemetery_package_items') > 0,
  'package-line changes are written to audit_events'
);
select hasnt_column('public', 'cemetery_price_items', 'site_type', 'no stored-but-unenforced site restriction');
select ok(
  (select count(*) from public.audit_events where entity_type = 'cemetery_price_books'
      and entity_id = 'cfcf2000-0000-0000-0000-000000000001') >= 3,
  'price-book changes are written to audit_events'
);

-- ============ roles ============
reset role;
set local role authenticated;
set local "request.jwt.claim.sub" = 'cf000000-0000-0000-0000-000000000002';
select is((select count(*)::int from public.cemetery_price_books), 7, 'an accountant reads the price books');
select is(
  (public.cemetery_price_quote('cfcf2000-0000-0000-0000-000000000001', '{"items":[{"code":"OPENING"}]}') ->> 'gross_total')::numeric,
  2300.00::numeric,
  'an accountant can price a quote'
);
select throws_ok(
  $$insert into public.cemetery_price_books (org_id, cemetery_id, name, valid_from) values
    ('cfcf0000-0000-0000-0000-00000000000a', 'cfcf1000-0000-0000-0000-000000000001', 'By accountant', '2030-01-01')$$,
  '42501', null, 'an accountant cannot create a price book'
);
update public.cemetery_pricing_settings set vat_rate = 0;
select is(
  (select vat_rate from public.cemetery_pricing_settings where org_id = 'cfcf0000-0000-0000-0000-00000000000a'),
  15.00::numeric, 'an accountant cannot change the VAT settings (the update reaches no row)'
);

reset role;
set local role authenticated;
set local "request.jwt.claim.sub" = 'cf000000-0000-0000-0000-000000000003';
select is((select count(*)::int from public.cemetery_price_items), 0, 'an agent sees no pricing');

-- ============ cross-organisation isolation and the module switch ============
reset role;
set local role authenticated;
set local "request.jwt.claim.sub" = 'cf000000-0000-0000-0000-000000000004';
select is((select count(*)::int from public.cemetery_price_books), 0, 'org B sees none of org A''s price books');
select throws_ok(
  $$select public.cemetery_price_quote('cfcf2000-0000-0000-0000-000000000001', '{"items":[{"code":"OPENING"}]}')$$,
  'P0002', 'cemetery_price_book_not_found', 'org B cannot quote from org A''s book'
);
select throws_ok(
  $$insert into public.cemetery_price_books (org_id, cemetery_id, name, valid_from) values
    ('cfcf0000-0000-0000-0000-00000000000a', 'cfcf1000-0000-0000-0000-000000000001', 'Planted', '2030-01-01')$$,
  '42501', null, 'org B cannot create a book in org A'
);
select throws_ok(
  $$insert into public.cemetery_price_books (org_id, cemetery_id, name, valid_from) values
    ('cfcf0000-0000-0000-0000-00000000000b', 'cfcf1000-0000-0000-0000-000000000001', 'Cross-linked', '2030-01-01')$$,
  '23503', null, 'org B cannot attach its book to org A''s cemetery (composite foreign key)'
);

reset role;
set local role authenticated;
set local "request.jwt.claim.sub" = 'cf000000-0000-0000-0000-000000000005';
select throws_ok(
  $$insert into public.cemetery_price_books (org_id, cemetery_id, name, valid_from) values
    ('cfcf0000-0000-0000-0000-00000000000c', 'cfcf1000-0000-0000-0000-000000000004', 'Module off', '2030-01-01')$$,
  '42501', null, 'an organisation with the module off cannot create price books'
);

reset role;
set local role anon;
select throws_ok(
  $$select public.cemetery_price_quote('cfcf2000-0000-0000-0000-000000000001', '{"items":[{"code":"OPENING"}]}')$$,
  '42501', null, 'anonymous callers cannot run quotes'
);

reset role;
select * from finish();
rollback;
