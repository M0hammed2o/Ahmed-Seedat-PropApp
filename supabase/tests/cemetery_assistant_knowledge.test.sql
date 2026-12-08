-- Migration 212: approved answers (staff-written, per language, English fallback), availability counts, handover
-- reasons; server-only assistant functions; manager-only writes; tenant isolation.

begin;
select plan(16);

insert into auth.users (id, email) values
  ('ec000000-0000-0000-0000-000000000001', 'knowledge-manager@test.propertyvault.example'),
  ('ec000000-0000-0000-0000-000000000002', 'knowledge-accountant@test.propertyvault.example'),
  ('ec000000-0000-0000-0000-000000000003', 'knowledge-other@test.propertyvault.example');
insert into public.organizations (id, legal_name, org_type, status, cemetery_enabled) values
  ('ec1a0000-0000-0000-0000-00000000000a', 'Knowledge Org A', 'agency', 'active', true),
  ('ec1a0000-0000-0000-0000-00000000000b', 'Knowledge Org B', 'agency', 'active', true);
insert into public.organization_members (org_id, user_id, role, status, joined_at) values
  ('ec1a0000-0000-0000-0000-00000000000a', 'ec000000-0000-0000-0000-000000000001', 'manager', 'active', now()),
  ('ec1a0000-0000-0000-0000-00000000000a', 'ec000000-0000-0000-0000-000000000002', 'accountant', 'active', now()),
  ('ec1a0000-0000-0000-0000-00000000000b', 'ec000000-0000-0000-0000-000000000003', 'principal', 'active', now());
insert into public.cemeteries (id, org_id, name, is_demo) values
  ('ec1c0000-0000-0000-0000-00000000000a', 'ec1a0000-0000-0000-0000-00000000000a', 'Knowledge Park', true),
  ('ec1c0000-0000-0000-0000-00000000000b', 'ec1a0000-0000-0000-0000-00000000000b', 'Other Park', true);
insert into public.cemetery_sections (id, org_id, cemetery_id, code, name, sites_per_row) values
  ('ec2c0000-0000-0000-0000-00000000000a', 'ec1a0000-0000-0000-0000-00000000000a', 'ec1c0000-0000-0000-0000-00000000000a', 'K', 'Section K', 5),
  ('ec2c0000-0000-0000-0000-00000000000b', 'ec1a0000-0000-0000-0000-00000000000b', 'ec1c0000-0000-0000-0000-00000000000b', 'O', 'Section O', 5);
select public.cemetery_generate_sites('ec2c0000-0000-0000-0000-00000000000a', 5);
select public.cemetery_generate_sites('ec2c0000-0000-0000-0000-00000000000b', 9);
insert into public.cemetery_purchasers (id, org_id, full_name) values
  ('ec3c0000-0000-0000-0000-000000000001', 'ec1a0000-0000-0000-0000-00000000000a', 'Buyer');
select public.cemetery_record_sale((select id from public.cemetery_sites where reference = 'K-001'), 'ec3c0000-0000-0000-0000-000000000001',
                                   5000, public.cemetery_today() - 10, 0, 'eft', null, null);

