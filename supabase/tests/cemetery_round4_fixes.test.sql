-- Migration 210: regression tests for the independent verifier's round-4 findings (2026-11-18): running a month earlier
-- than a customer's latest statement must neither split the balance chain nor fail the run; void flags; request refs.

begin;
select plan(9);

insert into auth.users (id, email) values
  ('ea000000-0000-0000-0000-000000000001', 'round4-manager@test.propertyvault.example');
insert into public.organizations (id, legal_name, org_type, status, cemetery_enabled) values
  ('ea1a0000-0000-0000-0000-00000000000a', 'Round4 Org', 'agency', 'active', true);
insert into public.organization_members (org_id, user_id, role, status, joined_at) values
  ('ea1a0000-0000-0000-0000-00000000000a', 'ea000000-0000-0000-0000-000000000001', 'manager', 'active', now());
insert into public.cemetery_purchasers (id, org_id, full_name) values
  ('ea3c0000-0000-0000-0000-000000000001', 'ea1a0000-0000-0000-0000-00000000000a', 'Chain Customer'),
  ('ea3c0000-0000-0000-0000-000000000002', 'ea1a0000-0000-0000-0000-00000000000a', 'Late First Statement');
create temporary table mm on commit drop as
select date_trunc('month', public.cemetery_today() - interval '4 months')::date as m4,
       date_trunc('month', public.cemetery_today() - interval '3 months')::date as m3,
       date_trunc('month', public.cemetery_today() - interval '2 months')::date as m2,
       date_trunc('month', public.cemetery_today() - interval '1 month')::date as m1;
grant select on mm to authenticated;

set local role authenticated;
set local "request.jwt.claim.sub" = 'ea000000-0000-0000-0000-000000000001';
-- Chain Customer: R1000 in m4 (run m4), R200 in m2 (run m2, m3 skipped), then R300 paid dated m3 recorded late.
select public.cemetery_invoice_manual('ea3c0000-0000-0000-0000-000000000001', '[{"description":"Grave","amount":1000}]', 'test', (select m4 from mm) + 4, (select m4 from mm) + 30);
select public.cemetery_run_statements('ea1a0000-0000-0000-0000-00000000000a', (select m4 from mm), false);
select public.cemetery_invoice_manual('ea3c0000-0000-0000-0000-000000000001', '[{"description":"Grave","amount":200}]', 'test', (select m2 from mm) + 4, (select m2 from mm) + 30);
-- Late First Statement: invoices dated m3 and m2; its first statement is m2.
create temporary table to_void on commit drop as
select public.cemetery_invoice_manual('ea3c0000-0000-0000-0000-000000000002', '[{"description":"Grave","amount":100}]', 'test', (select m3 from mm) + 4, (select m3 from mm) + 30) as id;
select public.cemetery_invoice_manual('ea3c0000-0000-0000-0000-000000000002', '[{"description":"Grave","amount":50}]', 'test', (select m2 from mm) + 4, (select m2 from mm) + 30);
select public.cemetery_run_statements('ea1a0000-0000-0000-0000-00000000000a', (select m2 from mm), false);
select public.cemetery_record_ledger_payment('ea3c0000-0000-0000-0000-000000000001', 300, (select m3 from mm) + 9, 'cash', 'cash_receipt', 'CR 1001');

-- ===== 1 / 2: running the earlier month m3 now =====
select is(
  public.cemetery_run_statements('ea1a0000-0000-0000-0000-00000000000a', (select m3 from mm), false) ->> 'skipped_later_statement',
  '2', 'customers who already have a later statement are skipped, and the run does not fail'
);
select is((select count(*)::int from public.cemetery_statements where period = (select m3 from mm)), 0,
          'no statement is produced behind a later one');
select public.cemetery_void_invoice((select id from to_void), 'Raised in error');
select public.cemetery_run_statements('ea1a0000-0000-0000-0000-00000000000a', (select m1 from mm), false);
select results_eq(
  $$ select to_char(period, 'YYYY-MM'), opening_balance, closing_balance from public.cemetery_statements
      where purchaser_id = 'ea3c0000-0000-0000-0000-000000000001' order by period $$,
  $$ values (to_char((select m4 from mm), 'YYYY-MM'), 0::numeric, 1000::numeric),
            (to_char((select m2 from mm), 'YYYY-MM'), 1000::numeric, 1200::numeric),
            (to_char((select m1 from mm), 'YYYY-MM'), 1200::numeric, 900::numeric) $$,
  'the chain holds and the late payment lands on the next statement: 1000 + 200 - 300 = 900'
);
select is(
  (select closing_balance from public.cemetery_statements where purchaser_id = 'ea3c0000-0000-0000-0000-000000000001' and period = (select m1 from mm)),
  (select sum(case when kind = 'invoice' then gross_total else -gross_total end) from public.cemetery_invoices
    where purchaser_id = 'ea3c0000-0000-0000-0000-000000000001' and status = 'issued')
  - (select coalesce(sum(amount), 0) from public.cemetery_ledger_payments where purchaser_id = 'ea3c0000-0000-0000-0000-000000000001'),
  'the latest closing equals the true ledger balance'
);
select results_eq(
  $$ select opening_balance, closing_balance from public.cemetery_statements
      where purchaser_id = 'ea3c0000-0000-0000-0000-000000000002' order by period $$,
  $$ values (100::numeric, 150::numeric), (150::numeric, 150::numeric) $$,
  'a first statement opening from earlier items; a void made this month does not change last month (211)'
);
select is(
  (select count(*)::int from public.cemetery_statements s
    where s.org_id = 'ea1a0000-0000-0000-0000-00000000000a'
      and s.opening_balance <> coalesce((select p.closing_balance from public.cemetery_statements p
                                          where p.purchaser_id = s.purchaser_id and p.period < s.period order by p.period desc limit 1),
                                        s.opening_balance)),
  0, 'every opening equals the previous closing'
);

-- ===== 5: a void after the period is not labelled "earlier month" =====
select is(
  (select (l ->> 'adjustment')::boolean from jsonb_array_elements(
     public.cemetery_statement_lines('ea3c0000-0000-0000-0000-000000000002', date_trunc('month', public.cemetery_today())::date,
                                  (date_trunc('month', public.cemetery_today()) + interval '1 month - 1 day')::date, false)) l
    where l ->> 'label' = 'Invoice voided'),
  false, 'the void, stated in the month it happened, is not marked as belonging to an earlier month'
);

-- ===== 3: the first statement's opening equals what it recorded as counted =====
select is(
  (select s.opening_balance from public.cemetery_statements s
    where s.purchaser_id = 'ea3c0000-0000-0000-0000-000000000002' and s.period = (select m2 from mm)),
  (select coalesce(sum(case when i.kind = 'invoice' then i.gross_total else -i.gross_total end), 0)
     from public.cemetery_statement_items c join public.cemetery_invoices i on i.id = c.item_id
     join public.cemetery_statements s on s.id = c.statement_id
    where s.purchaser_id = 'ea3c0000-0000-0000-0000-000000000002' and s.period = (select m2 from mm)
      and c.item_kind = 'invoice' and i.issue_date < (select m2 from mm)),
  'the first statement''s opening is the sum of exactly the items it recorded'
);

-- ===== 6: long request references are refused =====
reset role;
select throws_like(
  $$ select public.ai_reserve_call('ea1a0000-0000-0000-0000-00000000000a', 'test', 'mock', repeat('x', 150)) $$,
  'ai_invalid_request_ref%', 'a request reference longer than 120 characters is refused'
);

select * from finish();
rollback;
