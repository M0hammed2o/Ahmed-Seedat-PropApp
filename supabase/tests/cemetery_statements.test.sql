-- Migration 207: monthly statements. One frozen statement per customer per ended month (activity or balance only);
-- SMS by default (no smartphone needed), preferred channel when on record, print list without contact; delivered
-- through the outbox; one fallback after a failed / blocked message; immutable; roles and isolation.

begin;
select plan(24);

insert into auth.users (id, email) values
  ('e7000000-0000-0000-0000-000000000001', 'stmt-manager@test.propertyvault.example'),
  ('e7000000-0000-0000-0000-000000000002', 'stmt-accountant@test.propertyvault.example'),
  ('e7000000-0000-0000-0000-000000000003', 'stmt-otherorg@test.propertyvault.example');
insert into public.organizations (id, legal_name, trading_name, org_type, status, cemetery_enabled) values
  ('e71a0000-0000-0000-0000-00000000000a', 'Statement Org A (Pty) Ltd', 'Example Park Test', 'agency', 'active', true),
  ('e71a0000-0000-0000-0000-00000000000b', 'Statement Org B', null, 'agency', 'active', true);
insert into public.organization_members (org_id, user_id, role, status, joined_at) values
  ('e71a0000-0000-0000-0000-00000000000a', 'e7000000-0000-0000-0000-000000000001', 'manager', 'active', now()),
  ('e71a0000-0000-0000-0000-00000000000a', 'e7000000-0000-0000-0000-000000000002', 'accountant', 'active', now()),
  ('e71a0000-0000-0000-0000-00000000000b', 'e7000000-0000-0000-0000-000000000003', 'principal', 'active', now());
insert into public.cemetery_purchasers (id, org_id, full_name, phone_e164, email, preferred_channel, preferred_language) values
  ('e73c0000-0000-0000-0000-000000000001', 'e71a0000-0000-0000-0000-00000000000a', 'A Sms Default', '+27831110001', null, 'none', 'en'),
  ('e73c0000-0000-0000-0000-000000000002', 'e71a0000-0000-0000-0000-00000000000a', 'B Email Pref', '+27831110002', 'b@test.propertyvault.example', 'email', 'en'),
  ('e73c0000-0000-0000-0000-000000000003', 'e71a0000-0000-0000-0000-00000000000a', 'C WhatsApp Zulu', '+27831110003', null, 'whatsapp', 'zu'),
  ('e73c0000-0000-0000-0000-000000000004', 'e71a0000-0000-0000-0000-00000000000a', 'D No Contact', null, null, 'none', 'en'),
  ('e73c0000-0000-0000-0000-000000000005', 'e71a0000-0000-0000-0000-00000000000a', 'E Nothing Due', '+27831110005', null, 'none', 'en'),
  ('e73c0000-0000-0000-0000-000000000006', 'e71a0000-0000-0000-0000-00000000000a', 'F Archived', '+27831110006', null, 'none', 'en');

create temporary table sx on commit drop as
select date_trunc('month', public.cemetery_today() - interval '1 month')::date as m,
       (date_trunc('month', public.cemetery_today() - interval '1 month') + interval '9 days')::date as d10,
       (date_trunc('month', public.cemetery_today() - interval '2 months') + interval '4 days')::date as before;
grant select on sx to authenticated;

set local role authenticated;
set local "request.jwt.claim.sub" = 'e7000000-0000-0000-0000-000000000001';
-- A: R300 owed from before the month; R600 invoiced and R500 paid in the month -> closing R400.
select public.cemetery_invoice_manual('e73c0000-0000-0000-0000-000000000001', '[{"description":"Old charge","amount":300}]', 'test',
                                      (select before from sx), (select before from sx) + 30);
select public.cemetery_invoice_manual('e73c0000-0000-0000-0000-000000000001', '[{"description":"Extra digging","amount":600}]', 'test',
                                      (select d10 from sx), (select d10 from sx) + 30);
select public.cemetery_record_ledger_payment('e73c0000-0000-0000-0000-000000000001', 500, (select d10 from sx) + 2, 'cash', 'cash_receipt', 'CR 701');
-- B, C, D: one R150 invoice each in the month. F: archived with a balance. E: nothing.
select public.cemetery_invoice_manual(id, '[{"description":"Grave maintenance","amount":150}]', 'test', (select d10 from sx), (select d10 from sx) + 30)
  from public.cemetery_purchasers where id in ('e73c0000-0000-0000-0000-000000000002', 'e73c0000-0000-0000-0000-000000000003',
                                               'e73c0000-0000-0000-0000-000000000004', 'e73c0000-0000-0000-0000-000000000006');
