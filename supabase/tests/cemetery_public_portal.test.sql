-- Cemetery public website foundation (migration 200) and rights-holder portal (migration 201): service-role-only
-- public functions, published-data limits, consent, throttles, staff handling, PII-free audit, operations summary,
-- one-time-code sign-in (decoys, attempts, single use), holder-scoped sessions, mock payments that never touch the
-- ledger, revocation, roles and tenant isolation.

begin;
select plan(66);

insert into auth.users (id, email) values
  ('c2000000-0000-0000-0000-000000000001', 'pub-a-manager@test.propertyvault.example'),
  ('c2000000-0000-0000-0000-000000000002', 'pub-a-accountant@test.propertyvault.example'),
  ('c2000000-0000-0000-0000-000000000003', 'pub-b-principal@test.propertyvault.example'),
  ('c2000000-0000-0000-0000-000000000004', 'pub-a-manager2@test.propertyvault.example');
insert into public.organizations (id, legal_name, org_type, status, cemetery_enabled) values
  ('c2c20000-0000-0000-0000-00000000000a', 'Public Test A', 'agency', 'active', true),
  ('c2c20000-0000-0000-0000-00000000000b', 'Public Test B', 'agency', 'active', true);
insert into public.organization_members (org_id, user_id, role, status, joined_at) values
  ('c2c20000-0000-0000-0000-00000000000a', 'c2000000-0000-0000-0000-000000000001', 'manager', 'active', now()),
  ('c2c20000-0000-0000-0000-00000000000a', 'c2000000-0000-0000-0000-000000000002', 'accountant', 'active', now()),
  ('c2c20000-0000-0000-0000-00000000000b', 'c2000000-0000-0000-0000-000000000003', 'principal', 'active', now()),
  ('c2c20000-0000-0000-0000-00000000000a', 'c2000000-0000-0000-0000-000000000004', 'manager', 'active', now());
insert into public.cemeteries (id, org_id, name, city) values
  ('c2c21000-0000-0000-0000-000000000001', 'c2c20000-0000-0000-0000-00000000000a', 'Hillside Park', 'Dundee'),
  ('c2c21000-0000-0000-0000-000000000002', 'c2c20000-0000-0000-0000-00000000000a', 'Unlisted Park', 'Dundee');
insert into public.cemetery_sections (id, org_id, cemetery_id, code, name, sites_per_row) values
  ('c2c22000-0000-0000-0000-000000000001', 'c2c20000-0000-0000-0000-00000000000a', 'c2c21000-0000-0000-0000-000000000001', 'A', 'Section A', 5);
select public.cemetery_generate_sites('c2c22000-0000-0000-0000-000000000001', 4);
insert into public.cemetery_purchasers (id, org_id, full_name, phone_e164, email) values
  ('c2c23000-0000-0000-0000-000000000001', 'c2c20000-0000-0000-0000-00000000000a', 'Holder One', '+27820000001', 'holder.one@example.test'),
  ('c2c23000-0000-0000-0000-000000000002', 'c2c20000-0000-0000-0000-00000000000a', 'Holder Two', '+27820000002', 'holder.two@example.test'),
  ('c2c23000-0000-0000-0000-000000000003', 'c2c20000-0000-0000-0000-00000000000a', 'Holder Three', '+27820000003', null);
insert into public.cemetery_pricing_settings (org_id, vat_registered, vat_rate, prices_include_vat) values
  ('c2c20000-0000-0000-0000-00000000000a', true, 15, true);

create temp table t (k text primary key, v text);
grant all on t to authenticated, service_role, anon;

set local role authenticated;
set local "request.jwt.claim.role" = 'authenticated';
set local "request.jwt.claim.sub" = 'c2000000-0000-0000-0000-000000000001';
insert into public.cemetery_price_books (id, org_id, cemetery_id, name, valid_from) values
  ('c2c24000-0000-0000-0000-000000000001', 'c2c20000-0000-0000-0000-00000000000a', 'c2c21000-0000-0000-0000-000000000001', 'Current', public.cemetery_today());
