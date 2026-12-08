-- Migration 213: second verification step (one-time SMS code) for the assistant. Hash only, 10-minute expiry, five
-- attempts, single use, newer code supersedes older, at most three codes per hour, void if the number on record
-- changes, unreadable by staff, grave-only mode still available.

begin;
select plan(15);

insert into auth.users (id, email) values
  ('ed000000-0000-0000-0000-000000000001', 'otp-manager@test.propertyvault.example');
insert into public.organizations (id, legal_name, org_type, status, cemetery_enabled) values
  ('ed1a0000-0000-0000-0000-00000000000a', 'OTP Org A', 'agency', 'active', true),
  ('ed1a0000-0000-0000-0000-00000000000b', 'OTP Org B', 'agency', 'active', true);
insert into public.organization_members (org_id, user_id, role, status, joined_at) values
  ('ed1a0000-0000-0000-0000-00000000000a', 'ed000000-0000-0000-0000-000000000001', 'manager', 'active', now());
insert into public.cemeteries (id, org_id, name, is_demo) values
  ('ed1c0000-0000-0000-0000-00000000000a', 'ed1a0000-0000-0000-0000-00000000000a', 'OTP Park', true),
  ('ed1c0000-0000-0000-0000-00000000000b', 'ed1a0000-0000-0000-0000-00000000000b', 'OTP Park B', true);
insert into public.cemetery_sections (id, org_id, cemetery_id, code, name, sites_per_row) values
  ('ed2c0000-0000-0000-0000-00000000000a', 'ed1a0000-0000-0000-0000-00000000000a', 'ed1c0000-0000-0000-0000-00000000000a', 'V', 'Section V', 4),
  ('ed2c0000-0000-0000-0000-00000000000b', 'ed1a0000-0000-0000-0000-00000000000b', 'ed1c0000-0000-0000-0000-00000000000b', 'W', 'Section W', 4);
insert into public.cemetery_purchasers (id, org_id, full_name, phone_e164) values
  ('ed3c0000-0000-0000-0000-000000000001', 'ed1a0000-0000-0000-0000-00000000000a', 'Code Holder', '+27826660001'),
  ('ed3c0000-0000-0000-0000-000000000002', 'ed1a0000-0000-0000-0000-00000000000b', 'Grave Only Holder', '+27826660002');
select public.cemetery_generate_sites('ed2c0000-0000-0000-0000-00000000000a', 1);
select public.cemetery_generate_sites('ed2c0000-0000-0000-0000-00000000000b', 1);
select public.cemetery_record_sale((select id from public.cemetery_sites where reference = 'V-001' and section_id = 'ed2c0000-0000-0000-0000-00000000000a'), 'ed3c0000-0000-0000-0000-000000000001', 5000, public.cemetery_today() - 30, 0, 'eft', null, null);
select public.cemetery_record_sale((select id from public.cemetery_sites where reference = 'W-001' and section_id = 'ed2c0000-0000-0000-0000-00000000000b'), 'ed3c0000-0000-0000-0000-000000000002', 5000, public.cemetery_today() - 30, 0, 'eft', null, null);
insert into public.cemetery_messaging_settings (org_id, assistant_verification) values ('ed1a0000-0000-0000-0000-00000000000b', 'grave_reference');

set local role service_role;
set local "request.jwt.claim.role" = 'service_role';
set local "request.jwt.claim.sub" = '';
create temporary table oc on commit drop as
select (public.cemetery_record_inbound('ed1a0000-0000-0000-0000-00000000000a', 'sms', '+27826660001', 'balance', 'otp-1') ->> 'conversation_id')::uuid as a,
       (public.cemetery_record_inbound('ed1a0000-0000-0000-0000-00000000000b', 'whatsapp', '+27826660002', 'balance', 'otp-2') ->> 'conversation_id')::uuid as b;
create temporary table c1 on commit drop as select public.cemetery_assistant_verify((select a from oc), 'V-001') as r;

