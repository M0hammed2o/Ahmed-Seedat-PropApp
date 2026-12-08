-- ROLLBACK of migration 204 (AI usage metering and cost control). NOT a migration: run by hand, as one transaction
-- (psql -1 -v ON_ERROR_STOP=1 -f ...), with app code that makes no metered AI calls. Drops the usage history; export
-- ai_usage_ledger first if it is needed for billing reconciliation.
drop function if exists public.ai_usage_overview(date);
drop function if exists public.ai_record_usage(uuid, text, text, text, integer, integer, integer, integer, text);
drop function if exists public.ai_reserve_call(uuid, text);
drop function if exists public.ai_month_spend(uuid);
drop function if exists public.ai_period_start(timestamptz);
drop table if exists public.ai_budget_alerts;
drop table if exists public.ai_usage_ledger;
drop function if exists public.ai_ledger_immutable();
drop table if exists public.ai_org_budgets;
drop table if exists public.ai_cost_settings;
drop table if exists public.ai_model_prices;