insert into public.cemetery_price_items (id, org_id, price_book_id, code, name, category, amount) values
  ('c2c24100-0000-0000-0000-000000000001', 'c2c20000-0000-0000-0000-00000000000a', 'c2c24000-0000-0000-0000-000000000001', 'GRAVE', 'Grave rights', 'grave', 10000),
  ('c2c24100-0000-0000-0000-000000000002', 'c2c20000-0000-0000-0000-00000000000a', 'c2c24000-0000-0000-0000-000000000001', 'OPENING', 'Grave opening', 'opening', 2300);
insert into public.cemetery_packages (id, org_id, price_book_id, code, name) values
  ('c2c24200-0000-0000-0000-000000000001', 'c2c20000-0000-0000-0000-00000000000a', 'c2c24000-0000-0000-0000-000000000001', 'STD', 'Standard burial');
insert into public.cemetery_package_items (org_id, package_id, price_item_id) values
  ('c2c20000-0000-0000-0000-00000000000a', 'c2c24200-0000-0000-0000-000000000001', 'c2c24100-0000-0000-0000-000000000001'),
  ('c2c20000-0000-0000-0000-00000000000a', 'c2c24200-0000-0000-0000-000000000001', 'c2c24100-0000-0000-0000-000000000002');
select public.cemetery_activate_price_book('c2c24000-0000-0000-0000-000000000001');
select public.cemetery_record_sale((select id from public.cemetery_sites where reference = 'A-001'),
  'c2c23000-0000-0000-0000-000000000001', 10000, public.cemetery_today() - 10, 1000);
select public.cemetery_record_sale((select id from public.cemetery_sites where reference = 'A-002'),
  'c2c23000-0000-0000-0000-000000000002', 10000, public.cemetery_today() - 10, 1000);
select public.cemetery_record_sale((select id from public.cemetery_sites where reference = 'A-003'),
  'c2c23000-0000-0000-0000-000000000003', 10000, public.cemetery_today() - 10, 1000);
insert into t values ('inv1', public.cemetery_invoice_manual('c2c23000-0000-0000-0000-000000000001',
  '[{"description":"Maintenance","amount":600}]', 'Annual maintenance')::text);
insert into t values ('inv2', public.cemetery_invoice_manual('c2c23000-0000-0000-0000-000000000002',
  '[{"description":"Maintenance","amount":700}]', 'Annual maintenance')::text);

-- ============ settings ============
reset role;
set local role service_role;
set local "request.jwt.claim.role" = 'service_role';
select throws_ok($$select public.cemetery_public_catalogue('000000000000000000000000000000000000')$$,
  'P0002', null, 'an unknown public key is not found');
reset role;
set local role authenticated;
set local "request.jwt.claim.role" = 'authenticated';
set local "request.jwt.claim.sub" = 'c2000000-0000-0000-0000-000000000002';
select throws_ok($$select public.cemetery_save_public_settings('c2c20000-0000-0000-0000-00000000000a', '{"enabled":true}')$$,
  '42501', null, 'an accountant cannot change the website settings');
set local "request.jwt.claim.sub" = 'c2000000-0000-0000-0000-000000000001';
select throws_ok($$select public.cemetery_save_public_settings('c2c20000-0000-0000-0000-00000000000a', '{"enabled":true,"accept_enquiries":true}')$$,
  '23514', null, 'enquiries cannot be accepted without client-approved consent wording');
select throws_ok($$select public.cemetery_save_public_settings('c2c20000-0000-0000-0000-00000000000a', '{"allowed_origins":["http://evil.example"]}')$$,
  '22023', null, 'a website origin must be https');
select throws_ok($$select public.cemetery_save_public_settings('c2c20000-0000-0000-0000-00000000000a',
    '{"published_cemetery_ids":["c2c21000-0000-0000-0000-0000000000ff"]}')$$,
  '22023', null, 'a cemetery of another organisation cannot be published');
select lives_ok($$select public.cemetery_save_public_settings('c2c20000-0000-0000-0000-00000000000a', jsonb_build_object(
    'enabled', true, 'publish_prices', true, 'publish_availability', true, 'accept_enquiries', true,
    'accept_reservation_requests', true, 'published_cemetery_ids', jsonb_build_array('c2c21000-0000-0000-0000-000000000001'),
    'published_package_codes', jsonb_build_array('std'), 'allowed_origins', jsonb_build_array('https://www.example.co.za/'),
    'enquiry_consent_text', 'TEST WORDING: I agree that the cemetery may contact me about this enquiry.',
    'portal_enabled', true, 'mock_payments_enabled', true))$$,
  'a manager publishes the website settings');
