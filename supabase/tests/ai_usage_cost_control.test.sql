-- Migration 204: AI usage metering and cost control. Requirements (owner 2026-11-18): per-organisation tracking with
-- real token and model-cost accounting; monthly fair-use allowance separate from the subscription price; alerts at
-- 80% and 100%; rate limits; a configurable hard limit; deny by default; platform-only controls; tenant isolation.

begin;
select plan(24);

insert into auth.users (id, email) values
  ('e4000000-0000-0000-0000-000000000001', 'ai-manager@test.propertyvault.example'),
  ('e4000000-0000-0000-0000-000000000002', 'ai-agent@test.propertyvault.example'),
  ('e4000000-0000-0000-0000-000000000003', 'ai-otherorg@test.propertyvault.example');
insert into public.organizations (id, legal_name, org_type, status) values
  ('e41a0000-0000-0000-0000-00000000000a', 'AI Org A', 'agency', 'active'),
  ('e41a0000-0000-0000-0000-00000000000b', 'AI Org B', 'agency', 'active'),
  ('e41a0000-0000-0000-0000-00000000000c', 'AI Org C (no budget)', 'agency', 'active');
insert into public.organization_members (org_id, user_id, role, status, joined_at) values
  ('e41a0000-0000-0000-0000-00000000000a', 'e4000000-0000-0000-0000-000000000001', 'manager', 'active', now()),
  ('e41a0000-0000-0000-0000-00000000000a', 'e4000000-0000-0000-0000-000000000002', 'agent', 'active', now()),
  ('e41a0000-0000-0000-0000-00000000000b', 'e4000000-0000-0000-0000-000000000003', 'principal', 'active', now());

-- Org A: R10 allowance, hard limit R12, 50 requests a minute. Org B: R100, no hard limit.
insert into public.ai_org_budgets (org_id, monthly_allowance_zar, hard_limit_zar, requests_per_minute) values
  ('e41a0000-0000-0000-0000-00000000000a', 10, 12, 50),
  ('e41a0000-0000-0000-0000-00000000000b', 100, null, 100);

set local role service_role;

-- ===== Deny by default =====
select results_eq(
  $$ select (r->>'allowed')::boolean, r->>'reason' from (select public.ai_reserve_call('e41a0000-0000-0000-0000-00000000000c', 'assistant') r) x $$,
  $$ values (false, 'no_budget'::text) $$,
  'an organisation without a budget gets no AI calls'
);
select is((select (public.ai_reserve_call('e41a0000-0000-0000-0000-00000000000a', 'assistant')->>'allowed')::boolean), true,
          'an organisation within its allowance may call');

-- ===== Real cost accounting =====
-- 100,000 input + 20,000 output + 50,000 cache-read + 10,000 cache-write tokens on claude-sonnet-5-5:
-- (100000*2 + 20000*10 + 50000*0.10 + 10000*2.50) / 1e6 = 0.43 USD; x 16.69 = 7.1767 ZAR.
select is(
  (public.ai_record_usage('e41a0000-0000-0000-0000-00000000000a', 'assistant', 'claude-sonnet-5-5', 'ok', 100000, 20000, 50000, 10000, 'req-1')->>'cost_zar')::numeric,
  7.1767::numeric, 'cost uses each token type at the model price and the configured exchange rate'
);
select is((select cost_usd from public.ai_usage_ledger where request_ref = 'req-1'), 0.430000::numeric, 'USD cost stored');
select is((select count(*)::int from public.ai_budget_alerts where org_id = 'e41a0000-0000-0000-0000-00000000000a'), 0,
          'no alert below 80%');
select is(
  (public.ai_record_usage('e41a0000-0000-0000-0000-00000000000a', 'assistant', 'claude-sonnet-5-5', 'ok', 100000, 20000, 50000, 10000, 'req-1')->>'spent_zar')::numeric,
  7.18::numeric, 'recording the same request twice is idempotent'
);
-- Another ~R1.67 (100k input on Sonnet = 0.20 USD = 3.338 ZAR) -> 10.51 ZAR spent: crosses 80% and 100% at once.
select is(
  (public.ai_record_usage('e41a0000-0000-0000-0000-00000000000a', 'assistant', 'claude-sonnet-5-5', 'ok', 100000, 0, 0, 0, 'req-2')->'new_alerts'),
  '[80, 100]'::jsonb, 'crossing 80% and 100% raises both alerts'
);
select is(
  (public.ai_record_usage('e41a0000-0000-0000-0000-00000000000a', 'assistant', 'mock', 'ok', 10, 10, 0, 0, 'req-3')->'new_alerts'),
  '[]'::jsonb, 'each alert is raised once per month'
);
select ok((select (public.ai_reserve_call('e41a0000-0000-0000-0000-00000000000a', 'assistant')->>'allowed')::boolean),
          'past the allowance but below the hard limit, calls continue (fair-use alert only)');
