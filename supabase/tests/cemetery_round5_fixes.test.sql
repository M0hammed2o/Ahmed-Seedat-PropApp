-- Migration 211 (+ corrected 210 guard): regression tests for the independent verifier's round-5 findings
-- (2026-11-18). The two-session concurrency check (F1) is a separate script: supabase/tests/manual/
-- statements_concurrency.sh (pgTAP runs in one session).

begin;
select plan(6);

insert into auth.users (id, email) values
  ('eb000000-0000-0000-0000-000000000001', 'round5-manager@test.propertyvault.example');
insert into public.organizations (id, legal_name, org_type, status, cemetery_enabled) values
  ('eb1a0000-0000-0000-0000-00000000000a', 'Round5 Org', 'agency', 'active', true);
insert into public.organization_members (org_id, user_id, role, status, joined_at) values
  ('eb1a0000-0000-0000-0000-00000000000a', 'eb000000-0000-0000-0000-000000000001', 'manager', 'active', now());
insert into public.cemetery_purchasers (id, org_id, full_name) values
  ('eb3c0000-0000-0000-0000-000000000001', 'eb1a0000-0000-0000-0000-00000000000a', 'Voided Later'),
  ('eb3c0000-0000-0000-0000-000000000002', 'eb1a0000-0000-0000-0000-00000000000a', 'Quiet Month');
create temporary table q on commit drop as
select date_trunc('month', public.cemetery_today() - interval '3 months')::date as m3,
       date_trunc('month', public.cemetery_today() - interval '2 months')::date as m2,
       date_trunc('month', public.cemetery_today() - interval '1 month')::date as m1;
grant select on q to authenticated;

set local role authenticated;
set local "request.jwt.claim.sub" = 'eb000000-0000-0000-0000-000000000001';
create temporary table v on commit drop as
select public.cemetery_invoice_manual('eb3c0000-0000-0000-0000-000000000001', '[{"description":"Grave","amount":300}]', 'test',
                                      (select m3 from q) + 4, (select m3 from q) + 30) as id;
select public.cemetery_invoice_manual('eb3c0000-0000-0000-0000-000000000002', '[{"description":"Grave","amount":500}]', 'test',
                                      (select m3 from q) + 4, (select m3 from q) + 30);
select public.cemetery_run_statements('eb1a0000-0000-0000-0000-00000000000a', (select m3 from q), false);
select public.cemetery_void_invoice((select id from v), 'Raised in error');   -- voided today, after every stated month
select public.cemetery_run_statements('eb1a0000-0000-0000-0000-00000000000a', (select m2 from q), false);
select public.cemetery_run_statements('eb1a0000-0000-0000-0000-00000000000a', (select m1 from q), false);

-- ===== F3: a void appears on the statement whose period contains it, never earlier =====
select is(
  (select count(*)::int from public.cemetery_statements s, jsonb_array_elements(s.lines) l
    where s.purchaser_id = 'eb3c0000-0000-0000-0000-000000000001' and l ->> 'label' = 'Invoice voided'),
  0, 'a void made this month is not shown on any earlier month''s statement'
);
select results_eq(
  $$ select to_char(period, 'YYYY-MM'), closing_balance from public.cemetery_statements
      where purchaser_id = 'eb3c0000-0000-0000-0000-000000000001' order by period $$,
  $$ values (to_char((select m3 from q), 'YYYY-MM'), 300::numeric), (to_char((select m2 from q), 'YYYY-MM'), 300::numeric),
            (to_char((select m1 from q), 'YYYY-MM'), 300::numeric) $$,
  'the month-end balances stay as they were on those dates (the invoice was still owed)'
);
select is(
  public.cemetery_statement_lines('eb3c0000-0000-0000-0000-000000000001', date_trunc('month', public.cemetery_today())::date,
                                  (date_trunc('month', public.cemetery_today()) + interval '1 month - 1 day')::date, false) -> 0 ->> 'label',
  'Invoice voided', 'the void is waiting for the statement of the month it happened in'
);

-- ===== F2: a quiet month records no items and is not mistaken for a pre-209 statement =====
select is(
  (select jsonb_build_array(opening_balance, jsonb_array_length(lines),
                            (select count(*) from public.cemetery_statement_items i where i.statement_id = s.id))
     from public.cemetery_statements s where purchaser_id = 'eb3c0000-0000-0000-0000-000000000002' and period = (select m2 from q)),
  '[500.00, 0, 0]'::jsonb, 'a quiet month carries the balance forward and records nothing'
);
reset role;
select is(
  (select count(*)::int from public.cemetery_statements s
    where s.org_id = 'eb1a0000-0000-0000-0000-00000000000a'
      and not exists (select 1 from public.cemetery_statements e where e.purchaser_id = s.purchaser_id and e.period < s.period)
      and not exists (select 1 from public.cemetery_statement_items i where i.statement_id = s.id)
      and (s.opening_balance <> 0 or jsonb_array_length(s.lines) > 0)),
  0, 'the corrected 210 guard (first statements only) does not flag it'
);

-- ===== F4: references are trimmed when recorded, as when reserved =====
insert into public.ai_org_budgets (org_id, enabled, monthly_allowance_zar, requests_per_minute, requests_per_day, max_output_tokens)
values ('eb1a0000-0000-0000-0000-00000000000a', true, 100, 50, 500, 400);
select public.ai_reserve_call('eb1a0000-0000-0000-0000-00000000000a', 'test', 'mock', ' padref ');
select public.ai_record_usage('eb1a0000-0000-0000-0000-00000000000a', 'test', 'mock', 'ok', 10, 10, 0, 0, ' padref ');
select is(
  (select jsonb_build_array((select count(*) from public.ai_call_reservations where org_id = 'eb1a0000-0000-0000-0000-00000000000a'),
                            (select request_ref from public.ai_usage_ledger where org_id = 'eb1a0000-0000-0000-0000-00000000000a' and status = 'ok'))),
  '[0, "padref"]'::jsonb, 'a padded reference settles its reservation and is recorded trimmed'
);

select * from finish();
rollback;