insert into t select 'key', public_key from public.cemetery_public_settings where org_id = 'c2c20000-0000-0000-0000-00000000000a';
select is((select allowed_origins || published_package_codes from public.cemetery_public_settings
            where org_id = 'c2c20000-0000-0000-0000-00000000000a'),
  array['https://www.example.co.za', 'STD'], 'origins are normalised and package codes upper-cased');

-- ============ public functions are server-only ============
reset role;
set local role anon;
set local "request.jwt.claim.role" = 'anon';
select throws_ok($$select public.cemetery_public_catalogue((select v from t where k = 'key'))$$,
  '42501', null, 'anon cannot call the catalogue function directly');
reset role;
set local role authenticated;
set local "request.jwt.claim.role" = 'authenticated';
set local "request.jwt.claim.sub" = 'c2000000-0000-0000-0000-000000000001';
select throws_ok($$select public.cemetery_public_submit((select v from t where k = 'key'), 'enquiry', '{}', null)$$,
  '42501', null, 'a signed-in user cannot call the submit function directly');
select throws_ok($$select public.cemetery_portal_start((select v from t where k = 'key'), '+27820000001', 'A-001', null)$$,
  '42501', null, 'a signed-in user cannot start a portal sign-in directly');

-- ============ catalogue ============
reset role;
set local role service_role;
set local "request.jwt.claim.role" = 'service_role';
insert into t select 'cat', public.cemetery_public_catalogue((select v from t where k = 'key'))::text;
select is((select (v::jsonb -> 'cemeteries' -> 0 -> 'packages' -> 0 ->> 'total')::numeric from t where k = 'cat'),
  12300.00, 'the published package is priced from the active price book (10,000 + 2,300)');
select is((select jsonb_array_length(v::jsonb -> 'cemeteries') from t where k = 'cat'), 1,
  'only published cemeteries are listed');
select is((select v::jsonb -> 'cemeteries' -> 0 -> 'sections' -> 0 -> 'available' from t where k = 'cat'), '1'::jsonb,
  'availability is a count per section (4 sites, 3 sold)');
select ok((select v not like '%Holder%' and v not like '%A-001%' and v not like '%+2782%' from t where k = 'cat'),
  'the catalogue contains no names, grave references or contact details');

-- ============ submissions ============
select throws_ok($$select public.cemetery_public_submit((select v from t where k = 'key'), 'enquiry',
    '{"full_name":"Ann Visitor","phone_e164":"+27831234567"}', null)$$,
  '22023', null, 'consent is required');
select throws_ok($$select public.cemetery_public_submit((select v from t where k = 'key'), 'enquiry',
    '{"full_name":"Ann Visitor","phone_e164":"+27831234567","consent":true,"consent_text":"something else entirely here"}', null)$$,
  '22023', null, 'consent must be to the currently published wording');
select is((public.cemetery_public_submit((select v from t where k = 'key'), 'enquiry', jsonb_build_object(
    'full_name', 'Ann Visitor', 'phone_e164', '+27831234567', 'message', 'Prices for a double grave?', 'consent', true,
    'consent_text', 'TEST WORDING: I agree that the cemetery may contact me about this enquiry.'), repeat('a', 64)) ->> 'reference'),
  'ENQ-000001', 'an enquiry is stored and numbered');
select is((public.cemetery_public_submit((select v from t where k = 'key'), 'reservation_request', jsonb_build_object(
    'full_name', 'Ben Family', 'email', 'ben@example.test', 'cemetery_id', 'c2c21000-0000-0000-0000-000000000001',
    'section_code', 'a', 'package_code', 'STD', 'graves_wanted', 2, 'consent', true,
    'consent_text', 'TEST WORDING: I agree that the cemetery may contact me about this enquiry.'), repeat('b', 64)) ->> 'kind'),
  'reservation_request', 'a reservation request is stored');
