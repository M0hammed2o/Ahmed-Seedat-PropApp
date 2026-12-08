-- Cemetery customers, families, consent and rights transfers (migration 192): isolation, roles, the consent ledger,
-- the current-holder rule and four-eyes transfer approval.

begin;
select plan(34);

insert into auth.users (id, email) values
  ('c1000000-0000-0000-0000-000000000001', 'cust-a-manager@test.propertyvault.example'),
  ('c1000000-0000-0000-0000-000000000002', 'cust-a-principal@test.propertyvault.example'),
  ('c1000000-0000-0000-0000-000000000003', 'cust-a-accountant@test.propertyvault.example'),
  ('c1000000-0000-0000-0000-000000000004', 'cust-b-principal@test.propertyvault.example');

insert into public.organizations (id, legal_name, org_type, status, cemetery_enabled) values
  ('c1c10000-0000-0000-0000-00000000000a', 'Customers Test A', 'agency', 'active', true),
  ('c1c10000-0000-0000-0000-00000000000b', 'Customers Test B', 'agency', 'active', true);
insert into public.organization_members (org_id, user_id, role, status, joined_at) values
  ('c1c10000-0000-0000-0000-00000000000a', 'c1000000-0000-0000-0000-000000000001', 'manager', 'active', now()),
  ('c1c10000-0000-0000-0000-00000000000a', 'c1000000-0000-0000-0000-000000000002', 'principal', 'active', now()),
  ('c1c10000-0000-0000-0000-00000000000a', 'c1000000-0000-0000-0000-000000000003', 'accountant', 'active', now()),
  ('c1c10000-0000-0000-0000-00000000000b', 'c1000000-0000-0000-0000-000000000004', 'principal', 'active', now());

insert into public.cemeteries (id, org_id, name) values
  ('c1c11000-0000-0000-0000-000000000001', 'c1c10000-0000-0000-0000-00000000000a', 'Park A');
insert into public.cemetery_sections (id, org_id, cemetery_id, code, name, sites_per_row) values
  ('c1c12000-0000-0000-0000-000000000001', 'c1c10000-0000-0000-0000-00000000000a', 'c1c11000-0000-0000-0000-000000000001', 'A', 'Section A', 5);
insert into public.cemetery_purchasers (id, org_id, full_name, phone_e164, preferred_language) values
  ('c1c13000-0000-0000-0000-000000000001', 'c1c10000-0000-0000-0000-00000000000a', 'Holder One', '+27821234567', 'zu'),
  ('c1c13000-0000-0000-0000-000000000002', 'c1c10000-0000-0000-0000-00000000000a', 'Heir Two', null, 'en'),
  ('c1c13000-0000-0000-0000-000000000003', 'c1c10000-0000-0000-0000-00000000000a', 'Third Person', null, 'en');
select public.cemetery_generate_sites('c1c12000-0000-0000-0000-000000000001', 3, 5000);

-- ============ holder contact fields ============
select throws_ok(
  $$update public.cemetery_purchasers set phone_e164 = '0821234567' where id = 'c1c13000-0000-0000-0000-000000000001'$$,
  '23514', null, 'messaging numbers must be in international (E.164) form'
);
select throws_ok(
  $$update public.cemetery_purchasers set preferred_language = 'fr' where id = 'c1c13000-0000-0000-0000-000000000001'$$,
  '23503', null, 'only registered languages are offered (migration 206 registry: English and isiZulu by default)'
);

-- ============ a sale starts with the purchaser as holder ============
set local role authenticated;
set local "request.jwt.claim.sub" = 'c1000000-0000-0000-0000-000000000001';
select lives_ok(
  $$select public.cemetery_record_sale((select id from public.cemetery_sites where reference = 'A-001'),
                                       'c1c13000-0000-0000-0000-000000000001', 5000, public.cemetery_today() - 10)$$,
  'a manager records a sale'
);
select is(
  (select holder_purchaser_id from public.cemetery_sales where site_id = (select id from public.cemetery_sites where reference = 'A-001')),
  'c1c13000-0000-0000-0000-000000000001'::uuid,
  'the purchaser is the first rights holder'
);
select throws_ok(
  $$update public.cemetery_sales set holder_purchaser_id = 'c1c13000-0000-0000-0000-000000000003'
     where site_id = (select id from public.cemetery_sites where reference = 'A-001')$$,
  '22023', 'cemetery_holder_requires_transfer: the rights holder changes only through an approved transfer',
  'the holder cannot be changed by a direct update'
);

-- ============ family members and beneficiaries ============
insert into public.cemetery_people (id, org_id, purchaser_id, full_name, relationship, roles, phone_e164) values
  ('c1c14000-0000-0000-0000-000000000001', 'c1c10000-0000-0000-0000-00000000000a', 'c1c13000-0000-0000-0000-000000000001', 'Daughter', 'daughter', '{beneficiary,next_of_kin}', '+27831112222');
