-- Rollback for 20260101000229_cemetery_site_event_ordering.sql (restores the now() default).
begin;
alter table public.cemetery_site_events alter column created_at set default now();
delete from supabase_migrations.schema_migrations where version = '20260101000229';
commit;