select is((select count(*)::int from public.cemetery_sites
            where org_id = 'c2c20000-0000-0000-0000-00000000000a' and sale_status = 'reserved'), 0,
  'a reservation request reserves nothing by itself');
select throws_ok($$select public.cemetery_public_submit((select v from t where k = 'key'), 'enquiry', jsonb_build_object(
    'full_name', 'X', 'email', 'x@example.test', 'package_code', 'SECRET', 'consent', true,
    'consent_text', 'TEST WORDING: I agree that the cemetery may contact me about this enquiry.'), null)$$,
  '22023', null, 'an unpublished package cannot be named');
select throws_ok($$select public.cemetery_public_submit((select v from t where k = 'key'), 'enquiry', jsonb_build_object(
    'full_name', 'X', 'email', 'x@example.test', 'cemetery_id', 'c2c21000-0000-0000-0000-000000000002', 'consent', true,
    'consent_text', 'TEST WORDING: I agree that the cemetery may contact me about this enquiry.'), null)$$,
  '22023', null, 'an unpublished cemetery cannot be named');
select public.cemetery_public_submit((select v from t where k = 'key'), 'enquiry', jsonb_build_object(
    'full_name', 'Ben Family', 'email', 'ben@example.test', 'consent', true,
    'consent_text', 'TEST WORDING: I agree that the cemetery may contact me about this enquiry.'), null)
  from generate_series(1, 2);
select throws_ok($$select public.cemetery_public_submit((select v from t where k = 'key'), 'enquiry', jsonb_build_object(
    'full_name', 'Ben Family', 'email', 'BEN@example.test', 'consent', true,
    'consent_text', 'TEST WORDING: I agree that the cemetery may contact me about this enquiry.'), null)$$,
  '53400', null, 'a fourth request from the same contact in a day is throttled');

-- ============ staff handling, isolation, audit ============
reset role;
set local role authenticated;
set local "request.jwt.claim.role" = 'authenticated';
set local "request.jwt.claim.sub" = 'c2000000-0000-0000-0000-000000000003';
select is((select count(*)::int from public.cemetery_public_enquiries), 0, 'another organisation sees none of the enquiries');
select throws_ok($$select public.cemetery_handle_enquiry((select id from public.cemetery_public_enquiries limit 1), 'spam')$$,
  'P0002', null, 'and cannot handle them (not visible to it)');
reset role;
select throws_ok($$select public.cemetery_handle_enquiry((select id from public.cemetery_public_enquiries where org_id = 'c2c20000-0000-0000-0000-00000000000a' and reference = 'ENQ-000001'), 'spam')$$,
  '42501', null, 'without the role in that organisation handling is refused');
set local role authenticated;
set local "request.jwt.claim.sub" = 'c2000000-0000-0000-0000-000000000002';
select is((select count(*)::int from public.cemetery_public_enquiries), 4, 'staff of the organisation can read its enquiries');
set local "request.jwt.claim.sub" = 'c2000000-0000-0000-0000-000000000001';
select throws_ok($$select public.cemetery_handle_enquiry((select id from public.cemetery_public_enquiries where org_id = 'c2c20000-0000-0000-0000-00000000000a' and reference = 'ENQ-000001'), 'converted')$$,
  '22023', null, 'converting needs the rights holder it became');
select is((public.cemetery_handle_enquiry((select id from public.cemetery_public_enquiries where org_id = 'c2c20000-0000-0000-0000-00000000000a' and reference = 'ENQ-000001'), 'converted',
    'Called back; sale recorded', 'c2c23000-0000-0000-0000-000000000001')).status, 'converted', 'a manager converts an enquiry');
select throws_ok($$select public.cemetery_handle_enquiry((select id from public.cemetery_public_enquiries where org_id = 'c2c20000-0000-0000-0000-00000000000a' and reference = 'ENQ-000001'), 'closed')$$,
  '22023', null, 'a finished enquiry cannot be reopened');
select throws_ok($$update public.cemetery_public_enquiries set consent_text = 'rewritten' where org_id = 'c2c20000-0000-0000-0000-00000000000a' and reference = 'ENQ-000002'$$,
  '42501', null, 'staff cannot rewrite an enquiry directly');