select public.ai_record_usage('e41a0000-0000-0000-0000-00000000000a', 'assistant', 'claude-opus-5-5', 'ok', 30000, 0, 0, 0, 'req-4');
select results_eq(
  $$ select (r->>'allowed')::boolean, r->>'reason' from (select public.ai_reserve_call('e41a0000-0000-0000-0000-00000000000a', 'assistant') r) x $$,
  $$ values (false, 'hard_limit_reached'::text) $$,
  'at the hard limit further calls are refused'
);
select is((select count(*)::int from public.ai_usage_ledger where org_id = 'e41a0000-0000-0000-0000-00000000000a' and status = 'blocked'), 1,
          'the refused attempt is recorded (zero cost)');
select throws_like(
  $$ select public.ai_record_usage('e41a0000-0000-0000-0000-00000000000b', 'assistant', 'some-unpriced-model', 'ok', 1, 1, 0, 0, null) $$,
  'ai_unpriced_model%', 'a model without a price cannot be used'
);

-- ===== Rate limits =====
select public.ai_record_usage('e41a0000-0000-0000-0000-00000000000b', 'assistant', 'mock', 'ok', 1, 1, 0, 0, 'b-' || g)
  from generate_series(1, 3) g;
update public.ai_org_budgets set requests_per_minute = 3 where org_id = 'e41a0000-0000-0000-0000-00000000000b';
select is(public.ai_reserve_call('e41a0000-0000-0000-0000-00000000000b', 'assistant')->>'reason', 'rate_limited_minute',
          'the per-minute limit applies');
update public.ai_org_budgets set requests_per_minute = 100, requests_per_day = 3 where org_id = 'e41a0000-0000-0000-0000-00000000000b';
select is(public.ai_reserve_call('e41a0000-0000-0000-0000-00000000000b', 'assistant')->>'reason', 'rate_limited_day',
          'the per-day limit applies; blocked attempts do not count against it');
update public.ai_org_budgets set requests_per_day = 1000, enabled = false where org_id = 'e41a0000-0000-0000-0000-00000000000b';
select is(public.ai_reserve_call('e41a0000-0000-0000-0000-00000000000b', 'assistant')->>'reason', 'disabled',
          'the platform can switch AI off per organisation');

-- ===== Overview =====
select results_eq(
  $$ select calls, blocked, percent > 100 from public.ai_usage_overview() where org_id = 'e41a0000-0000-0000-0000-00000000000a' $$,
  $$ values (4, 1, true) $$,
  'the platform overview shows calls, refused attempts and allowance use'
);
reset role;

-- ===== Access =====
select throws_ok($$ update public.ai_usage_ledger set cost_zar = 0 $$, 'P0001', null, 'the ledger cannot be edited');
set local role authenticated;
set local "request.jwt.claim.sub" = 'e4000000-0000-0000-0000-000000000001';
select is((select count(*)::int from public.ai_usage_ledger), 5, 'a manager reads their own organisation''s usage only');
select is((select monthly_allowance_zar from public.ai_org_budgets), 10.00::numeric, 'a manager sees their allowance');
select throws_ok($$ update public.ai_org_budgets set monthly_allowance_zar = 99999 $$, '42501', null,
                 'an organisation cannot raise its own allowance');
select throws_ok($$ select public.ai_reserve_call('e41a0000-0000-0000-0000-00000000000a', 'assistant') $$, '42501', null,
                 'signed-in users cannot call the metering functions');
select throws_ok($$ select * from public.ai_usage_overview() $$, '42501', null, 'the platform overview is not for organisations');
set local "request.jwt.claim.sub" = 'e4000000-0000-0000-0000-000000000002';
select is((select count(*)::int from public.ai_usage_ledger), 0, 'an agent sees no AI usage');
set local "request.jwt.claim.sub" = 'e4000000-0000-0000-0000-000000000003';
select is((select count(*)::int from public.ai_usage_ledger where org_id = 'e41a0000-0000-0000-0000-00000000000a'), 0,
          'another organisation sees none of it');
reset role;

select * from finish();
rollback;
