-- Migration 208: regression tests for the independent verifier's round-2 findings (2026-11-18). Each block is the
-- verifier's reproduction; before 208 each assertion failed.

begin;
select plan(22);

insert into auth.users (id, email) values
  ('e8000000-0000-0000-0000-000000000001', 'round2-manager@test.propertyvault.example');
insert into public.organizations (id, legal_name, org_type, status, cemetery_enabled) values
  ('e81a0000-0000-0000-0000-00000000000a', 'Round2 Org A', 'agency', 'active', true),
  ('e81a0000-0000-0000-0000-00000000000b', 'Round2 Org B', 'agency', 'active', true);
insert into public.organization_members (org_id, user_id, role, status, joined_at) values
  ('e81a0000-0000-0000-0000-00000000000a', 'e8000000-0000-0000-0000-000000000001', 'manager', 'active', now()),
  ('e81a0000-0000-0000-0000-00000000000b', 'e8000000-0000-0000-0000-000000000001', 'manager', 'active', now());
insert into public.cemeteries (id, org_id, name, is_demo) values
  ('e81c0000-0000-0000-0000-00000000000a', 'e81a0000-0000-0000-0000-00000000000a', 'Round2 Park', true);
insert into public.cemetery_sections (id, org_id, cemetery_id, code, name, sites_per_row) values
  ('e82c0000-0000-0000-0000-00000000000a', 'e81a0000-0000-0000-0000-00000000000a', 'e81c0000-0000-0000-0000-00000000000a', 'Y', 'Section Y', 4);
insert into public.cemetery_purchasers (id, org_id, full_name, phone_e164) values
  ('e83c0000-0000-0000-0000-000000000001', 'e81a0000-0000-0000-0000-00000000000a', 'Alpha', '+27829990001'),
  ('e83c0000-0000-0000-0000-000000000002', 'e81a0000-0000-0000-0000-00000000000a', 'Beta', '+27829990002'),
  ('e83c0000-0000-0000-0000-000000000003', 'e81a0000-0000-0000-0000-00000000000a', 'PaidBefore', null),
  ('e83c0000-0000-0000-0000-000000000004', 'e81a0000-0000-0000-0000-00000000000a', 'PaidNothing', null),
  ('e83c0000-0000-0000-0000-000000000005', 'e81a0000-0000-0000-0000-00000000000a', 'OnTrack', null),
  ('e83c0000-0000-0000-0000-000000000006', 'e81a0000-0000-0000-0000-00000000000b', 'Other Org Debtor', null);
select public.cemetery_generate_sites('e82c0000-0000-0000-0000-00000000000a', 2);
create or replace function pg_temp.site(p_ref text) returns uuid language sql stable as
  $$ select id from public.cemetery_sites where reference = p_ref $$;
-- Migration 220 removed PUBLIC's default EXECUTE on new functions; these helpers are called as authenticated.
grant execute on function pg_temp.site(text) to authenticated;

create temporary table r2 on commit drop as select date_trunc('month', public.cemetery_today() - interval '3 months')::date as m0;
grant select on r2 to authenticated;

-- Y-001: sold to Alpha, cancelled, resold to Beta. Y-002: sold to Alpha with a confirmed charge, then cancelled.
select public.cemetery_record_sale(pg_temp.site('Y-001'), 'e83c0000-0000-0000-0000-000000000001', 5000, public.cemetery_today() - 200, 0, 'eft', null, null);
select public.cemetery_cancel_sale((select id from public.cemetery_sales where site_id = pg_temp.site('Y-001')), 'Test', public.cemetery_today() - 150);
select public.cemetery_record_sale(pg_temp.site('Y-001'), 'e83c0000-0000-0000-0000-000000000002', 5000, public.cemetery_today() - 140, 0, 'eft', null, null);
create temporary table old_sale on commit drop as
  select id from public.cemetery_sales where site_id = pg_temp.site('Y-001') and status <> 'active';
grant select on old_sale to authenticated;
select public.cemetery_record_sale(pg_temp.site('Y-002'), 'e83c0000-0000-0000-0000-000000000001', 5000, public.cemetery_today() - 200, 0, 'eft', null, null);

set local role authenticated;
set local "request.jwt.claim.sub" = 'e8000000-0000-0000-0000-000000000001';

-- ===== 2: a cancelled sale on a resold plot is refused, not re-pointed =====
select throws_like(
  $$ select public.cemetery_create_maintenance_plan('e83c0000-0000-0000-0000-000000000001', 'Grave maintenance', 150, 'monthly',
                                                    (select m0 from r2), (select id from old_sale)) $$,
  'cemetery_plot_not_sold%', 'the older create function refuses the previous buyer''s cancelled sale on a resold plot'
);
reset role;
select throws_like(
  $$ insert into public.cemetery_maintenance_plans (org_id, purchaser_id, sale_id, description, amount, frequency, start_date, status)
     values ('e81a0000-0000-0000-0000-00000000000a', 'e83c0000-0000-0000-0000-000000000001', (select id from old_sale), 'x', 150,
             'monthly', (select m0 from r2), 'pending') $$,
  'cemetery_plot_not_sold%', 'a direct insert naming the old sale is refused too'
);
select is((select count(*)::int from public.cemetery_maintenance_plans where site_id = pg_temp.site('Y-001')), 0,
          'no charge was created for the resold plot');
