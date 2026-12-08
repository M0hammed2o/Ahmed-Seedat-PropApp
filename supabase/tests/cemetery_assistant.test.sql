-- Migration 206: the customer assistant's database side. Account details only after verification (number on record
-- AND a grave the customer holds, 30 minutes, lock after 5 failures); enquiries by message; maintenance explanation;
-- bookings by message are always requests; extensible language registry; AI mode needs a priced model; server-only.

begin;
select plan(29);

insert into auth.users (id, email) values
  ('e6000000-0000-0000-0000-000000000001', 'assistant-manager@test.propertyvault.example');
insert into public.organizations (id, legal_name, org_type, status, cemetery_enabled) values
  ('e61a0000-0000-0000-0000-00000000000a', 'Assistant Org A', 'agency', 'active', true);
insert into public.organization_members (org_id, user_id, role, status, joined_at) values
  ('e61a0000-0000-0000-0000-00000000000a', 'e6000000-0000-0000-0000-000000000001', 'manager', 'active', now());
insert into public.cemeteries (id, org_id, name, is_demo) values
  ('e61c0000-0000-0000-0000-00000000000a', 'e61a0000-0000-0000-0000-00000000000a', 'Assistant Park', true);
insert into public.cemetery_sections (id, org_id, cemetery_id, code, name, sites_per_row) values
  ('e62c0000-0000-0000-0000-00000000000a', 'e61a0000-0000-0000-0000-00000000000a', 'e61c0000-0000-0000-0000-00000000000a', 'K', 'Section K', 4);
insert into public.cemetery_purchasers (id, org_id, full_name, phone_e164) values
  ('e63c0000-0000-0000-0000-000000000001', 'e61a0000-0000-0000-0000-00000000000a', 'Nomsa Holder', '+27821110001'),
  ('e63c0000-0000-0000-0000-000000000002', 'e61a0000-0000-0000-0000-00000000000a', 'Other Holder', '+27821110002');
select public.cemetery_generate_sites('e62c0000-0000-0000-0000-00000000000a', 2);
select public.cemetery_record_sale((select id from public.cemetery_sites where reference = 'K-001'), 'e63c0000-0000-0000-0000-000000000001',
                                   5000, public.cemetery_today() - 100, 0, 'eft', null, null);
select public.cemetery_record_sale((select id from public.cemetery_sites where reference = 'K-002'), 'e63c0000-0000-0000-0000-000000000002',
                                   5000, public.cemetery_today() - 100, 0, 'eft', null, null);
insert into public.cemetery_maintenance_settings (org_id, cemetery_id, standard_monthly_amount)
values ('e61a0000-0000-0000-0000-00000000000a', 'e61c0000-0000-0000-0000-00000000000a', 150);
insert into public.cemetery_schedule_settings (cemetery_id, org_id, scheduling_mode, slot_minutes, min_notice_hours, max_advance_days) values
  ('e61c0000-0000-0000-0000-00000000000a', 'e61a0000-0000-0000-0000-00000000000a', 'automatic', 60, 24, 60);
insert into public.cemetery_operating_hours (org_id, cemetery_id, weekday, opens, closes, capacity_per_slot)
select 'e61a0000-0000-0000-0000-00000000000a', 'e61c0000-0000-0000-0000-00000000000a', w, '08:00', '16:00', 2 from generate_series(0, 6) w;
create temporary table a_day on commit drop as select ((now() at time zone 'Africa/Johannesburg')::date + 5) as d;
grant select on a_day to service_role;

-- ===== Languages =====
select is((select review_status from public.cemetery_languages where code = 'zu'), 'needs_native_review',
          'isiZulu is registered and flagged for native-speaker review');
select throws_ok(
  $$ update public.cemetery_purchasers set preferred_language = 'fr' where id = 'e63c0000-0000-0000-0000-000000000001' $$,
  '23503', null, 'an unregistered language is refused'
);
insert into public.cemetery_languages (code, name, review_status) values ('xh', 'isiXhosa', 'needs_native_review');
select lives_ok(
  $$ update public.cemetery_purchasers set preferred_language = 'xh' where id = 'e63c0000-0000-0000-0000-000000000002' $$,
  'a newly registered language can be used without a schema change'
);