reset role;
select throws_ok($$update public.cemetery_public_enquiries set consent_text = 'rewritten' where org_id = 'c2c20000-0000-0000-0000-00000000000a' and reference = 'ENQ-000002'$$,
  '42501', null, 'the consent record is immutable even for the database owner');
select is((select count(*)::int from public.audit_events where entity_type = 'cemetery_public_enquiries'
            and (coalesce(after::text, '') || coalesce(before::text, '')) ~* '(ann visitor|ben@|\+2783)'), 0,
  'enquiry audit rows carry no personal details');
set local role authenticated;
set local "request.jwt.claim.sub" = 'c2000000-0000-0000-0000-000000000001';
select is(public.cemetery_anonymise_enquiries('c2c20000-0000-0000-0000-00000000000a'), 0,
  'with no retention period chosen nothing is anonymised');

-- ============ operations summary ============
set local "request.jwt.claim.sub" = 'c2000000-0000-0000-0000-000000000002';
select is((select jsonb_build_array(s -> 'reservation_requests_new', s -> 'enquiries_new', s -> 'available_sites')
             from public.cemetery_operations_summary('c2c20000-0000-0000-0000-00000000000a') s),
  '[1, 2, 1]'::jsonb, 'the operations summary counts new requests and available graves');
set local "request.jwt.claim.sub" = 'c2000000-0000-0000-0000-000000000003';
select throws_ok($$select public.cemetery_operations_summary('c2c20000-0000-0000-0000-00000000000a')$$,
  '42501', null, 'another organisation cannot read the operations summary');

-- ============ portal sign-in ============
reset role;
set local role service_role;
set local "request.jwt.claim.role" = 'service_role';
insert into t select 'decoy', public.cemetery_portal_start((select v from t where k = 'key'), '+27820000001', 'Z-999', repeat('c', 64))::text;
select ok((select v::jsonb -> 'delivery' = 'null'::jsonb and v::jsonb ? 'challenge_id' from t where k = 'decoy'),
  'an unknown grave gets the same answer and a decoy challenge, but no code is sent');
insert into t select 'real', public.cemetery_portal_start((select v from t where k = 'key'), '+27820000001', 'a-001', repeat('c', 64))::text;
select is((select jsonb_build_array(v::jsonb -> 'delivery' ->> 'channel', v::jsonb -> 'delivery' ->> 'address') from t where k = 'real'),
  '["sms", "+27820000001"]'::jsonb, 'a matching holder and grave sends a code to the recorded number');
insert into t select 'other', public.cemetery_portal_start((select v from t where k = 'key'), '+27820000001', 'A-002', repeat('c', 64))::text;
select ok((select v::jsonb -> 'delivery' = 'null'::jsonb from t where k = 'other'),
  'naming someone else''s grave does not send a code');
select throws_ok($$select public.cemetery_portal_start((select v from t where k = 'key'), '+27820000001', 'A-001', null)$$,
  '53400', null, 'a fourth sign-in request for the same contact within 15 minutes is throttled');
select ok((select code_hash like '$2%' and code_hash <> (select v::jsonb -> 'delivery' ->> 'code' from t where k = 'real')
             from public.cemetery_portal_challenges where id = (select (v::jsonb ->> 'challenge_id')::uuid from t where k = 'real')),
  'the code is stored only as a bcrypt hash');
select is((public.cemetery_portal_verify((select v from t where k = 'key'), (select (v::jsonb ->> 'challenge_id')::uuid from t where k = 'decoy'), '123456') ->> 'ok'),
  'false', 'a decoy challenge never verifies');
select is((public.cemetery_portal_verify((select v from t where k = 'key'), (select (v::jsonb ->> 'challenge_id')::uuid from t where k = 'real'),
    case when (select v::jsonb -> 'delivery' ->> 'code' from t where k = 'real') = '000000' then '000001' else '000000' end) ->> 'ok'),
  'false', 'a wrong code is refused');
select is((select attempts from public.cemetery_portal_challenges where id = (select (v::jsonb ->> 'challenge_id')::uuid from t where k = 'real')),
  1, 'and the attempt is counted');