select is(
  (select roles from public.cemetery_people where id = 'c1c14000-0000-0000-0000-000000000001'),
  '{beneficiary,next_of_kin}'::text[],
  'a family member can carry several roles'
);
select throws_ok(
  $$insert into public.cemetery_people (org_id, purchaser_id, full_name, roles) values
    ('c1c10000-0000-0000-0000-00000000000a', 'c1c13000-0000-0000-0000-000000000001', 'X', '{owner}')$$,
  '23514', null, 'unknown roles are refused'
);
select throws_ok(
  $$update public.cemetery_people set purchaser_id = 'c1c13000-0000-0000-0000-000000000002' where id = 'c1c14000-0000-0000-0000-000000000001'$$,
  '22023', null, 'a family member cannot move to another holder'
);
select throws_ok(
  $$delete from public.cemetery_people where id = 'c1c14000-0000-0000-0000-000000000001'$$,
  '42501', null, 'family members are archived, never deleted'
);

-- ============ consent ledger ============
select is(public.cemetery_has_consent('c1c13000-0000-0000-0000-000000000001', null, 'sms', 'reminders'), false,
  'no consent row means no consent');
insert into public.cemetery_consents (org_id, purchaser_id, channel, purpose, granted, source, evidence) values
  ('c1c10000-0000-0000-0000-00000000000a', 'c1c13000-0000-0000-0000-000000000001', 'sms', 'reminders', true, 'paper_form', 'Form 12, signed');
select is(public.cemetery_has_consent('c1c13000-0000-0000-0000-000000000001', null, 'sms', 'reminders'), true,
  'a recorded grant gives consent');
select is(public.cemetery_has_consent('c1c13000-0000-0000-0000-000000000001', null, 'sms', 'marketing'), false,
  'consent is per purpose');
select is(public.cemetery_has_consent('c1c13000-0000-0000-0000-000000000001', null, 'whatsapp', 'reminders'), false,
  'consent is per channel');
insert into public.cemetery_consents (org_id, purchaser_id, channel, purpose, granted, source, recorded_at) values
  ('c1c10000-0000-0000-0000-00000000000a', 'c1c13000-0000-0000-0000-000000000001', 'sms', 'reminders', false, 'opt_out_keyword', now() + interval '1 second');
select is(public.cemetery_has_consent('c1c13000-0000-0000-0000-000000000001', null, 'sms', 'reminders'), false,
  'the latest decision wins (an opt-out withdraws consent)');
select is(
  (select granted from public.cemetery_consent_current where purchaser_id = 'c1c13000-0000-0000-0000-000000000001' and channel = 'sms' and purpose = 'reminders'),
  false, 'the current-consent view shows the latest decision'
);
insert into public.cemetery_consents (org_id, purchaser_id, channel, purpose, granted, source, recorded_at, recorded_by) values
  ('c1c10000-0000-0000-0000-00000000000a', 'c1c13000-0000-0000-0000-000000000001', 'sms', 'marketing', true, 'staff', '2999-01-01', 'c1000000-0000-0000-0000-000000000002');
insert into public.cemetery_consents (org_id, purchaser_id, channel, purpose, granted, source) values
  ('c1c10000-0000-0000-0000-00000000000a', 'c1c13000-0000-0000-0000-000000000001', 'sms', 'marketing', false, 'opt_out_keyword');
select is(public.cemetery_has_consent('c1c13000-0000-0000-0000-000000000001', null, 'sms', 'marketing'), false,
  'a grant with a client-supplied future date cannot outrank a later opt-out');
select is(
  (select jsonb_build_array(recorded_at < now() + interval '1 minute', recorded_by) from public.cemetery_consents where purpose = 'marketing' and granted),
  jsonb_build_array(true, 'c1000000-0000-0000-0000-000000000001'::uuid),
  'who recorded a decision and when are set by the server'
);
select throws_ok(
  $$update public.cemetery_consents set granted = true where purchaser_id = 'c1c13000-0000-0000-0000-000000000001'$$,
  '42501', null, 'consent records cannot be edited (no update privilege)'
);
select throws_ok(
  $$insert into public.cemetery_consents (org_id, purchaser_id, person_id, channel, purpose, granted, source) values
    ('c1c10000-0000-0000-0000-00000000000a', 'c1c13000-0000-0000-0000-000000000001', 'c1c14000-0000-0000-0000-000000000001', 'sms', 'reminders', true, 'staff')$$,
  '23514', null, 'a consent row belongs to exactly one holder or person'
);

