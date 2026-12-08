-- ROLLBACK of migration 200 (public website foundation + operations summary). NOT a migration: run with psql together
-- with redeploying app code that does not use it. Roll back 201 first. Opens its own transaction and stops at the first
-- error. REFUSES once any enquiry exists (personal data and consent records would be lost).

\set ON_ERROR_STOP on
begin;

do $$
begin
  if to_regclass('public.cemetery_portal_sessions') is not null then
    raise exception 'Rollback refused: roll back migration 201 first.';
  end if;
  if exists (select 1 from public.cemetery_public_enquiries) then
    raise exception 'Rollback refused: website enquiries exist. Switch the website off instead (enabled = false).';
  end if;
end $$;

drop function if exists public.cemetery_operations_summary(uuid);
drop function if exists public.cemetery_anonymise_enquiries(uuid);
drop function if exists public.cemetery_handle_enquiry(uuid, text, text, uuid);
drop function if exists public.cemetery_public_submit(text, text, jsonb, text);
drop function if exists public.cemetery_public_catalogue(text);
drop function if exists public.cemetery_public_settings_for_key(text);
drop function if exists public.cemetery_rotate_public_key(uuid);
drop function if exists public.cemetery_save_public_settings(uuid, jsonb);
drop table if exists public.cemetery_public_enquiries;
drop function if exists public.cemetery_public_enquiries_guard();
drop table if exists public.cemetery_public_settings;
drop function if exists public.cemetery_valid_origins(text[]);
delete from public.cemetery_numbering where kind = 'enquiry';
alter table public.cemetery_numbering drop constraint cemetery_numbering_kind_check;
alter table public.cemetery_numbering add constraint cemetery_numbering_kind_check
  check (kind in ('invoice', 'credit_note', 'receipt', 'rights_document'));

commit;
