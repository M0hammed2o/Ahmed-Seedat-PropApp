-- Audit 2026-11-21 (docs/WHATSAPP_AI_AUDIT.md, finding SEC-01, Critical).
--
-- Migration 024 grants EXECUTE on every function in `public` -- including every FUTURE one -- to
-- anon and authenticated (`alter default privileges ... grant execute on functions`). These four
-- SECURITY DEFINER functions were written for the service-role daily job only and never revoked
-- that grant, so anyone holding the public anon key (embedded in every browser and app build) could
-- call them through PostgREST (/rest/v1/rpc/...) and, bypassing RLS, read EVERY organisation's data:
--
--   rent_schedules_due_soon(p_within_days)   -- schedule ids, org ids, lease ids, due dates, amounts
--   rent_schedules_overdue_unreminded()       -- the same for overdue rent
--   leases_expiring_unreminded(p_within_days) -- lease ids, org ids, unit ids, end dates
--   trials_expiring_soon(p_within_days)       -- org ids, legal names, trial end dates
--
-- Verified on the disposable p0 stack at head 216: has_function_privilege('anon', ..., 'execute')
-- was true for all four. In a rolled-back transaction, `set local role anon` then
-- `rent_schedules_due_soon(3650)` returned 16 rows spanning 13 organisations, and
-- `trials_expiring_soon(3650)` returned 52 rows (org ids and legal names). Their only callers are lib/systemJobs.ts through
-- the service-role client (lines ~115 and ~503-505), which keeps EXECUTE below.
--
-- `revoke ... from public` alone is NOT enough (an earlier pattern in 098/104/121/155): anon and
-- authenticated hold direct grants from 024's default privileges, so they are named explicitly.
--
-- Non-destructive: privileges only, no data or function body changes.
-- Rollback: grant execute on function <each signature below> to anon, authenticated;

revoke execute on function public.rent_schedules_due_soon(integer) from public, anon, authenticated;
revoke execute on function public.rent_schedules_overdue_unreminded() from public, anon, authenticated;
revoke execute on function public.leases_expiring_unreminded(integer) from public, anon, authenticated;
revoke execute on function public.trials_expiring_soon(integer) from public, anon, authenticated;

grant execute on function public.rent_schedules_due_soon(integer) to service_role;
grant execute on function public.rent_schedules_overdue_unreminded() to service_role;
grant execute on function public.leases_expiring_unreminded(integer) to service_role;
grant execute on function public.trials_expiring_soon(integer) to service_role;
