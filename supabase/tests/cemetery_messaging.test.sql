-- Cemetery messaging (migration 197): consent and STOP enforcement, quiet hours, idempotency, the service-only outbox
-- (claim, retry, failure), inbound idempotency, STOP / START, holder linking, handover, immutability and isolation.

begin;
select plan(37);

insert into auth.users (id, email) values
  ('a2000000-0000-0000-0000-000000000001', 'msg-a-manager@test.propertyvault.example'),
  ('a2000000-0000-0000-0000-000000000002', 'msg-a-accountant@test.propertyvault.example'),
  ('a2000000-0000-0000-0000-000000000003', 'msg-b-principal@test.propertyvault.example');
insert into public.organizations (id, legal_name, org_type, status, cemetery_enabled) values
  ('a2a20000-0000-0000-0000-00000000000a', 'Msg Test A', 'agency', 'active', true),
  ('a2a20000-0000-0000-0000-00000000000b', 'Msg Test B', 'agency', 'active', true),
  ('a2a20000-0000-0000-0000-00000000000c', 'Msg Test C (module off)', 'agency', 'active', false);
insert into public.organization_members (org_id, user_id, role, status, joined_at) values
  ('a2a20000-0000-0000-0000-00000000000a', 'a2000000-0000-0000-0000-000000000001', 'manager', 'active', now()),
  ('a2a20000-0000-0000-0000-00000000000a', 'a2000000-0000-0000-0000-000000000002', 'accountant', 'active', now()),
  ('a2a20000-0000-0000-0000-00000000000b', 'a2000000-0000-0000-0000-000000000003', 'principal', 'active', now());
insert into public.cemetery_purchasers (id, org_id, full_name, phone_e164) values
  ('a2a23000-0000-0000-0000-000000000001', 'a2a20000-0000-0000-0000-00000000000a', 'Holder One', '+27820000001');
-- Quiet hours that cover every moment except a 1-minute gap far from now, so "inside quiet hours" is deterministic.
insert into public.cemetery_messaging_settings (org_id, quiet_hours_start, quiet_hours_end) values
  ('a2a20000-0000-0000-0000-00000000000a',
   ((now() at time zone 'Africa/Johannesburg') - interval '1 hour')::time,
   ((now() at time zone 'Africa/Johannesburg') + interval '1 hour')::time);

set local role authenticated;
set local "request.jwt.claim.role" = 'authenticated';
set local "request.jwt.claim.sub" = 'a2000000-0000-0000-0000-000000000001';

-- ============ enqueue rules ============
select is(
  public.cemetery_enqueue_message('a2a20000-0000-0000-0000-00000000000a', 'sms', '+27820000001', 'Payment reminder', 'reminders',
    'a2a23000-0000-0000-0000-000000000001') ->> 'status',
  'blocked', 'a reminder without recorded consent is blocked'
);
insert into public.cemetery_consents (org_id, purchaser_id, channel, purpose, granted, source) values
  ('a2a20000-0000-0000-0000-00000000000a', 'a2a23000-0000-0000-0000-000000000001', 'sms', 'reminders', true, 'paper_form');
select is(
  public.cemetery_enqueue_message('a2a20000-0000-0000-0000-00000000000a', 'sms', '+27820000001', 'Payment reminder', 'reminders',
    'a2a23000-0000-0000-0000-000000000001', null, null, null, null, 'system', 'idem-msg-0001') ->> 'status',
  'queued', 'with consent it is queued'
);
select ok(
  (select scheduled_for > now() + interval '30 minutes' from public.cemetery_messages where idempotency_key = 'idem-msg-0001'),
  'inside quiet hours it is scheduled for the end of the window'
);
select is(
  public.cemetery_enqueue_message('a2a20000-0000-0000-0000-00000000000a', 'sms', '+27820000001', 'Again', 'reminders',
    'a2a23000-0000-0000-0000-000000000001', null, null, null, null, 'system', 'idem-msg-0001') ->> 'replayed',
  'true', 'a retried enqueue with the same key is not queued twice'
);
select is(
  public.cemetery_enqueue_message('a2a20000-0000-0000-0000-00000000000a', 'whatsapp', '+27820000001', 'Your burial is confirmed for 12 March', 'transactional', 'a2a23000-0000-0000-0000-000000000001') ->> 'status',
  'queued', 'a transactional message needs no marketing consent'
);
select throws_ok(
  $$select public.cemetery_enqueue_message('a2a20000-0000-0000-0000-00000000000a', 'sms', '+27829999999', 'Buy plots now', 'transactional')$$,
  '22023', null, 'a "transactional" message cannot go to a number that belongs to nobody on record'
);
insert into public.cemetery_people (id, org_id, purchaser_id, full_name, phone_e164)
  values ('a2a24000-0000-0000-0000-000000000001', 'a2a20000-0000-0000-0000-00000000000a', 'a2a23000-0000-0000-0000-000000000001', 'Relative', '+27820000077');