reset role;
update public.cemetery_purchasers set archived_at = now() where id = 'e73c0000-0000-0000-0000-000000000006';
set local role authenticated;
set local "request.jwt.claim.sub" = 'e7000000-0000-0000-0000-000000000001';

-- ===== Dry run and guards =====
select results_eq(
  $$ select (r ->> 'statements')::int, r -> 'by_channel', (r ->> 'dry_run')::boolean
       from (select public.cemetery_run_statements('e71a0000-0000-0000-0000-00000000000a', (select m from sx)) r) x $$,
  $$ values (4, '{"sms": 1, "email": 1, "print": 1, "whatsapp": 1}'::jsonb, true) $$,
  'dry run: four customers with activity; nothing for the customer with nothing due or the archived one'
);
select is((select count(*)::int from public.cemetery_statements), 0, 'a dry run produces nothing');
select throws_like(
  $$ select public.cemetery_run_statements('e71a0000-0000-0000-0000-00000000000a', date_trunc('month', public.cemetery_today())::date, false) $$,
  'cemetery_period_open%', 'the current month cannot be stated before it ends'
);

-- ===== Run =====
select is(
  (public.cemetery_run_statements('e71a0000-0000-0000-0000-00000000000a', (select m from sx), false) ->> 'statements')::int,
  4, 'the run produces four statements'
);
select results_eq(
  $$ select opening_balance, charges, credits, payments, closing_balance, jsonb_array_length(lines), channel
       from public.cemetery_statements where purchaser_id = 'e73c0000-0000-0000-0000-000000000001' $$,
  $$ values (300::numeric, 600::numeric, 0::numeric, 500::numeric, 400::numeric, 2, 'sms'::text) $$,
  'A: opening, month charges and payments, closing; SMS by default'
);
select results_eq(
  $$ select h.full_name, s.channel, s.address, m.channel, m.status, m.purpose
       from public.cemetery_statements s join public.cemetery_purchasers h on h.id = s.purchaser_id
       left join public.cemetery_messages m on m.id = s.message_id order by h.full_name $$,
  $$ values ('A Sms Default'::text, 'sms'::text, '+27831110001'::text, 'sms'::text, 'queued'::text, 'transactional'::text),
            ('B Email Pref', 'email', 'b@test.propertyvault.example', 'email', 'queued', 'transactional'),
            ('C WhatsApp Zulu', 'whatsapp', '+27831110003', 'whatsapp', 'queued', 'transactional'),
            ('D No Contact', 'print', null, null, null, null) $$,
  'each statement is queued on its channel as a transactional message; no contact goes on the print list'
);
select ok(
  (select m.body from public.cemetery_messages m join public.cemetery_statements s on s.message_id = m.id
    where s.purchaser_id = 'e73c0000-0000-0000-0000-000000000001')
  = 'Example Park Test statement ' || to_char((select m from sx), 'FMMonth YYYY') || ': opening R300.00, charges R600.00, paid R500.00, amount due R400.00. Queries: reply STAFF.',
  'the SMS is one short summary with the month totals and the balance'
);
select ok(
  length((select m.body from public.cemetery_messages m join public.cemetery_statements s on s.message_id = m.id
           where s.purchaser_id = 'e73c0000-0000-0000-0000-000000000001')) <= 306,
  'the SMS fits in two segments'
);
select ok(
  (select m.body from public.cemetery_messages m join public.cemetery_statements s on s.message_id = m.id
    where s.purchaser_id = 'e73c0000-0000-0000-0000-000000000003') like 'Example Park Test - isitatimende sika-%Ibhalansi ekugcineni: imali okufanele uyikhokhe R150.00.%',
  'the WhatsApp statement is in the customer''s language (isiZulu) and lists the month'
);
select ok(
  (select m.body from public.cemetery_messages m join public.cemetery_statements s on s.message_id = m.id
    where s.purchaser_id = 'e73c0000-0000-0000-0000-000000000002') ~ 'Invoice [A-Z]+-[0-9]+ R150\.00',
  'the e-mail statement lists each transaction'
);
select is(
  (public.cemetery_run_statements('e71a0000-0000-0000-0000-00000000000a', (select m from sx), false) ->> 'already_produced')::int,
  4, 'running the month again produces no duplicates'
);
select is((select count(*)::int from public.cemetery_statements), 4, 'still four statements');
select is((select count(*)::int from public.cemetery_messages where template_key = 'monthly_statement'), 3, 'and still three messages');