set local role authenticated;
set local "request.jwt.claim.sub" = 'e8000000-0000-0000-0000-000000000001';

-- ===== L1: a live plan whose sale was cancelled is flagged, not "internal" =====
select public.cemetery_confirm_maintenance_plans(array[public.cemetery_create_maintenance_plan(
  'e83c0000-0000-0000-0000-000000000001', 'Grave maintenance', 150, 'monthly', (select m0 from r2),
  (select id from public.cemetery_sales where site_id = pg_temp.site('Y-002') and status = 'active'))], 'Confirmed');
select public.cemetery_cancel_sale((select id from public.cemetery_sales where site_id = pg_temp.site('Y-002') and status = 'active'), 'Test', public.cemetery_today() - 1);
select is((select category from public.cemetery_maintenance_register('e81c0000-0000-0000-0000-00000000000a') where reference = 'Y-002'),
          'awaiting_confirmation', 'register: a live charge on a plot whose sale was cancelled needs attention');
select is((select issue from public.cemetery_maintenance_reconciliation('e81c0000-0000-0000-0000-00000000000a') where reference = 'Y-002'),
          'plan_on_unsold_plot', 'reconciliation names the problem');

-- ===== 1: an arrangement is up to date only if instalments not yet due cover what is owed =====
select public.cemetery_invoice_manual(id, '[{"description":"Grave","amount":5000}]', 'test', public.cemetery_today() - 120, public.cemetery_today() - 90)
  from public.cemetery_purchasers where full_name in ('PaidBefore', 'PaidNothing', 'OnTrack');
select public.cemetery_record_ledger_payment('e83c0000-0000-0000-0000-000000000003', 1000, public.cemetery_today() - 60, 'cash', 'cash_receipt', 'CR 801');
select public.cemetery_create_payment_plan(b.invoice_id, 0, 4, 'monthly', public.cemetery_today() - 5)
  from public.cemetery_invoice_balances b join public.cemetery_purchasers p on p.id = b.purchaser_id
 where p.full_name in ('PaidBefore', 'PaidNothing');
select public.cemetery_create_payment_plan(b.invoice_id, 0, 4, 'monthly', public.cemetery_today() + 5)
  from public.cemetery_invoice_balances b join public.cemetery_purchasers p on p.id = b.purchaser_id
 where p.full_name = 'OnTrack';
select results_eq(
  $$ select full_name, priority > 0 from public.cemetery_arrears() where full_name in ('OnTrack', 'PaidBefore', 'PaidNothing') order by full_name $$,
  $$ values ('OnTrack'::text, false), ('PaidBefore', true), ('PaidNothing', true) $$,
  'money paid before the arrangement does not count as instalments paid; an arrangement not yet started parks'
);
select public.cemetery_record_ledger_payment('e83c0000-0000-0000-0000-000000000003', 1000, public.cemetery_today(), 'cash', 'cash_receipt', 'CR 802');
select is((select priority from public.cemetery_arrears() where full_name = 'PaidBefore'), 0::numeric,
          'once the overdue instalment is paid the customer is parked');

-- ===== L2 / L3 =====
select throws_like(
  $$ insert into public.cemetery_collection_contacts (org_id, purchaser_id, channel, outcome, promise_date)
     values ('e81a0000-0000-0000-0000-00000000000a', 'e83c0000-0000-0000-0000-000000000004', 'phone', 'promise_to_pay', date '2099-12-31') $$,
  'cemetery_promise_date_invalid%', 'a promise far in the future cannot park a debtor indefinitely'
);
select public.cemetery_invoice_manual('e83c0000-0000-0000-0000-000000000006', '[{"description":"Grave","amount":100}]', 'test',
                                      public.cemetery_today() - 60, public.cemetery_today() - 30);
select is((select count(*)::int from public.cemetery_arrears() where full_name = 'Other Org Debtor'), 1,
          'a user in two organisations sees both in the unscoped function');
select is((select count(*)::int from public.cemetery_arrears_for_org('e81a0000-0000-0000-0000-00000000000a') where full_name = 'Other Org Debtor'), 0,
          'the per-organisation call list shows only that organisation');