select throws_ok(
  $$select public.cemetery_enqueue_message('a2a20000-0000-0000-0000-00000000000a', 'sms', '+27820000001', 'Promo', 'marketing', 'a2a23000-0000-0000-0000-000000000001',
       'a2a24000-0000-0000-0000-000000000001')$$,
  '22023', null, 'naming a relative as well cannot borrow their consent for the holder''s number'
);
select throws_ok(
  $$select public.cemetery_enqueue_message('a2a20000-0000-0000-0000-00000000000a', 'sms', '+27829999999', 'Promo', 'reminders', 'a2a23000-0000-0000-0000-000000000001')$$,
  '22023', null, 'a consented holder''s consent cannot be used for someone else''s number'
);
select throws_ok(
  $$select public.cemetery_enqueue_message('a2a20000-0000-0000-0000-00000000000a', 'sms', '+27829999999', 'Promo', 'marketing')$$,
  '22023', null, 'a consent-based message must name the holder or person'
);
select throws_ok(
  $$insert into public.cemetery_messaging_settings (org_id, sms_secret_ref) values ('a2a20000-0000-0000-0000-00000000000b', 'SUPABASE_SERVICE_ROLE_KEY')$$,
  '42501', null, 'another org''s settings cannot be written'
);
select throws_ok(
  $$select public.cemetery_enqueue_message('a2a20000-0000-0000-0000-00000000000a', 'sms', '+27820000001', '', 'transactional')$$,
  '22023', null, 'an empty message is refused'
);

-- accountant cannot send
reset role;
set local role authenticated;
set local "request.jwt.claim.sub" = 'a2000000-0000-0000-0000-000000000002';
select throws_ok(
  $$select public.cemetery_enqueue_message('a2a20000-0000-0000-0000-00000000000a', 'sms', '+27820000001', 'Hi', 'transactional')$$,
  '42501', null, 'an accountant cannot send messages'
);
select throws_ok(
  $$select * from public.cemetery_claim_outbox(10)$$,
  '42501', null, 'clients cannot run the outbox'
);
select throws_ok(
  $$select public.cemetery_record_inbound('a2a20000-0000-0000-0000-00000000000a', 'sms', '+27829999999', 'hello', 'fake-1')$$,
  '42501', null, 'clients cannot inject inbound messages'
);

-- ============ service role: outbox ============
reset role;
set local role service_role;
set local "request.jwt.claim.role" = 'service_role';
set local "request.jwt.claim.sub" = '';
-- Isolation from other data in a shared database: messages of other organisations are parked for this test
-- (rolled back with it), because the dispatcher claims across organisations.
update public.cemetery_messages set scheduled_for = now() + interval '1 day'
 where status = 'queued' and org_id <> 'a2a20000-0000-0000-0000-00000000000a';
update public.cemetery_messages set scheduled_for = now() - interval '1 minute'
 where status = 'queued' and org_id = 'a2a20000-0000-0000-0000-00000000000a';
select is((select count(*)::int from public.cemetery_claim_outbox(10)), 2, 'the dispatcher claims the 2 due messages');
select is((select count(*)::int from public.cemetery_claim_outbox(10)), 0, 'claimed messages are not handed out twice while leased');
select public.cemetery_record_send_result((select id from public.cemetery_messages where idempotency_key = 'idem-msg-0001'), true, 'mock', 'mock-123');
select is(
  (select jsonb_build_array(status, provider, provider_message_id) from public.cemetery_messages where idempotency_key = 'idem-msg-0001'),
  '["sent", "mock", "mock-123"]'::jsonb, 'a success is recorded with the provider id'
);
select public.cemetery_record_send_result((select id from public.cemetery_messages where channel = 'whatsapp' and direction = 'outbound' and org_id = 'a2a20000-0000-0000-0000-00000000000a'), false, 'mock', null, 'timeout');
select is(
  (select status from public.cemetery_messages where channel = 'whatsapp' and direction = 'outbound' and org_id = 'a2a20000-0000-0000-0000-00000000000a'),
  'queued', 'a failure is retried later'
);
update public.cemetery_messages set attempts = 5, status = 'sending' where channel = 'whatsapp' and direction = 'outbound' and org_id = 'a2a20000-0000-0000-0000-00000000000a';
select public.cemetery_record_send_result((select id from public.cemetery_messages where channel = 'whatsapp' and direction = 'outbound' and org_id = 'a2a20000-0000-0000-0000-00000000000a'), false, 'mock', null, 'timeout');
select is(
  (select status from public.cemetery_messages where channel = 'whatsapp' and direction = 'outbound' and org_id = 'a2a20000-0000-0000-0000-00000000000a'),
  'failed', 'after 5 attempts it is marked failed'
);

