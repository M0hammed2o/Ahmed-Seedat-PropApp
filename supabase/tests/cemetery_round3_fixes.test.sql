-- Migration 209: regression tests for the independent verifier's round-3 findings (2026-11-18). Before 209 each
-- assertion failed.

begin;
select plan(18);

insert into auth.users (id, email) values
  ('e9000000-0000-0000-0000-000000000001', 'round3-manager@test.propertyvault.example');
insert into public.organizations (id, legal_name, org_type, status, cemetery_enabled) values
  ('e91a0000-0000-0000-0000-00000000000a', 'Round3 Org', 'agency', 'active', true);
insert into public.organization_members (org_id, user_id, role, status, joined_at) values
  ('e91a0000-0000-0000-0000-00000000000a', 'e9000000-0000-0000-0000-000000000001', 'manager', 'active', now());
insert into public.cemetery_purchasers (id, org_id, full_name, phone_e164, email, preferred_channel) values
  ('e93c0000-0000-0000-0000-000000000001', 'e91a0000-0000-0000-0000-00000000000a', 'Late Payment', null, null, 'none'),
  ('e93c0000-0000-0000-0000-000000000002', 'e91a0000-0000-0000-0000-00000000000a', 'Voided Invoice', null, null, 'none'),
  ('e93c0000-0000-0000-0000-000000000003', 'e91a0000-0000-0000-0000-00000000000a', 'Blocked Everywhere', '+27831230003', 'blocked@test.propertyvault.example', 'none');
create temporary table m on commit drop as
select date_trunc('month', public.cemetery_today() - interval '2 months')::date as m2,
       date_trunc('month', public.cemetery_today() - interval '1 month')::date as m1;
grant select on m to authenticated;

set local role authenticated;
set local "request.jwt.claim.sub" = 'e9000000-0000-0000-0000-000000000001';
select public.cemetery_invoice_manual('e93c0000-0000-0000-0000-000000000001', '[{"description":"Grave","amount":1000}]', 'test',
                                      (select m2 from m) + 4, (select m2 from m) + 30);
create temporary table voided on commit drop as
select public.cemetery_invoice_manual('e93c0000-0000-0000-0000-000000000002', '[{"description":"Grave","amount":700}]', 'test',
                                      (select m2 from m) + 4, (select m2 from m) + 30) as id;
select public.cemetery_run_statements('e91a0000-0000-0000-0000-00000000000a', (select m2 from m), false);