-- ===== Settings guard =====
select throws_like(
  $$ insert into public.cemetery_messaging_settings (org_id, assistant_enabled, assistant_mode) values ('e61a0000-0000-0000-0000-00000000000a', true, 'ai') $$,
  'cemetery_assistant_model_unpriced%', 'AI mode needs a model'
);
select throws_like(
  $$ insert into public.cemetery_messaging_settings (org_id, assistant_enabled, assistant_mode, assistant_model)
     values ('e61a0000-0000-0000-0000-00000000000a', true, 'ai', 'some-unpriced-model') $$,
  'cemetery_assistant_model_unpriced%', 'AI mode needs a model with a recorded price'
);
select throws_like(
  $$ insert into public.cemetery_messaging_settings (org_id, assistant_languages) values ('e61a0000-0000-0000-0000-00000000000a', '{en,fr}') $$,
  'cemetery_invalid_language%', 'the assistant can only use registered languages'
);
select lives_ok(
  $$ insert into public.cemetery_messaging_settings (org_id, assistant_enabled, assistant_mode, assistant_model, assistant_languages)
     values ('e61a0000-0000-0000-0000-00000000000a', true, 'ai', 'mock', '{en,zu,xh}') $$,
  'AI mode with a priced model and registered languages is accepted'
);

-- This file tests the grave-reference rules; the second step (SMS code, migration 213) has its own test
-- (assistant_verification_code.test.sql), so this organisation uses grave-only verification.
update public.cemetery_messaging_settings set assistant_verification = 'grave_reference'
 where org_id = 'e61a0000-0000-0000-0000-00000000000a';

-- ===== Server only =====
set local role authenticated;
set local "request.jwt.claim.sub" = 'e6000000-0000-0000-0000-000000000001';
select throws_ok(
  $$ select public.cemetery_assistant_verify(gen_random_uuid(), 'K-001') $$,
  '42501', null, 'staff cannot call the assistant verification directly'
);
select throws_ok(
  $$ select public.cemetery_assistant_maintenance(gen_random_uuid()) $$,
  '42501', null, 'nor the maintenance tool'
);

-- ===== Verification =====
reset role;
set local role service_role;
set local "request.jwt.claim.role" = 'service_role';
set local "request.jwt.claim.sub" = '';
create temporary table conv on commit drop as
select (public.cemetery_record_inbound('e61a0000-0000-0000-0000-00000000000a', 'whatsapp', '+27821110001', 'balance', 'wa-a-1') ->> 'conversation_id')::uuid as holder,
       (public.cemetery_record_inbound('e61a0000-0000-0000-0000-00000000000a', 'whatsapp', '+27829990000', 'balance', 'wa-a-2') ->> 'conversation_id')::uuid as stranger;
grant select on conv to authenticated;
select is(public.cemetery_assistant_verified_holder((select holder from conv)), null::uuid,
          'a number on record alone does not verify the customer');
select is(public.cemetery_assistant_verify((select holder from conv), 'K-002') ->> 'reason', 'not_a_grave_you_hold',
          'naming someone else''s grave fails');
select is(public.cemetery_assistant_verify((select holder from conv), 'k-001') ->> 'verified', 'true',
          'the number on record plus a grave the customer holds verifies (reference is case-insensitive)');
select is(public.cemetery_assistant_verified_holder((select holder from conv)), 'e63c0000-0000-0000-0000-000000000001'::uuid,
          'the verified customer is known for this conversation');
update public.cemetery_conversations set verified_at = now() - interval '31 minutes' where id = (select holder from conv);
select is(public.cemetery_assistant_verified_holder((select holder from conv)), null::uuid, 'verification expires after 30 minutes');
select is(public.cemetery_assistant_verify((select stranger from conv), 'K-001') ->> 'reason', 'no_customer_record',
          'an unknown number cannot verify, even with a real grave reference');
select public.cemetery_assistant_verify((select holder from conv), 'X-' || g) from generate_series(1, 5) g;
select is(public.cemetery_assistant_verify((select holder from conv), 'K-001') ->> 'reason', 'locked',
          'five wrong answers lock verification, even for the right answer');
