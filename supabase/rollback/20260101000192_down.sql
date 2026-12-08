-- ROLLBACK of migration 192 (customers, families, consent, rights transfers). NOT a migration: run with psql together
-- with redeploying app code that does not use these tables. Opens its own transaction and stops at the first error.
--
-- REFUSES once any transfer has been approved (the current holder would be lost) or any consent has been recorded
-- (consent evidence must be kept). Site history rows of type 'rights_transferred' cannot exist without an approved
-- transfer, so the event-type check can then be restored.

\set ON_ERROR_STOP on
begin;

do $$
declare
  v_transfers bigint;
  v_consents bigint;
begin
  select count(*) into v_transfers from public.cemetery_rights_transfers;
  select count(*) into v_consents from public.cemetery_consents;
  if v_transfers > 0 or v_consents > 0 or exists (select 1 from public.cemetery_people) then
    raise exception 'Rollback refused: transfers (%), consent records (%) or family members exist. Keep 192 in place.',
      v_transfers, v_consents;
  end if;
end $$;

drop function if exists public.cemetery_cancel_transfer(uuid);
drop function if exists public.cemetery_decide_transfer(uuid, boolean, text);
drop function if exists public.cemetery_request_transfer(uuid, uuid, text, date, text);
drop function if exists public.cemetery_has_consent(uuid, uuid, text, text);

drop trigger if exists cemetery_sales_audit_trigger on public.cemetery_sales;
create trigger cemetery_sales_audit_trigger after insert or update or delete on public.cemetery_sales
  for each row execute function public.cemetery_audit_trigger('id', 'sale_number', 'site_id', 'purchaser_id', 'price', 'status', 'is_demo');

drop trigger if exists cemetery_sales_holder_guard on public.cemetery_sales;
drop function if exists public.cemetery_sales_holder_guard();
alter table public.cemetery_sales drop constraint if exists cemetery_sales_holder_fk;
drop index if exists public.cemetery_sales_holder_idx;
alter table public.cemetery_sales drop column if exists holder_purchaser_id;

drop table if exists public.cemetery_rights_transfers;
drop view if exists public.cemetery_consent_current;
drop table if exists public.cemetery_consents;
drop function if exists public.cemetery_consents_immutable();
drop function if exists public.cemetery_consents_stamp();
drop table if exists public.cemetery_people;
drop function if exists public.cemetery_people_guard();

alter table public.cemetery_site_events drop constraint cemetery_site_events_event_type_check;
alter table public.cemetery_site_events add constraint cemetery_site_events_event_type_check
  check (event_type in ('reserved', 'reservation_released', 'reservation_expired', 'reservation_extended',
                        'reservation_hold_set', 'reservation_hold_cleared', 'sold', 'sale_cancelled', 'withdrawn',
                        'returned_to_sale', 'burial'));

drop index if exists public.cemetery_purchasers_phone_idx;
alter table public.cemetery_purchasers
  drop column if exists archived_at,
  drop column if exists date_of_birth,
  drop column if exists preferred_channel,
  drop column if exists preferred_language,
  drop column if exists phone_e164;

commit;
