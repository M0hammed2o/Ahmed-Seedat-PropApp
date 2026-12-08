-- ROLLBACK of migration 189 (cemetery reservation expiry). NOT a migration: run by hand, as one transaction
-- (psql -1 -v ON_ERROR_STOP=1 -f ...), together with redeploying the pre-189 app code (the daily job and the
-- reservation API call the functions dropped here).
--
-- Site history is immutable, so rows already written with the 189 event types (reservation_expired, _extended,
-- _hold_set, _hold_cleared) cannot be removed, and the pre-189 event-type check cannot be restored while they exist.
-- This script therefore REFUSES if any exist, or if any reservation has an expiry hold. Releases the job already made
-- stay released (re-reserve a site by hand if one should not have lapsed).

do $$
declare
  v_events bigint;
  v_holds bigint;
begin
  select count(*) into v_events from public.cemetery_site_events
   where event_type in ('reservation_expired', 'reservation_extended', 'reservation_hold_set', 'reservation_hold_cleared');
  select count(*) into v_holds from public.cemetery_sites where reservation_hold_reason is not null;
  if v_events > 0 or v_holds > 0 then
    raise exception 'Rollback refused: % history rows use the 189 event types and % reservations have an expiry hold. '
      'Disable the expiry job in the app instead.', v_events, v_holds;
  end if;
end $$;

drop function if exists public.cemetery_expire_reservations();
drop function if exists public.cemetery_set_reservation_hold(uuid, boolean, text);
drop function if exists public.cemetery_extend_reservation(uuid, date, text);

drop trigger if exists cemetery_sites_audit_trigger on public.cemetery_sites;
create trigger cemetery_sites_audit_trigger after update or delete on public.cemetery_sites
  for each row execute function public.cemetery_audit_trigger('id', 'reference', 'sale_status', 'burial_status', 'list_price', 'max_interments');

-- cemetery_sites_log_event(), verbatim from supabase/migrations/20260101000184_cemetery_management.sql
create or replace function public.cemetery_sites_log_event()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_type text;
begin
  if new.sale_status is not distinct from old.sale_status then
    return new;
  end if;
  -- 'sold' and 'sale_cancelled' are logged by the sale itself (with the sale's own dates).
  v_type := case
    when new.sale_status = 'reserved' then 'reserved'
    when old.sale_status = 'reserved' and new.sale_status = 'available' then 'reservation_released'
    when new.sale_status = 'unavailable' then 'withdrawn'
    when old.sale_status = 'unavailable' and new.sale_status = 'available' then 'returned_to_sale'
  end;
  if v_type is not null then
    insert into public.cemetery_site_events (org_id, site_id, event_type, event_date, purchaser_id, notes, actor_user_id)
    values (
      new.org_id, new.id, v_type, public.cemetery_event_date(),
      case v_type when 'reserved' then new.reserved_for_purchaser_id when 'reservation_released' then old.reserved_for_purchaser_id end,
      case v_type when 'reserved' then new.reservation_notes when 'withdrawn' then new.unavailable_reason end,
      auth.uid()
    );
  end if;
  return new;
end;
$$;

alter table public.cemetery_site_events drop constraint cemetery_site_events_event_type_check;
alter table public.cemetery_site_events add constraint cemetery_site_events_event_type_check
  check (event_type in ('reserved', 'reservation_released', 'sold', 'sale_cancelled', 'withdrawn', 'returned_to_sale', 'burial'));

drop trigger if exists cemetery_sites_clear_reservation_hold on public.cemetery_sites;
drop function if exists public.cemetery_sites_clear_reservation_hold();
alter table public.cemetery_sites drop constraint if exists cemetery_sites_hold_requires_reservation;
alter table public.cemetery_sites drop column if exists reservation_hold_reason;
