-- ROLLBACK of migration 186 (organisation entitlement guard). NOT a migration: run by hand, as one transaction
-- (psql -1 -v ON_ERROR_STOP=1 -f ...). It re-opens TD-77 (any manager can change their organisation's module
-- switches, subscription status and trial dates), so use it only if the guard blocks a legitimate path and a fixed
-- migration is not yet available. No data is changed.

drop trigger if exists organizations_guard_controlled_columns on public.organizations;
drop function if exists public.organizations_guard_controlled_columns();

-- Restore the exact pre-186 ACLs (as read from a fresh 001-185 database on 2026-11-01):
--   expire_trials_and_suspend_overdue: PUBLIC, anon, authenticated, service_role
--   apply_due_scheduled_plan_changes, create_subscription_invoice_for_payment: anon, authenticated, service_role
grant execute on function public.expire_trials_and_suspend_overdue() to public, anon, authenticated;
grant execute on function public.apply_due_scheduled_plan_changes() to anon, authenticated;
grant execute on function public.create_subscription_invoice_for_payment(uuid) to anon, authenticated;
