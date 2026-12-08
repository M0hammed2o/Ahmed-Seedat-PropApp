-- Rollback for 20260101000226_municipal_reconcile_scheduling.sql. Drops the scheduling columns,
-- triggers and functions; no reconciliation data (runs, findings) is touched. The 224-era daily job
-- code must be deployed with this rollback (the 226 runner reads these columns).

begin;

drop trigger if exists municipal_statements_inputs_changed on public.municipal_statements;
drop trigger if exists municipal_payments_inputs_changed on public.municipal_account_payments;
drop trigger if exists municipal_disputes_inputs_changed on public.municipal_disputes;
drop trigger if exists municipal_accounts_inputs_changed on public.municipal_accounts;
drop trigger if exists meter_readings_municipal_inputs_changed on public.meter_telemetry_readings;
drop trigger if exists municipal_tariffs_inputs_changed on public.municipal_tariff_schedules;
drop function if exists public.municipal_reconcile_dead_letters();
drop function if exists public.municipal_due_accounts(integer);
drop function if exists public.municipal_inputs_changed_trigger();
drop function if exists public.municipal_mark_inputs_changed(uuid[]);
drop index if exists public.municipal_accounts_reconcile_due_idx;
alter table public.municipal_accounts
  drop column if exists reconcile_input_changed_at,
  drop column if exists reconcile_last_attempt_at,
  drop column if exists reconcile_last_success_at,
  drop column if exists reconcile_failures,
  drop column if exists reconcile_next_attempt_at,
  drop column if exists reconcile_last_error;

delete from supabase_migrations.schema_migrations where version = '20260101000226';

commit;