insert into t select 'sess', public.cemetery_portal_verify((select v from t where k = 'key'),
  (select (v::jsonb ->> 'challenge_id')::uuid from t where k = 'real'), (select v::jsonb -> 'delivery' ->> 'code' from t where k = 'real'))::text;
select ok((select (v::jsonb ->> 'ok')::boolean and length(v::jsonb ->> 'token') = 64 from t where k = 'sess'),
  'the right code opens a session with a 256-bit token');
select ok((select token_hash <> (select v::jsonb ->> 'token' from t where k = 'sess') from public.cemetery_portal_sessions
            where purchaser_id = 'c2c23000-0000-0000-0000-000000000001'),
  'only the token''s hash is stored');
select is((public.cemetery_portal_verify((select v from t where k = 'key'), (select (v::jsonb ->> 'challenge_id')::uuid from t where k = 'real'),
    (select v::jsonb -> 'delivery' ->> 'code' from t where k = 'real')) ->> 'ok'), 'false', 'a code works only once');

insert into t select 'lock', public.cemetery_portal_start((select v from t where k = 'key'), 'Holder.One@example.test', 'A-001', null)::text;
select public.cemetery_portal_verify((select v from t where k = 'key'), (select (v::jsonb ->> 'challenge_id')::uuid from t where k = 'lock'),
  case when (select v::jsonb -> 'delivery' ->> 'code' from t where k = 'lock') = '999999' then '999998' else '999999' end)
  from generate_series(1, 5);
select is((public.cemetery_portal_verify((select v from t where k = 'key'), (select (v::jsonb ->> 'challenge_id')::uuid from t where k = 'lock'),
    (select v::jsonb -> 'delivery' ->> 'code' from t where k = 'lock')) ->> 'ok'), 'false',
  'after five wrong attempts even the right code is refused');

-- ============ holder's own records ============
insert into t select 'ov', public.cemetery_portal_overview((select v from t where k = 'key'), (select v::jsonb ->> 'token' from t where k = 'sess'))::text;
select is((select jsonb_build_array(v::jsonb -> 'holder' ->> 'full_name', v::jsonb -> 'holder' ->> 'phone',
                                    v::jsonb -> 'graves' -> 0 ->> 'site_reference', jsonb_array_length(v::jsonb -> 'graves'))
             from t where k = 'ov'),
  '["Holder One", "•••• 0001", "A-001", 1]'::jsonb, 'the holder sees their own grave, with contact details masked');
select ok((select v not like '%Holder Two%' and v not like '%A-002%' and (v::jsonb -> 'invoices' -> 0 ->> 'total')::numeric = 600
             and v::jsonb -> 'burials' = 'null'::jsonb from t where k = 'ov'),
  'only their own invoice; nobody else''s records; burials hidden until the organisation allows them');
select throws_ok($$select public.cemetery_portal_overview((select v from t where k = 'key'), repeat('f', 64))$$,
  '28000', null, 'an unknown token is refused');

-- ============ mock payments ============
insert into t select 'pay', public.cemetery_portal_mock_pay((select v from t where k = 'key'), (select v::jsonb ->> 'token' from t where k = 'sess'),
  (select v::uuid from t where k = 'inv1'), 'mock_succeeded')::text;
select is((select jsonb_build_array(v::jsonb -> 'is_mock', v::jsonb -> 'balance_changed', (v::jsonb ->> 'reference') ~ '^TEST-') from t where k = 'pay'),
  '[true, false, true]'::jsonb, 'a test payment is labelled as a test and says the balance did not change');
select is((select jsonb_build_array(outstanding, (select count(*) from public.cemetery_ledger_payments
                                                    where purchaser_id = 'c2c23000-0000-0000-0000-000000000001'))
             from public.cemetery_invoice_balances where invoice_id = (select v::uuid from t where k = 'inv1')),
  '[600.00, 0]'::jsonb, 'the invoice is still fully outstanding and no ledger payment exists');
select throws_ok($$select public.cemetery_portal_mock_pay((select v from t where k = 'key'), (select v::jsonb ->> 'token' from t where k = 'sess'),
    (select v::uuid from t where k = 'inv2'), 'mock_succeeded')$$,
  'P0002', null, 'a holder cannot pay (even in test mode) another holder''s invoice');