-- ===== 3: verification ends when the number on record changes =====
-- (Grave-only verification here; the SMS-code step of migration 213 is tested in assistant_verification_code.)
reset role;
insert into public.cemetery_messaging_settings (org_id, assistant_verification)
values ('e81a0000-0000-0000-0000-00000000000a', 'grave_reference');
reset role;
set local role service_role;
set local "request.jwt.claim.role" = 'service_role';
set local "request.jwt.claim.sub" = '';
create temporary table cv on commit drop as
select (public.cemetery_record_inbound('e81a0000-0000-0000-0000-00000000000a', 'whatsapp', '+27829990002', 'hi', 'r2-1') ->> 'conversation_id')::uuid as id;
select is(public.cemetery_assistant_verify((select id from cv), 'Y-001') ->> 'verified', 'true', 'Beta verifies with the grave they hold');
update public.cemetery_purchasers set phone_e164 = '+27829990999' where id = 'e83c0000-0000-0000-0000-000000000002';
select is(public.cemetery_assistant_verified_holder((select id from cv)), null::uuid,
          'after the number on record changes, the old number is no longer verified');
select is(public.cemetery_assistant_verify((select id from cv), 'Y-001') ->> 'reason', 'no_customer_record',
          'and cannot verify again');
update public.cemetery_purchasers set phone_e164 = '+27829990002' where id = 'e83c0000-0000-0000-0000-000000000002';
update public.cemetery_conversations set verified_holder_id = purchaser_id, verified_at = null where id = (select id from cv);
select is(public.cemetery_assistant_verified_holder((select id from cv)), null::uuid, 'a verification without a time never counts');

-- ===== 4: the AI month starts at midnight South African time =====
reset role;
insert into public.ai_org_budgets (org_id, enabled, monthly_allowance_zar, hard_limit_zar, requests_per_minute, requests_per_day, max_output_tokens)
values ('e81a0000-0000-0000-0000-00000000000a', true, 100, null, 1, 1, 400);
insert into public.ai_usage_ledger (org_id, occurred_at, feature, model, status, cost_zar)
values ('e81a0000-0000-0000-0000-00000000000a', public.ai_period_start()::timestamp at time zone 'Africa/Johannesburg' + interval '1 minute',
        'test', 'mock', 'ok', 50);
select is(public.ai_month_spend('e81a0000-0000-0000-0000-00000000000a'), 50::numeric,
          'spend one minute after midnight SAST on the 1st counts in this month');
select is((select spent_zar from public.ai_usage_overview() where org_id = 'e81a0000-0000-0000-0000-00000000000a'), 50.00::numeric,
          'and in the platform overview');

-- ===== 5: calls in flight count against the limits =====
delete from public.ai_org_budgets where org_id = 'e81a0000-0000-0000-0000-00000000000a';
insert into public.ai_org_budgets (org_id, enabled, monthly_allowance_zar, requests_per_minute, requests_per_day, max_output_tokens)
values ('e81a0000-0000-0000-0000-00000000000b', true, 100, 1, 2, 400);
select is(public.ai_reserve_call('e81a0000-0000-0000-0000-00000000000b', 'test', 'mock', 'call-1') ->> 'allowed', 'true',
          'the first call is allowed');
select is(public.ai_reserve_call('e81a0000-0000-0000-0000-00000000000b', 'test', 'mock', 'call-2') ->> 'reason', 'rate_limited_minute',
          'a second call while the first is still in flight is refused by the per-minute limit');
select public.ai_record_usage('e81a0000-0000-0000-0000-00000000000b', 'test', 'mock', 'ok', 10, 10, 0, 0, 'call-1');
select is((select count(*)::int from public.ai_call_reservations where org_id = 'e81a0000-0000-0000-0000-00000000000b'), 0,
          'recording the usage settles the reservation');
update public.ai_org_budgets set requests_per_minute = 100, requests_per_day = 100, monthly_allowance_zar = 1, max_output_tokens = 128000
 where org_id = 'e81a0000-0000-0000-0000-00000000000b';
select is(public.ai_reserve_call('e81a0000-0000-0000-0000-00000000000b', 'test', 'claude-opus-5-5', 'call-3') ->> 'reason', 'hard_limit_reached',
          'a call whose possible cost would pass the hard limit is refused before it runs');

-- ===== 6: an inactive price stops a model before any call =====
update public.ai_model_prices set active = false where model = 'claude-haiku-5-5';
update public.ai_org_budgets set monthly_allowance_zar = 100 where org_id = 'e81a0000-0000-0000-0000-00000000000b';
select is(public.ai_reserve_call('e81a0000-0000-0000-0000-00000000000b', 'test', 'claude-haiku-5-5', 'call-4') ->> 'reason', 'unpriced_model',
          'a model without an active price is refused at reservation');
select throws_like(
  $$ insert into public.cemetery_messaging_settings (org_id, assistant_enabled, assistant_mode, assistant_model)
     values ('e81a0000-0000-0000-0000-00000000000b', true, 'ai', 'claude-haiku-5-5') $$,
  'cemetery_assistant_model_unpriced%', 'and the assistant cannot be switched to it'
);

select * from finish();
rollback;