-- ===== F1: late payment and later void appear on the next statement =====
-- A cash receipt dated in the stated month, recorded afterwards; and a void of an invoice already stated.
select public.cemetery_record_ledger_payment('e93c0000-0000-0000-0000-000000000001', 400, (select m2 from m) + 20, 'cash', 'cash_receipt', 'CR 901');
select public.cemetery_void_invoice((select id from voided), 'Raised in error');
select public.cemetery_run_statements('e91a0000-0000-0000-0000-00000000000a', (select m1 from m), false);
select results_eq(
  $$ select opening_balance, payments, closing_balance from public.cemetery_statements
      where purchaser_id = 'e93c0000-0000-0000-0000-000000000001' order by period $$,
  $$ values (0::numeric, 0::numeric, 1000::numeric), (1000::numeric, 400::numeric, 600::numeric) $$,
  'the late payment is on the next statement, which opens at the previous closing'
);
select is(
  (select l from public.cemetery_statements s, jsonb_array_elements(s.lines) l
    where s.purchaser_id = 'e93c0000-0000-0000-0000-000000000001' and s.period = (select m1 from m)) - 'date' - 'ref' - 'item_id' - 'item_kind' - 'counted_as',
  '{"label": "Payment", "amount": -400.00, "adjustment": true}'::jsonb,
  'it is marked as belonging to an earlier month'
);
select results_eq(
  $$ select opening_balance, credits, closing_balance from public.cemetery_statements
      where purchaser_id = 'e93c0000-0000-0000-0000-000000000002' order by period $$,
  $$ values (0::numeric, 0::numeric, 700::numeric), (700::numeric, 0::numeric, 700::numeric) $$,
  'a void made this month leaves last month''s balance as it was on that date (211: a void is stated in its own month)'
);
select is(
  (select l ->> 'label' || ' ' || (l ->> 'amount') from jsonb_array_elements(
     public.cemetery_statement_lines('e93c0000-0000-0000-0000-000000000002', date_trunc('month', public.cemetery_today())::date,
                                  (date_trunc('month', public.cemetery_today()) + interval '1 month - 1 day')::date, false)) l),
  'Invoice voided -700.00', 'the reversing line is waiting for this month''s statement and says what happened'
);
select is(
  (select count(*)::int from public.cemetery_statements s
    where s.org_id = 'e91a0000-0000-0000-0000-00000000000a' and s.period = (select m1 from m)
      and s.opening_balance <> (select p.closing_balance from public.cemetery_statements p
                                 where p.purchaser_id = s.purchaser_id and p.period < s.period order by p.period desc limit 1)),
  0, 'every statement opens at its customer''s previous closing'
);
select ok(
  not exists (select 1 from public.cemetery_statements s
               where s.purchaser_id = 'e93c0000-0000-0000-0000-000000000001' and s.period = (select m2 from m)
                 and s.payments <> 0),
  'the earlier statement itself stays exactly as it was sent'
);
-- Statement totals still reconcile line by line.
select is(
  (select count(*)::int from public.cemetery_statements s
    where s.closing_balance <> s.opening_balance + coalesce((select sum((l ->> 'amount')::numeric) from jsonb_array_elements(s.lines) l), 0)),
  0, 'opening + lines = closing on every statement'
);

-- ===== F2: both channels blocked -> print list =====
reset role;
insert into public.cemetery_channel_blocks (org_id, channel, address) values
  ('e91a0000-0000-0000-0000-00000000000a', 'sms', '+27831230003'),
  ('e91a0000-0000-0000-0000-00000000000a', 'email', 'blocked@test.propertyvault.example');
set local role authenticated;
set local "request.jwt.claim.sub" = 'e9000000-0000-0000-0000-000000000001';
select public.cemetery_invoice_manual('e93c0000-0000-0000-0000-000000000003', '[{"description":"Grave","amount":150}]', 'test',
                                      public.cemetery_today() - 400, public.cemetery_today() - 370);
create temporary table m3 on commit drop as select date_trunc('month', public.cemetery_today() - interval '3 months')::date as m;
grant select on m3 to authenticated;
select public.cemetery_run_statements('e91a0000-0000-0000-0000-00000000000a', (select m from m3), false);
select is(
  (select m.status from public.cemetery_messages m join public.cemetery_statements s on s.message_id = m.id
    where s.purchaser_id = 'e93c0000-0000-0000-0000-000000000003'),
  'blocked', 'the SMS statement is blocked (STOP)'
);
select is(public.cemetery_queue_statement_fallbacks('e91a0000-0000-0000-0000-00000000000a'), '{"queued": 0, "to_print": 1}'::jsonb,
          'e-mail is also blocked, so the statement goes to the print list instead of a blocked e-mail');
select is(
  (select needs_print from public.cemetery_statement_delivery('e91a0000-0000-0000-0000-00000000000a', (select m from m3))
    where full_name = 'Blocked Everywhere'),
  true, 'and staff see it on the print list'
);
-- A fallback that fails at the provider also lands on the print list.
reset role;
delete from public.cemetery_channel_blocks where org_id = 'e91a0000-0000-0000-0000-00000000000a' and channel = 'email';
insert into public.cemetery_purchasers (id, org_id, full_name, phone_e164, email, preferred_channel) values
  ('e93c0000-0000-0000-0000-000000000004', 'e91a0000-0000-0000-0000-00000000000a', 'Fallback Fails', '+27831230004', 'fb@test.propertyvault.example', 'whatsapp');
