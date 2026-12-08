-- Migration 228: conversation anonymisation on account deletion, optional retention, consent integrity.
begin;
select plan(15);

insert into auth.users (id, email) values
  ('d2280000-0000-0000-0000-000000000001', 'c228-tenant@test.propertyvault.example'),
  ('d2280000-0000-0000-0000-000000000002', 'c228-other@test.propertyvault.example');
insert into public.organizations (id, legal_name, org_type, status) values
  ('d2280000-0000-0000-0000-00000000000a', 'C228 Org', 'agency', 'active');
insert into public.tenants (id, org_id, full_name, status, user_id, phone) values
  ('d2280000-0000-0000-0000-0000000000e1', 'd2280000-0000-0000-0000-00000000000a', 'C228 Tenant', 'active', 'd2280000-0000-0000-0000-000000000001', '+27820000001'),
  ('d2280000-0000-0000-0000-0000000000e2', 'd2280000-0000-0000-0000-00000000000a', 'C228 Other', 'active', 'd2280000-0000-0000-0000-000000000002', '+27820000002');
insert into public.tenant_conversations (id, org_id, tenant_id, phone_e164, context) values
  ('d2280000-0000-0000-0000-0000000000f1', 'd2280000-0000-0000-0000-00000000000a', 'd2280000-0000-0000-0000-0000000000e1', '+27820000001', '{"pending":"leak"}'),
  ('d2280000-0000-0000-0000-0000000000f2', 'd2280000-0000-0000-0000-00000000000a', 'd2280000-0000-0000-0000-0000000000e2', '+27820000002', '{}');
insert into public.tenant_conversation_messages (org_id, conversation_id, direction, sender, body, intent, status, created_at) values
  ('d2280000-0000-0000-0000-00000000000a', 'd2280000-0000-0000-0000-0000000000f1', 'inbound', 'tenant', 'My geyser leaks, I am at home until 5', 'maintenance', 'received', now() - interval '400 days'),
  ('d2280000-0000-0000-0000-00000000000a', 'd2280000-0000-0000-0000-0000000000f1', 'outbound', 'assistant', 'Your balance is R5 000.00', 'balance', 'sent', now() - interval '2 days'),
  ('d2280000-0000-0000-0000-00000000000a', 'd2280000-0000-0000-0000-0000000000f2', 'inbound', 'tenant', 'Other tenant private text', 'menu', 'received', now() - interval '400 days');
insert into public.whatsapp_messages (org_id, direction, to_number, from_number, body, status) values
  ('d2280000-0000-0000-0000-00000000000a', 'inbound', '27800000000', '27820000001', 'My geyser leaks', 'delivered'),
  ('d2280000-0000-0000-0000-00000000000a', 'inbound', '27800000000', '27820000002', 'Other tenant private text', 'delivered');
insert into public.tenant_consent_events (org_id, tenant_id, channel, event, source, evidence) values
  ('d2280000-0000-0000-0000-00000000000a', 'd2280000-0000-0000-0000-0000000000e1', 'whatsapp', 'withdrawn', 'stop_keyword', 'STOP from +27820000001');

-- The guard: a live account is refused.
select throws_ok($$ select public.anonymise_deleted_account_conversations('d2280000-0000-0000-0000-000000000001') $$,
  'P0001', null, 'refuses an account the deletion route has not anonymised and banned');
update auth.users set email = 'deleted-d2280000-0000-0000-0000-000000000001@deleted.proplyst.invalid', banned_until = now() + interval '100 years'
 where id = 'd2280000-0000-0000-0000-000000000001';
select is((public.anonymise_deleted_account_conversations('d2280000-0000-0000-0000-000000000001') ->> 'tenants')::int, 1,
  'anonymises the conversations of the deleted person''s tenant record');

select is((select count(*)::int from public.tenant_conversation_messages where conversation_id = 'd2280000-0000-0000-0000-0000000000f1' and body = '[removed: account deleted]'), 2,
  'every message body in their conversation is redacted');
select is((select count(*)::int from public.tenant_conversation_messages where conversation_id = 'd2280000-0000-0000-0000-0000000000f1'), 2,
  'but the messages still exist (history of contact is kept)');
select is((select string_agg(intent || '/' || direction, ',' order by created_at) from public.tenant_conversation_messages where conversation_id = 'd2280000-0000-0000-0000-0000000000f1'),
  'maintenance/inbound,balance/outbound', 'with their intent, direction and time');
select is((select phone_e164 || '|' || context::text || '|' || state from public.tenant_conversations where id = 'd2280000-0000-0000-0000-0000000000f1'),
  '+10000000000|{}|closed', 'the conversation number and assistant context are removed');
select is((select count(*)::int from public.whatsapp_messages where from_number = 'redacted' and body is null and org_id = 'd2280000-0000-0000-0000-00000000000a'), 1,
  'their WhatsApp log body and number are redacted (number matched without the +)');
select is((select evidence from public.tenant_consent_events where tenant_id = 'd2280000-0000-0000-0000-0000000000e1'), '[redacted]',
  'the STOP record is kept as proof, its free-text evidence redacted');
select is((select event || '/' || source from public.tenant_consent_events where tenant_id = 'd2280000-0000-0000-0000-0000000000e1'), 'withdrawn/stop_keyword',
  'the opt-out itself is unchanged');
select is((select body from public.tenant_conversation_messages where conversation_id = 'd2280000-0000-0000-0000-0000000000f2'), 'Other tenant private text',
  'another tenant''s conversation is untouched');
select throws_ok($$ update public.tenant_consent_events set evidence = 'tampered' where tenant_id = 'd2280000-0000-0000-0000-0000000000e1' $$,
  '42501', null, 'consent events stay append-only outside the redaction');

-- Retention: off by default; when set, only content older than the period is redacted.
select is((public.apply_conversation_retention() ->> 'organisations')::int, 0, 'no retention period configured: nothing is redacted');
insert into public.tenant_messaging_settings (org_id, conversation_retention_days) values ('d2280000-0000-0000-0000-00000000000a', 365);
select public.apply_conversation_retention();
select is((select body from public.tenant_conversation_messages where conversation_id = 'd2280000-0000-0000-0000-0000000000f2'), '[removed: retention period]',
  'with a 365-day period, the 400-day-old message content is redacted');
select throws_ok($$ insert into public.tenant_messaging_settings (org_id, conversation_retention_days) values ('d2280000-0000-0000-0000-00000000000a', 5)
  on conflict (org_id) do update set conversation_retention_days = 5 $$, '23514', null, 'a period shorter than 30 days is refused');
select ok(not has_function_privilege('authenticated', 'public.anonymise_deleted_account_conversations(uuid)', 'execute'),
  'clients cannot call the anonymisation function');

select * from finish();
rollback;