update public.cemetery_conversations set verify_locked_until = now() - interval '1 second' where id = (select holder from conv);
select is(public.cemetery_assistant_verify((select holder from conv), 'K-001') ->> 'verified', 'true', 'after the lock the customer can verify');

-- ===== Maintenance explanation =====
select is(
  public.cemetery_assistant_maintenance((select stranger from conv)),
  '{"charges": null, "verified": false, "standard_amounts": [{"monthly": 150.00, "cemetery": "Assistant Park"}]}'::jsonb,
  'unverified: only the published standard amount'
);
select public.cemetery_enrol_maintenance('e61c0000-0000-0000-0000-00000000000a', 150, date_trunc('month', public.cemetery_today())::date, 'Grave maintenance', false);
select is(
  public.cemetery_assistant_maintenance((select holder from conv)) -> 'charges',
  '[{"plot": "K-001", "amount": 150.00, "status": "pending", "you_pay": true, "frequency": "monthly"}]'::jsonb,
  'verified: the customer''s own charge only (not K-002)'
);
update public.cemetery_purchasers set archived_at = now() where id = 'e63c0000-0000-0000-0000-000000000001';
select is(public.cemetery_assistant_verified_holder((select holder from conv)), null::uuid, 'an archived customer is no longer verified');
update public.cemetery_purchasers set archived_at = null where id = 'e63c0000-0000-0000-0000-000000000001';

-- ===== Enquiries =====
select is(
  (public.cemetery_assistant_enquiry((select stranger from conv), 'enquiry', 'Thabo', 'Two graves next to each other?') ->> 'reference') like 'ENQ-%',
  true, 'an enquiry by message gets an enquiry reference'
);
select results_eq(
  $$ select source, phone_e164, preferred_channel, status from public.cemetery_public_enquiries where full_name = 'Thabo' $$,
  $$ values ('whatsapp'::text, '+27829990000'::text, 'whatsapp'::text, 'new'::text) $$,
  'it joins the staff enquiry queue with the number it came from'
);
select public.cemetery_assistant_enquiry((select stranger from conv), 'enquiry', 'Thabo', 'second');
select public.cemetery_assistant_enquiry((select stranger from conv), 'enquiry', 'Thabo', 'third');
select throws_ok(
  $$ select public.cemetery_assistant_enquiry((select stranger from conv), 'enquiry', 'Thabo', 'fourth') $$,
  '53400', null, 'at most three enquiries per number per day'
);
select throws_like(
  $$ select public.cemetery_assistant_enquiry((select stranger from conv), 'enquiry', ' ', 'x') $$,
  'cemetery_public_invalid%', 'an enquiry needs a name'
);

-- ===== Bookings by message are requests =====
select is(
  public.cemetery_create_booking('e61c0000-0000-0000-0000-00000000000a', ((select d from a_day) + time '09:00') at time zone 'Africa/Johannesburg',
    'Assistant Booking', 'WA Family', 'whatsapp') ->> 'status',
  'requested', 'a WhatsApp booking waits for staff even in automatic mode (the assistant never confirms a burial)'
);
select is(
  public.cemetery_create_booking('e61c0000-0000-0000-0000-00000000000a', ((select d from a_day) + time '10:00') at time zone 'Africa/Johannesburg',
    'SMS Booking', 'SMS Family', 'sms') ->> 'status',
  'requested', 'an SMS booking waits for staff too'
);
select is(
  public.cemetery_create_booking('e61c0000-0000-0000-0000-00000000000a', ((select d from a_day) + time '11:00') at time zone 'Africa/Johannesburg',
    'Web Booking', 'Web Family', 'web') ->> 'status',
  'confirmed', 'the website keeps automatic confirmation when the cemetery chose it'
);

-- ===== Conversation language through the staff function =====
reset role;
set local role authenticated;
set local "request.jwt.claim.sub" = 'e6000000-0000-0000-0000-000000000001';
select lives_ok(
  $$ select public.cemetery_set_conversation((select holder from conv), null, null, 'xh') $$,
  'staff can switch a conversation to any registered language'
);
select throws_like(
  $$ select public.cemetery_set_conversation((select holder from conv), null, null, 'fr') $$,
  'cemetery_invalid_language%', 'but not to an unregistered one'
);

select * from finish();
rollback;
