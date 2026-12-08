-- Rollback for 20260101000217_revoke_public_job_functions.sql (SEC-01).
-- WARNING: re-opens SEC-01 -- anyone with the public anon key could again read every organisation's
-- due/overdue rent schedules, expiring leases and expiring trials. Only for an emergency revert of
-- the whole 217-221 set; prefer rolling forward.
begin;
grant execute on function public.rent_schedules_due_soon(integer) to anon, authenticated;
grant execute on function public.rent_schedules_overdue_unreminded() to anon, authenticated;
grant execute on function public.leases_expiring_unreminded(integer) to anon, authenticated;
grant execute on function public.trials_expiring_soon(integer) to anon, authenticated;
delete from supabase_migrations.schema_migrations where version = '20260101000217';
commit;
