-- Migration 231: conversation redaction (228) is scoped to the organisation that holds the conversation.
-- Defect found 2026-11-24 in the 228 audit: whatsapp_messages were matched on phone number alone, so one
-- organisation's retention setting (or an account deletion linked to one organisation) also redacted another
-- organisation's WhatsApp log rows for the same number -- a person renting from two landlords, or a
-- recycled / shared phone number.
begin;
select plan(8);

insert into auth.users (id, email) values
  ('d2310000-0000-0000-0000-000000000001', 'c231-a@test.propertyvault.example'),
  ('d2310000-0000-0000-0000-000000000002', 'c231-both@test.propertyvault.example');
insert into public.organizations (id, legal_name, org_type, status) values
  ('d2310000-0000-0000-0000-00000000000a', 'C231 Org A', 'agency', 'active'),
  ('d2310000-0000-0000-0000-00000000000b', 'C231 Org B', 'agency', 'active');
-- e1: the person in org A (linked to user 1). e2: a DIFFERENT tenant record in org B with the same number
-- (not linked to user 1). e3/e4: one person (user 2) who rents in both organisations.
insert into public.tenants (id, org_id, full_name, status, user_id, phone) values
  ('d2310000-0000-0000-0000-0000000000e1', 'd2310000-0000-0000-0000-00000000000a', 'A tenant', 'active', 'd2310000-0000-0000-0000-000000000001', '+27830000001'),
  ('d2310000-0000-0000-0000-0000000000e2', 'd2310000-0000-0000-0000-00000000000b', 'B tenant same number', 'active', null, '+27830000001'),
  ('d2310000-0000-0000-0000-0000000000e3', 'd2310000-0000-0000-0000-00000000000a', 'Both in A', 'active', 'd2310000-0000-0000-0000-000000000002', '+27830000002'),
  ('d2310000-0000-0000-0000-0000000000e4', 'd2310000-0000-0000-0000-00000000000b', 'Both in B', 'active', 'd2310000-0000-0000-0000-000000000002', '+27830000002');
insert into public.tenant_conversations (id, org_id, tenant_id, phone_e164) values
  ('d2310000-0000-0000-0000-0000000000f1', 'd2310000-0000-0000-0000-00000000000a', 'd2310000-0000-0000-0000-0000000000e1', '+27830000001'),
  ('d2310000-0000-0000-0000-0000000000f2', 'd2310000-0000-0000-0000-00000000000b', 'd2310000-0000-0000-0000-0000000000e2', '+27830000001'),
  ('d2310000-0000-0000-0000-0000000000f3', 'd2310000-0000-0000-0000-00000000000a', 'd2310000-0000-0000-0000-0000000000e3', '+27830000002'),
  ('d2310000-0000-0000-0000-0000000000f4', 'd2310000-0000-0000-0000-00000000000b', 'd2310000-0000-0000-0000-0000000000e4', '+27830000002');
insert into public.whatsapp_messages (org_id, direction, to_number, from_number, body, status, created_at) values
  ('d2310000-0000-0000-0000-00000000000a', 'inbound', '27800000000', '27830000001', 'A old', 'delivered', now() - interval '400 days'),
  ('d2310000-0000-0000-0000-00000000000b', 'inbound', '27800000000', '27830000001', 'B old', 'delivered', now() - interval '400 days'),
  ('d2310000-0000-0000-0000-00000000000a', 'inbound', '27800000000', '27830000002', 'Both A', 'delivered', now() - interval '10 days'),
  ('d2310000-0000-0000-0000-00000000000b', 'inbound', '27800000000', '27830000002', 'Both B', 'delivered', now() - interval '10 days');

-- 1. Retention set by org A only.
insert into public.tenant_messaging_settings (org_id, conversation_retention_days) values ('d2310000-0000-0000-0000-00000000000a', 365);
select public.apply_conversation_retention();
select is((select body from public.whatsapp_messages where org_id = 'd2310000-0000-0000-0000-00000000000a' and from_number in ('27830000001', 'redacted') and created_at < now() - interval '300 days'),
  null, 'org A''s retention redacts org A''s old WhatsApp log row');
select is((select body from public.whatsapp_messages where org_id = 'd2310000-0000-0000-0000-00000000000b' and created_at < now() - interval '300 days'),
  'B old', 'org A''s retention does NOT touch org B''s row for the same number');
select is((select from_number from public.whatsapp_messages where org_id = 'd2310000-0000-0000-0000-00000000000b' and created_at < now() - interval '300 days'),
  '27830000001', 'nor org B''s number');
delete from public.tenant_messaging_settings where org_id = 'd2310000-0000-0000-0000-00000000000a';

-- 2. Account deletion of user 1 (linked only in org A).
update auth.users set email = 'deleted-d2310000-0000-0000-0000-000000000001@deleted.proplyst.invalid', banned_until = now() + interval '100 years'
 where id = 'd2310000-0000-0000-0000-000000000001';
select lives_ok($$ select public.anonymise_deleted_account_conversations('d2310000-0000-0000-0000-000000000001') $$,
  'account deletion of the org A person runs');
select is((select body || '|' || from_number from public.whatsapp_messages where org_id = 'd2310000-0000-0000-0000-00000000000b' and created_at < now() - interval '300 days'),
  'B old|27830000001', 'org B''s record of a tenant not linked to the deleted account is untouched');
select is((select phone_e164 from public.tenant_conversations where id = 'd2310000-0000-0000-0000-0000000000f2'),
  '+27830000001', 'and org B''s conversation keeps its number');

-- 3. Account deletion of user 2 (linked in BOTH organisations): both are redacted (scoping is not a loophole).
update auth.users set email = 'deleted-d2310000-0000-0000-0000-000000000002@deleted.proplyst.invalid', banned_until = now() + interval '100 years'
 where id = 'd2310000-0000-0000-0000-000000000002';
select is((public.anonymise_deleted_account_conversations('d2310000-0000-0000-0000-000000000002') ->> 'tenants')::int, 2,
  'a person linked in two organisations has both tenant records anonymised');
select is((select count(*)::int from public.whatsapp_messages where body in ('Both A', 'Both B')), 0,
  'and their WhatsApp log content is redacted in both organisations');

select * from finish();
rollback;
