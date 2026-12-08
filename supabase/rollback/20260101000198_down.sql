-- ROLLBACK of migration 198 (record import). NOT a migration: run with psql together with redeploying app code that
-- does not use it. Opens its own transaction and stops at the first error. Imported records themselves are ordinary
-- records and stay; only the batch register and functions are removed. REFUSES while any batch is still committed
-- (its rollback information would be lost).

\set ON_ERROR_STOP on
begin;

do $$
begin
  if exists (select 1 from public.cemetery_import_batches where status = 'committed') then
    raise exception 'Rollback refused: committed import batches exist. Keep 198 in place.';
  end if;
end $$;

drop function if exists public.cemetery_rollback_import(uuid);
drop function if exists public.cemetery_import_sales(uuid, text, text, jsonb);
drop function if exists public.cemetery_import_graves(uuid, text, text, jsonb);
drop function if exists public.cemetery_import_holders(uuid, text, text, jsonb);
drop table if exists public.cemetery_import_batches;

commit;