set local role authenticated;
set local "request.jwt.claim.sub" = 'e9000000-0000-0000-0000-000000000001';
select public.cemetery_invoice_manual('e93c0000-0000-0000-0000-000000000004', '[{"description":"Grave","amount":150}]', 'test',
                                      (select m from m3) + 3, (select m from m3) + 30);
reset role;
-- Statements for that month already exist for others; the new customer is added by a re-run.
set local role authenticated;
set local "request.jwt.claim.sub" = 'e9000000-0000-0000-0000-000000000001';
select public.cemetery_run_statements('e91a0000-0000-0000-0000-00000000000a', (select m from m3), false);
reset role;
update public.cemetery_messages set status = 'failed', attempts = 5
 where id = (select message_id from public.cemetery_statements where purchaser_id = 'e93c0000-0000-0000-0000-000000000004');
set local role authenticated;
set local "request.jwt.claim.sub" = 'e9000000-0000-0000-0000-000000000001';
select public.cemetery_queue_statement_fallbacks('e91a0000-0000-0000-0000-00000000000a');
reset role;
update public.cemetery_messages set status = 'failed', attempts = 5
 where id = (select fallback_message_id from public.cemetery_statements where purchaser_id = 'e93c0000-0000-0000-0000-000000000004');
set local role authenticated;
set local "request.jwt.claim.sub" = 'e9000000-0000-0000-0000-000000000001';
select is(
  (select jsonb_build_array(channel, fallback_channel, fallback_delivery, needs_print)
     from public.cemetery_statement_delivery('e91a0000-0000-0000-0000-00000000000a', (select m from m3)) where full_name = 'Fallback Fails'),
  '["whatsapp", "sms", "failed", true]'::jsonb, 'a failed fallback is on the print list'
);

-- ===== F3: no truncate =====
reset role;
select throws_like($$ truncate public.cemetery_statements cascade $$, 'cemetery_history_immutable%', 'TRUNCATE (even CASCADE) of statements is refused');
set local role service_role;
select throws_ok($$ truncate public.cemetery_statement_runs $$, '42501', null, 'the service role has no TRUNCATE privilege');
reset role;

-- ===== F4 / F5: AI reservations =====
insert into public.ai_org_budgets (org_id, enabled, monthly_allowance_zar, requests_per_minute, requests_per_day, max_output_tokens)
values ('e91a0000-0000-0000-0000-00000000000a', true, 100, 50, 500, 400);
select is(public.ai_reserve_call('e91a0000-0000-0000-0000-00000000000a', 'test', 'claude-haiku-5-5', 'ref-1') ->> 'allowed', 'true', 'first use of a reference');
select is(public.ai_reserve_call('e91a0000-0000-0000-0000-00000000000a', 'test', 'claude-haiku-5-5', 'ref-1') ->> 'reason', 'duplicate_request',
          'the same reference while in flight is refused');
update public.ai_model_prices set active = false where model = 'claude-haiku-5-5';
select ok((public.ai_record_usage('e91a0000-0000-0000-0000-00000000000a', 'test', 'claude-haiku-5-5', 'ok', 100000, 1000, 0, 0, 'ref-1') ->> 'cost_zar')::numeric > 0,
          'a call in flight when its price was switched off is recorded at the reserved price');
select is(public.ai_reserve_call('e91a0000-0000-0000-0000-00000000000a', 'test', 'mock', 'ref-1') ->> 'reason', 'duplicate_request',
          'a reference already recorded cannot be reused');
select results_eq(
  $$ select (public.ai_record_usage('e91a0000-0000-0000-0000-00000000000a', 'test', 'mock', 'ok', 999999, 999999, 0, 0, 'ref-1') ->> 'replayed')::boolean,
            (select count(*)::int from public.ai_usage_ledger where org_id = 'e91a0000-0000-0000-0000-00000000000a' and request_ref = 'ref-1') $$,
  $$ values (true, 1) $$,
  'recording the same reference again replays the recorded cost and adds nothing'
);

select * from finish();
rollback;
