-- Rollback for 20260101000222_revoke_rate_limit_after_deploy.sql. Re-opens SEC-03; only needed if the
-- application must be rolled back to a build whose limiter uses the caller's own client.
begin;
grant execute on function public.check_rate_limit(text, integer, integer) to anon, authenticated;
delete from supabase_migrations.schema_migrations where version = '20260101000222';
commit;