-- ============ inbound ============
select is(
  public.cemetery_record_inbound('a2a20000-0000-0000-0000-00000000000a', 'whatsapp', '+27820000001', 'Sawubona, I want to book a burial', 'wamid.1') ->> 'purchaser_id',
  'a2a23000-0000-0000-0000-000000000001', 'an inbound message from a known number is linked to the holder'
);
select is(
  public.cemetery_record_inbound('a2a20000-0000-0000-0000-00000000000a', 'whatsapp', '+27820000001', 'Sawubona, I want to book a burial', 'wamid.1') ->> 'action',
  'duplicate', 'the same provider message is recorded once (webhook retries)'
);
select is(
  public.cemetery_enqueue_message('a2a20000-0000-0000-0000-00000000000a', 'sms', '+27820000001', 'Queued before STOP', 'transactional', 'a2a23000-0000-0000-0000-000000000001') ->> 'status',
  'queued', 'a message is queued before the customer sends STOP'
);
select is(
  public.cemetery_record_inbound('a2a20000-0000-0000-0000-00000000000a', 'sms', '+27820000001', 'STOP', 'sms-1') ->> 'action',
  'stopped', 'STOP is recognised'
);
select is(
  (select status from public.cemetery_messages where body = 'Queued before STOP'),
  'blocked', 'STOP also blocks messages that were already queued'
);
select is(
  public.cemetery_record_inbound('a2a20000-0000-0000-0000-00000000000a', 'sms', '+27820000001', 'yes', 'sms-yes') ->> 'action',
  'reply', 'a plain YES does not undo STOP'
);
select is(
  (select granted from public.cemetery_consent_current where purchaser_id = 'a2a23000-0000-0000-0000-000000000001' and channel = 'sms' and purpose = 'reminders'),
  false, 'STOP withdraws consent on that channel'
);
select is(
  public.cemetery_enqueue_message('a2a20000-0000-0000-0000-00000000000a', 'sms', '+27820000001', 'Your burial is confirmed', 'transactional', 'a2a23000-0000-0000-0000-000000000001') ->> 'status',
  'blocked', 'after STOP even transactional messages on that channel are blocked'
);
select is(
  public.cemetery_record_inbound('a2a20000-0000-0000-0000-00000000000a', 'sms', '+27820000001', 'start', 'sms-2') ->> 'action',
  'started', 'START lifts the block'
);
select public.cemetery_enqueue_message('a2a20000-0000-0000-0000-00000000000a', 'sms', '+27820000001', 'Reminder after start', 'reminders',
  'a2a23000-0000-0000-0000-000000000001');
select throws_ok(
  $$update public.cemetery_messaging_settings set sms_secret_ref = 'SUPABASE_SERVICE_ROLE_KEY'$$,
  '23514', null, 'a secret name must use the dedicated CEMETERY_MSG_ prefix'
);
select throws_ok(
  $$select public.cemetery_record_inbound('a2a20000-0000-0000-0000-00000000000c', 'sms', '+27820000001', 'hi', 'sms-c-1')$$,
  '42501', null, 'inbound for an organisation with the module off is refused'
);

-- ============ handover ============
reset role;
set local "request.jwt.claim.role" = 'authenticated';
set local role authenticated;
set local "request.jwt.claim.sub" = 'a2000000-0000-0000-0000-000000000001';
select lives_ok(
  $$select public.cemetery_set_conversation((select id from public.cemetery_conversations where channel = 'whatsapp'), 'handover', 'a2000000-0000-0000-0000-000000000001')$$,
  'a manager takes over a conversation'
);
reset role;
set local role service_role;
set local "request.jwt.claim.role" = 'service_role';
select is(
  public.cemetery_record_inbound('a2a20000-0000-0000-0000-00000000000a', 'whatsapp', '+27820000001', 'Are you there?', 'wamid.2') ->> 'action',
  'staff', 'while handed over, new messages go to staff (not the assistant)'
);
update public.cemetery_messages set scheduled_for = now() - interval '1 minute' where body = 'Reminder after start';
select is(
  (select count(*)::int from public.cemetery_claim_outbox(10) c where c.body = 'Reminder after start'),
  0, 'the outbox re-checks consent at send time (withdrawn by the earlier STOP)'
);
select is(
  (select status from public.cemetery_messages where body = 'Reminder after start'),
  'blocked', 'and marks the message blocked instead of sending it'
);
select throws_ok(
  $$update public.cemetery_messages set body = 'rewritten' where provider_message_id = 'wamid.1'$$,
  '22023', null, 'message history cannot be edited'
);

-- ============ isolation ============
reset role;
set local "request.jwt.claim.role" = 'authenticated';
set local role authenticated;
set local "request.jwt.claim.sub" = 'a2000000-0000-0000-0000-000000000003';
select is((select count(*)::int from public.cemetery_messages) + (select count(*)::int from public.cemetery_conversations), 0,
  'another organisation sees no messages or conversations');
select throws_ok(
  $$select public.cemetery_enqueue_message('a2a20000-0000-0000-0000-00000000000a', 'sms', '+27820000001', 'spam', 'transactional')$$,
  '42501', null, 'another organisation cannot send in org A''s name'
);

reset role;
select * from finish();
rollback;