-- ============ sign-out and revocation ============
select public.cemetery_portal_logout((select v from t where k = 'key'), (select v::jsonb ->> 'token' from t where k = 'sess'));
select throws_ok($$select public.cemetery_portal_overview((select v from t where k = 'key'), (select v::jsonb ->> 'token' from t where k = 'sess'))$$,
  '28000', null, 'a signed-out session is dead');
insert into t select 'c3', public.cemetery_portal_start((select v from t where k = 'key'), 'holder.one@example.test', 'A-001', null)::text;
insert into t select 's3', public.cemetery_portal_verify((select v from t where k = 'key'), (select (v::jsonb ->> 'challenge_id')::uuid from t where k = 'c3'),
  (select v::jsonb -> 'delivery' ->> 'code' from t where k = 'c3'))::text;
reset role;
set local role authenticated;
set local "request.jwt.claim.role" = 'authenticated';
set local "request.jwt.claim.sub" = 'c2000000-0000-0000-0000-000000000001';
select is(public.cemetery_portal_revoke_sessions('c2c23000-0000-0000-0000-000000000001'), 1, 'a manager signs a holder out everywhere');
select throws_ok($$select token_hash from public.cemetery_portal_sessions$$, '42501', null,
  'staff cannot read session token hashes');
select public.cemetery_save_public_settings('c2c20000-0000-0000-0000-00000000000a', jsonb_build_object('enabled', true));
reset role;
set local role service_role;
set local "request.jwt.claim.role" = 'service_role';
select throws_ok($$select public.cemetery_portal_overview((select v from t where k = 'key'), (select v::jsonb ->> 'token' from t where k = 's3'))$$,
  'P0002', null, 'with the portal switched off nothing is served');

-- ============ verifier round 1 regressions ============
reset role;
set local role authenticated;
set local "request.jwt.claim.role" = 'authenticated';
set local "request.jwt.claim.sub" = 'c2000000-0000-0000-0000-000000000001';
select public.cemetery_save_public_settings('c2c20000-0000-0000-0000-00000000000a', jsonb_build_object(
  'enabled', true, 'portal_enabled', true, 'enquiry_retention_days', 30));
reset role;
set local role service_role;
set local "request.jwt.claim.role" = 'service_role';
-- A code already sent stops working when staff sign the holder out.
insert into t select 'r2', public.cemetery_portal_start((select v from t where k = 'key'), '+27820000002', 'A-002', null)::text;
reset role;
set local role authenticated;
set local "request.jwt.claim.role" = 'authenticated';
set local "request.jwt.claim.sub" = 'c2000000-0000-0000-0000-000000000001';
select public.cemetery_portal_revoke_sessions('c2c23000-0000-0000-0000-000000000002');
reset role;
set local role service_role;
set local "request.jwt.claim.role" = 'service_role';
select is((public.cemetery_portal_verify((select v from t where k = 'key'), (select (v::jsonb ->> 'challenge_id')::uuid from t where k = 'r2'),
    (select v::jsonb -> 'delivery' ->> 'code' from t where k = 'r2')) ->> 'ok'), 'false',
  'signing a holder out also cancels a code that was already sent');

-- Rights transferred (two managers): the CURRENT holder signs in, the former holder no longer can.
reset role;
set local role authenticated;
set local "request.jwt.claim.role" = 'authenticated';
set local "request.jwt.claim.sub" = 'c2000000-0000-0000-0000-000000000001';
select public.cemetery_request_transfer((select id from public.cemetery_sales where site_id = (select id from public.cemetery_sites where reference = 'A-002')),
  'c2c23000-0000-0000-0000-000000000001', 'gift', null, null);
set local "request.jwt.claim.sub" = 'c2000000-0000-0000-0000-000000000004';
select public.cemetery_decide_transfer((select id from public.cemetery_rights_transfers where status = 'requested'), true, 'approved (test)');
reset role;
set local role service_role;
set local "request.jwt.claim.role" = 'service_role';
select ok((public.cemetery_portal_start((select v from t where k = 'key'), '+27820000002', 'A-002', null) -> 'delivery') = 'null'::jsonb,
  'after a transfer the former holder gets no code for that grave');
