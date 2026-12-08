-- ROLLBACK of migration 191 (cemetery pricing catalogue). NOT a migration: run by hand, as one transaction
-- (psql -1 -v ON_ERROR_STOP=1 -f ...), together with redeploying app code that does not use the catalogue.
--
-- The catalogue is configuration, not a financial record: nothing in 184-190 references it, and no invoice or
-- payment is derived from it yet. Dropping it loses the price books an organisation has entered, so this script
-- REFUSES while any ACTIVE or RETIRED price book exists (those may have been quoted to customers). Drafts are dropped.
-- audit_events rows written by the catalogue's triggers stay (audit_events is immutable).
--
-- The script opens its own transaction and stops at the first error, so the refusal below can never be followed by
-- the drops, even if psql is run without -1 or with ON_ERROR_ROLLBACK.

\set ON_ERROR_STOP on
begin;

do $$
declare
  v_books bigint;
begin
  select count(*) into v_books from public.cemetery_price_books where status <> 'draft';
  if v_books > 0 then
    raise exception 'Rollback refused: % active or retired price books exist. Export them first, or leave 191 in place '
      'and hide the feature in the app.', v_books;
  end if;
end $$;

drop function if exists public.cemetery_price_quote(uuid, jsonb);
drop function if exists public.cemetery_active_price_book(uuid, date);
drop function if exists public.cemetery_copy_price_book(uuid, text, date);
drop function if exists public.cemetery_retire_price_book(uuid);
drop function if exists public.cemetery_activate_price_book(uuid);

drop table if exists public.cemetery_package_items;
drop table if exists public.cemetery_packages;
drop table if exists public.cemetery_price_items;
drop table if exists public.cemetery_price_books;
drop table if exists public.cemetery_pricing_settings;

drop function if exists public.cemetery_price_contents_guard();
drop function if exists public.cemetery_price_books_guard();
drop function if exists public.cemetery_price_book_problem(uuid);

drop type if exists public.cemetery_tax_treatment;
drop type if exists public.cemetery_price_basis;
drop type if exists public.cemetery_price_category;
drop type if exists public.cemetery_price_book_status;
commit;