select is((select r ->> 'reason' from c1), 'code_sent', 'the grave check alone no longer verifies: a code is sent');
select ok((select r ->> 'code' from c1) ~ '^\d{6}$' and (select r ->> 'send_to' from c1) = '+27826660001',
          'a 6-digit code for the number on record is handed to the server once');
select is(public.cemetery_assistant_verified_holder((select a from oc)), null::uuid, 'not verified until the code is entered');
select ok(
  (select code_hash <> (select r ->> 'code' from c1) and code_hash like '$2%' from public.cemetery_assistant_codes where conversation_id = (select a from oc) and superseded_at is null),
  'only a bcrypt hash of the code is stored'
);
select is((select count(*)::int from public.cemetery_messages where body like '%' || (select r ->> 'code' from c1) || '%' and direction = 'outbound'),
          0, 'the code is not written to message history');
select is(public.cemetery_assistant_confirm_code((select a from oc), case when (select r ->> 'code' from c1) = '000000' then '111111' else '000000' end) ->> 'reason',
          'wrong_code', 'a wrong code is refused');
select is(public.cemetery_assistant_confirm_code((select a from oc), (select r ->> 'code' from c1)) ->> 'verified', 'true', 'the right code verifies');
select is(public.cemetery_assistant_verified_holder((select a from oc)), 'ed3c0000-0000-0000-0000-000000000001'::uuid, 'the customer is verified');
select is(public.cemetery_assistant_confirm_code((select a from oc), (select r ->> 'code' from c1)) ->> 'reason', 'no_code', 'a code works once');

-- A newer code supersedes an older one; expiry; attempts; the hourly cap.
create temporary table c2 on commit drop as select public.cemetery_assistant_verify((select a from oc), 'V-001') as r;
create temporary table c3 on commit drop as select public.cemetery_assistant_verify((select a from oc), 'V-001') as r;
select is(public.cemetery_assistant_confirm_code((select a from oc), (select r ->> 'code' from c2)) ->> 'verified',
          case when (select r ->> 'code' from c2) = (select r ->> 'code' from c3) then 'true' else 'false' end,
          'an older code stops working when a newer one is sent');
select is(public.cemetery_assistant_verify((select a from oc), 'V-001') ->> 'reason', 'locked', 'at most three codes per conversation per hour');
reset role;
update public.cemetery_assistant_codes set expires_at = now() - interval '1 second' where conversation_id = (select a from oc) and superseded_at is null and used_at is null;
set local role service_role;
set local "request.jwt.claim.role" = 'service_role';
select is(public.cemetery_assistant_confirm_code((select a from oc), (select r ->> 'code' from c3)) ->> 'reason',
          case when (select r ->> 'code' from c2) = (select r ->> 'code' from c3) then 'no_code' else 'expired' end,
          'an expired code is refused');
reset role;
update public.cemetery_assistant_codes set expires_at = now() + interval '5 minutes', attempts = 5 where conversation_id = (select a from oc) and superseded_at is null and used_at is null;
set local role service_role;
set local "request.jwt.claim.role" = 'service_role';
select ok(public.cemetery_assistant_confirm_code((select a from oc), (select r ->> 'code' from c3)) ->> 'reason' in ('too_many_attempts', 'no_code'),
          'after five wrong attempts even the right code is refused');

-- Grave-only mode (organisation B chose it) still verifies at once.
select is(public.cemetery_assistant_verify((select b from oc), 'W-001') ->> 'verified', 'true', 'an organisation may keep grave-only verification');

-- Staff cannot read codes.
reset role;
set local role authenticated;
set local "request.jwt.claim.sub" = 'ed000000-0000-0000-0000-000000000001';
select throws_ok($$ select count(*) from public.cemetery_assistant_codes $$, '42501', null, 'staff have no access to verification codes');

select * from finish();
rollback;