insert into t select 'tr', public.cemetery_portal_start((select v from t where k = 'key'), 'holder.one@example.test', 'A-002', null)::text;
select ok((select v::jsonb -> 'delivery' <> 'null'::jsonb from t where k = 'tr'), 'the new holder signs in with the transferred grave');
insert into t select 'trs', public.cemetery_portal_verify((select v from t where k = 'key'), (select (v::jsonb ->> 'challenge_id')::uuid from t where k = 'tr'),
  (select v::jsonb -> 'delivery' ->> 'code' from t where k = 'tr'))::text;
select is((select jsonb_agg(g ->> 'site_reference' order by g ->> 'site_reference')
             from jsonb_array_elements(public.cemetery_portal_overview((select v from t where k = 'key'), (select v::jsonb ->> 'token' from t where k = 'trs')) -> 'graves') g),
  '["A-001", "A-002"]'::jsonb, 'and sees both graves they now hold');

-- Per-holder lockout: after 10 wrong codes in a day no further code is sent.
reset role;
insert into public.cemetery_portal_challenges (org_id, purchaser_id, channel, code_hash, contact_hash, attempts, expires_at)
select 'c2c20000-0000-0000-0000-00000000000a', 'c2c23000-0000-0000-0000-000000000003', 'sms', 'x', repeat('d', 64), 5, now() + interval '10 minutes'
  from generate_series(1, 2);
set local role service_role;
set local "request.jwt.claim.role" = 'service_role';
select ok((public.cemetery_portal_start((select v from t where k = 'key'), '+27820000003', 'A-003', null) -> 'delivery') = 'null'::jsonb,
  'a holder with 10 wrong codes in a day gets no new code (same answer as no match)');
reset role;
set local role authenticated;
set local "request.jwt.claim.role" = 'authenticated';
set local "request.jwt.claim.sub" = 'c2000000-0000-0000-0000-000000000001';
select public.cemetery_portal_revoke_sessions('c2c23000-0000-0000-0000-000000000003');
reset role;
set local role service_role;
set local "request.jwt.claim.role" = 'service_role';
select ok((public.cemetery_portal_start((select v from t where k = 'key'), '+27820000003', 'A-003', null) -> 'delivery') <> 'null'::jsonb,
  'staff signing the holder out lifts the lockout');

-- Anonymisation removes staff notes too, and personal details can never be written back.
reset role;
set local role authenticated;
set local "request.jwt.claim.role" = 'authenticated';
set local "request.jwt.claim.sub" = 'c2000000-0000-0000-0000-000000000001';
select public.cemetery_handle_enquiry((select id from public.cemetery_public_enquiries where org_id = 'c2c20000-0000-0000-0000-00000000000a' and reference = 'ENQ-000002'),
  'closed', 'Called Ben on +27831112222');
reset role;
alter table public.cemetery_public_enquiries disable trigger cemetery_public_enquiries_guard;
update public.cemetery_public_enquiries set created_at = now() - interval '40 days' where org_id = 'c2c20000-0000-0000-0000-00000000000a';
alter table public.cemetery_public_enquiries enable trigger cemetery_public_enquiries_guard;
set local role authenticated;
set local "request.jwt.claim.sub" = 'c2000000-0000-0000-0000-000000000001';
select is(public.cemetery_anonymise_enquiries('c2c20000-0000-0000-0000-00000000000a'), 4,
  'after the retention period every enquiry is anonymised, handled or not');
select is((select count(*)::int from public.cemetery_public_enquiries where org_id = 'c2c20000-0000-0000-0000-00000000000a'
            and (staff_note is not null or phone_e164 is not null or email is not null or message is not null)), 0,
  'names, contact details, messages and staff notes are gone');
reset role;
select throws_ok($$update public.cemetery_public_enquiries set full_name = 'Ben Restored', phone_e164 = '+27831112222'
    where org_id = 'c2c20000-0000-0000-0000-00000000000a' and reference = 'ENQ-000002'$$,
  '42501', null, 'personal details cannot be written back after anonymisation, even by the database owner');

select * from finish();
rollback;