-- ===== Immutability =====
reset role;
select throws_like(
  $$ update public.cemetery_statements set closing_balance = 0, opening_balance = -400 where purchaser_id = 'e73c0000-0000-0000-0000-000000000001' $$,
  'cemetery_history_immutable%', 'a statement cannot be rewritten'
);
select throws_like(
  $$ delete from public.cemetery_statements where purchaser_id = 'e73c0000-0000-0000-0000-000000000001' $$,
  'cemetery_history_immutable%', 'a statement cannot be deleted'
);

-- ===== Delivery fallbacks =====
-- C's WhatsApp ends failed (after retries); A's number sent STOP on SMS (blocked); B's e-mail is delivered.
update public.cemetery_messages set status = 'failed', attempts = 5
 where id = (select message_id from public.cemetery_statements where purchaser_id = 'e73c0000-0000-0000-0000-000000000003');
update public.cemetery_messages set status = 'blocked', block_reason = 'Recipient sent STOP.'
 where id = (select message_id from public.cemetery_statements where purchaser_id = 'e73c0000-0000-0000-0000-000000000001');
update public.cemetery_messages set status = 'sent'
 where id = (select message_id from public.cemetery_statements where purchaser_id = 'e73c0000-0000-0000-0000-000000000002');
set local role authenticated;
set local "request.jwt.claim.sub" = 'e7000000-0000-0000-0000-000000000001';
select is(public.cemetery_queue_statement_fallbacks('e71a0000-0000-0000-0000-00000000000a'),
          '{"queued": 1, "to_print": 1}'::jsonb,
          'one fallback queued (WhatsApp -> SMS) and one to print (SMS blocked, no e-mail)');
select results_eq(
  $$ select full_name, channel, delivery, fallback_channel, fallback_delivery, needs_print
       from public.cemetery_statement_delivery('e71a0000-0000-0000-0000-00000000000a', (select m from sx)) $$,
  $$ values ('A Sms Default'::text, 'sms'::text, 'blocked'::text, 'print'::text, null::text, true),
            ('B Email Pref', 'email', 'sent', null, null, false),
            ('C WhatsApp Zulu', 'whatsapp', 'failed', 'sms', 'queued', false),
            ('D No Contact', 'print', null, null, null, true) $$,
  'staff see the delivery state of every statement and the print list'
);
select is(public.cemetery_queue_statement_fallbacks('e71a0000-0000-0000-0000-00000000000a'),
          '{"queued": 0, "to_print": 0}'::jsonb, 'a statement gets one fallback only');
select is(
  (select length(m.body) <= 306 from public.cemetery_messages m join public.cemetery_statements s on s.fallback_message_id = m.id
    where s.purchaser_id = 'e73c0000-0000-0000-0000-000000000003'),
  true, 'the SMS fallback uses the short SMS text'
);

-- ===== Roles and isolation =====
set local "request.jwt.claim.sub" = 'e7000000-0000-0000-0000-000000000002';
select is((select count(*)::int from public.cemetery_statements), 4, 'an accountant can read statements');
select throws_ok(
  $$ select public.cemetery_run_statements('e71a0000-0000-0000-0000-00000000000a', (select m from sx), false) $$,
  '42501', null, 'an accountant cannot run statements'
);
select throws_ok(
  $$ select public.cemetery_statement_text(s, 'x', 'sms') from public.cemetery_statements s limit 1 $$,
  '42501', null, 'the text builder is not callable by users'
);
set local "request.jwt.claim.sub" = 'e7000000-0000-0000-0000-000000000003';
select is((select count(*)::int from public.cemetery_statements), 0, 'another organisation sees no statements');
select throws_ok(
  $$ select public.cemetery_queue_statement_fallbacks('e71a0000-0000-0000-0000-00000000000a') $$,
  '42501', null, 'another organisation cannot trigger fallbacks here'
);

select * from finish();
rollback;
