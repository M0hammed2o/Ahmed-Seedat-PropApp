-- Rollback for 20260101000234_rental_schedule_imports.sql.
-- Drops the import tables and functions. Records an import already created (properties, units,
-- tenants, occupancies) are NOT removed by this script: revert each committed import first with
-- revert_rental_schedule_import() if they should go.
begin;
alter table public.unit_occupancies drop constraint if exists unit_occupancies_import_fk;
drop function if exists public.revert_rental_schedule_import(uuid);
drop function if exists public.commit_rental_schedule_import(uuid, jsonb);
drop function if exists public.rental_import_ensure_unit(uuid, uuid, text, numeric);
drop function if exists public.stage_rental_schedule_import(uuid, text, text, text, text, date, text, jsonb, jsonb, jsonb);
drop table if exists public.rental_schedule_import_rows;
drop table if exists public.rental_schedule_imports;
drop function if exists public.caller_can_import_portfolio(uuid);
delete from supabase_migrations.schema_migrations where version = '20260101000234';
commit;