-- ============ transfers ============
select throws_ok(
  $$select public.cemetery_request_transfer((select id from public.cemetery_sales where purchaser_id = 'c1c13000-0000-0000-0000-000000000001'),
                                            'c1c13000-0000-0000-0000-000000000002', 'inheritance', public.cemetery_today() + 3)$$,
  '22023', 'cemetery_future_date: a transfer can only be recorded once it has happened', 'a transfer cannot be dated in the future'
);
select lives_ok(
  $$select public.cemetery_request_transfer((select id from public.cemetery_sales where purchaser_id = 'c1c13000-0000-0000-0000-000000000001'),
                                            'c1c13000-0000-0000-0000-000000000002', 'inheritance', public.cemetery_today(), 'Estate letter seen')$$,
  'a manager requests a transfer to the heir'
);
select throws_ok(
  $$select public.cemetery_request_transfer((select id from public.cemetery_sales where purchaser_id = 'c1c13000-0000-0000-0000-000000000001'),
                                            'c1c13000-0000-0000-0000-000000000003', 'gift')$$,
  '22023', 'cemetery_transfer_already_open: this grave already has a transfer waiting for a decision',
  'only one open transfer per grave'
);
select throws_ok(
  $$select public.cemetery_decide_transfer((select id from public.cemetery_rights_transfers where status = 'requested'), true)$$,
  '22023', 'cemetery_transfer_four_eyes: a transfer must be approved by someone other than the person who requested it',
  'the requester cannot approve their own transfer'
);
select throws_ok(
  $$insert into public.cemetery_rights_transfers (org_id, sale_id, from_purchaser_id, to_purchaser_id, reason, effective_date)
    select org_id, id, purchaser_id, 'c1c13000-0000-0000-0000-000000000003', 'gift', public.cemetery_today() from public.cemetery_sales limit 1$$,
  '42501', null, 'transfers cannot be inserted directly (only through the functions)'
);

-- the accountant can see but not decide
reset role;
set local role authenticated;
set local "request.jwt.claim.sub" = 'c1000000-0000-0000-0000-000000000003';
select is((select count(*)::int from public.cemetery_rights_transfers), 1, 'an accountant sees transfers');
select throws_ok(
  $$select public.cemetery_decide_transfer((select id from public.cemetery_rights_transfers where status = 'requested'), true)$$,
  'P0002', null, 'an accountant cannot decide a transfer'
);

-- a second manager-level user approves
reset role;
set local role authenticated;
set local "request.jwt.claim.sub" = 'c1000000-0000-0000-0000-000000000002';
select is(
  public.cemetery_decide_transfer((select id from public.cemetery_rights_transfers where status = 'requested'), true, 'Approved') ->> 'status',
  'approved', 'another manager-level user approves the transfer'
);
select is(
  (select holder_purchaser_id from public.cemetery_sales where purchaser_id = 'c1c13000-0000-0000-0000-000000000001'),
  'c1c13000-0000-0000-0000-000000000002'::uuid,
  'the heir is now the rights holder; the original purchaser stays on the sale'
);
select is(
  (select count(*)::int from public.cemetery_site_events where event_type = 'rights_transferred'),
  1, 'the transfer is written to the site history'
);
reset role;
select throws_ok(
  $$select set_config('cemetery.transfer_id', (select id::text from public.cemetery_rights_transfers limit 1), true);
    update public.cemetery_sales set holder_purchaser_id = 'c1c13000-0000-0000-0000-000000000003'
     where purchaser_id = 'c1c13000-0000-0000-0000-000000000001'$$,
  '22023', null, 'a forged or reused transfer setting cannot move the holder (even for the service role)'
);
set local role authenticated;
set local "request.jwt.claim.sub" = 'c1000000-0000-0000-0000-000000000002';
select throws_ok(
  $$select public.cemetery_decide_transfer((select id from public.cemetery_rights_transfers limit 1), false)$$,
  '22023', 'cemetery_transfer_decided: this transfer has already been decided', 'a decided transfer is final'
);

-- ============ isolation ============
reset role;
set local role authenticated;
set local "request.jwt.claim.sub" = 'c1000000-0000-0000-0000-000000000004';
select is(
  (select count(*)::int from public.cemetery_people) + (select count(*)::int from public.cemetery_consents)
    + (select count(*)::int from public.cemetery_rights_transfers),
  0, 'another organisation sees no people, consents or transfers'
);
select throws_ok(
  $$select public.cemetery_request_transfer((select id from public.cemetery_sales limit 1), 'c1c13000-0000-0000-0000-000000000003', 'gift')$$,
  'P0002', null, 'another organisation cannot request a transfer (sale invisible)'
);

reset role;
select throws_ok(
  $$update public.cemetery_consents set granted = true$$,
  '22023', null, 'even the service role cannot edit consent records (immutability trigger)'
);
select * from finish();
rollback;