-- ===== Staff write approved answers =====
set local role authenticated;
set local "request.jwt.claim.sub" = 'ec000000-0000-0000-0000-000000000001';
select lives_ok(
  $$ select public.cemetery_save_faq('ec1a0000-0000-0000-0000-00000000000a', 'opening_hours', 'en', 'When are you open?', 'Open daily 08:00-16:00.') $$,
  'a manager publishes an approved answer'
);
select lives_ok(
  $$ select public.cemetery_save_faq('ec1a0000-0000-0000-0000-00000000000a', 'opening_hours', 'zu', 'Nivula nini?', 'Sivula nsuku zonke 08:00-16:00.') $$,
  'and its isiZulu version'
);
select public.cemetery_save_faq('ec1a0000-0000-0000-0000-00000000000a', 'payment_options', 'en', 'How can I pay?', 'EFT to FNB; use your account number as reference.');
select public.cemetery_save_faq('ec1a0000-0000-0000-0000-00000000000a', 'old_topic', 'en', 'Old question', 'Old answer', false);
select is(
  (select approved_by from public.cemetery_assistant_faq where topic = 'opening_hours' and language = 'en'),
  'ec000000-0000-0000-0000-000000000001'::uuid, 'saving records who approved it'
);
set local "request.jwt.claim.sub" = 'ec000000-0000-0000-0000-000000000002';
select throws_ok(
  $$ select public.cemetery_save_faq('ec1a0000-0000-0000-0000-00000000000a', 'x_topic', 'en', 'Q?', 'A.') $$,
  '42501', null, 'an accountant cannot publish answers'
);
select is((select count(*)::int from public.cemetery_assistant_faq), 4, 'an accountant can read them');
set local "request.jwt.claim.sub" = 'ec000000-0000-0000-0000-000000000003';
select is((select count(*)::int from public.cemetery_assistant_faq), 0, 'another organisation sees none');
select throws_ok(
  $$ select public.cemetery_save_faq('ec1a0000-0000-0000-0000-00000000000a', 'x_topic', 'en', 'Q?', 'A.') $$,
  '42501', null, 'another organisation cannot publish here'
);
select throws_ok(
  $$ select public.cemetery_assistant_faq_answer(gen_random_uuid(), 'opening_hours', 'en') $$,
  '42501', null, 'the assistant functions are server-only'
);

-- ===== Assistant (service role) =====
reset role;
set local role service_role;
set local "request.jwt.claim.role" = 'service_role';
set local "request.jwt.claim.sub" = '';
select throws_like(
  $$ select public.cemetery_save_faq('ec1a0000-0000-0000-0000-00000000000a', 'seeded_hours', 'en', 'When open?', 'Invented hours') $$,
  'cemetery_faq_needs_staff%', 'the server cannot publish an answer on its own (no seeded or invented answers)'
);
select throws_ok(
  $$ insert into public.cemetery_assistant_faq (org_id, topic, language, question, answer)
     values ('ec1a0000-0000-0000-0000-00000000000a', 'seeded_hours', 'en', 'When open?', 'Invented hours') $$,
  '23514', null, 'nor can a direct write make an unapproved answer active'
);
create temporary table kc on commit drop as
select (public.cemetery_record_inbound('ec1a0000-0000-0000-0000-00000000000a', 'whatsapp', '+27827770001', 'hi', 'kn-1') ->> 'conversation_id')::uuid as id;
select results_eq(
  $$ select topic from public.cemetery_assistant_faq_topics((select id from kc)) order by topic $$,
  $$ values ('opening_hours'::text), ('payment_options') $$,
  'only active answers are offered to the assistant'
);
select is(public.cemetery_assistant_faq_answer((select id from kc), 'opening_hours', 'zu'), 'Sivula nsuku zonke 08:00-16:00.',
          'the answer comes in the customer''s language');
select is(public.cemetery_assistant_faq_answer((select id from kc), 'payment_options', 'zu'),
          'EFT to FNB; use your account number as reference.', 'English when there is no translation');
select is(public.cemetery_assistant_faq_answer((select id from kc), 'old_topic', 'en'), null::text, 'an inactive answer is never given');
select is(public.cemetery_assistant_availability((select id from kc)),
          '[{"section": "K", "cemetery": "Knowledge Park", "available": 4, "section_name": "Section K"}]'::jsonb,
          'availability counts the organisation''s own unsold plots only');
select public.cemetery_assistant_handover((select id from kc), 'bereavement');
select is((select state || ':' || handover_reason from public.cemetery_conversations where id = (select id from kc)),
          'handover:bereavement', 'a handover records why, for staff');

select * from finish();
rollback;
