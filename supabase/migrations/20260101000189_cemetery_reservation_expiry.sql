-- Cemetery reservation expiry (TD-83; Phase 0 approved 2026-11-01).
--
-- The gap: cemetery_sites.reserved_until (migration 184) was never acted on. A reservation past its end date stayed
-- "Reserved" indefinitely, keeping the grave off the market (production demo: A-030 and B-035 on 2026-11-01).
--
-- Rules (owner requirements: reliable expiry, audit history, protection for legitimate exceptions; standing V2 rules:
-- never automatically resell anything occupied, never assume rights expire after a fixed term):
--   * A reservation WITHOUT an end date never expires.
--   * A reservation whose end date has passed (South African business date, cemetery_today()) is released by the
--     daily job: the site becomes Available and the history records `reservation_expired` (not a manual release),
--     with the date it was reserved until. audit_events records the change as a system action.
--   * Protected exceptions are NEVER released by the job; it reports them for a person to decide:
--       - an expiry HOLD: a manager records why the reservation must stand past its end date (reason required);
--       - a site with any burial recorded (occupied).
--   * A manager can EXTEND a still-reserved reservation to a new end date (reason required), before or after it
--     lapses. Extensions and holds are recorded in the site's immutable history.
--
-- Nothing changes for organisations without the module (the job only reads cemetery-enabled organisations), and no
-- existing row is modified by this migration.
-- Rollback: supabase/rollback/20260101000189_down.sql.

-- ---------------------------------------------------------------------------------------------------------------
-- Expiry hold
-- ---------------------------------------------------------------------------------------------------------------
alter table public.cemetery_sites
  add column reservation_hold_reason text
    check (reservation_hold_reason is null or length(trim(reservation_hold_reason)) between 1 and 300),
  add constraint cemetery_sites_hold_requires_reservation
    check (reservation_hold_reason is null or sale_status = 'reserved');

comment on column public.cemetery_sites.reservation_hold_reason is
  'Expiry hold: why this reservation must not lapse automatically at reserved_until (manager+, migration 189). '
  'Cleared automatically when the site stops being reserved.';

-- A hold belongs to the reservation: when the site stops being reserved (released, expired, sold), the hold goes.
create or replace function public.cemetery_sites_clear_reservation_hold()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.sale_status <> 'reserved' then
    new.reservation_hold_reason := null;
  end if;
  return new;
end;
$$;

create trigger cemetery_sites_clear_reservation_hold before update on public.cemetery_sites
  for each row execute function public.cemetery_sites_clear_reservation_hold();

-- ---------------------------------------------------------------------------------------------------------------
-- History: new event types
-- ---------------------------------------------------------------------------------------------------------------
alter table public.cemetery_site_events drop constraint cemetery_site_events_event_type_check;
alter table public.cemetery_site_events add constraint cemetery_site_events_event_type_check
  check (event_type in ('reserved', 'reservation_released', 'reservation_expired', 'reservation_extended',
                        'reservation_hold_set', 'reservation_hold_cleared', 'sold', 'sale_cancelled', 'withdrawn',
                        'returned_to_sale', 'burial'));

-- Same as migration 184, plus: an expiry release is logged as `reservation_expired`; a change of end date or hold on a
-- still-reserved site is logged too. Optional context for the note comes from proplyst.cemetery_event_note (set by
-- the workflow functions for their own transaction, like proplyst.cemetery_event_date).
create or replace function public.cemetery_sites_log_event()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_type text;
  v_note text := nullif(current_setting('proplyst.cemetery_event_note', true), '');
  v_release text := nullif(current_setting('proplyst.cemetery_release_event', true), '');
begin
  if new.sale_status is not distinct from old.sale_status then
    -- Still reserved: record end-date changes and holds.
    if new.sale_status = 'reserved' then
      if new.reserved_until is distinct from old.reserved_until then
        insert into public.cemetery_site_events (org_id, site_id, event_type, event_date, purchaser_id, notes, actor_user_id)
        values (new.org_id, new.id, 'reservation_extended', public.cemetery_event_date(), new.reserved_for_purchaser_id,
                coalesce(v_note, 'Reservation end date changed from ' || coalesce(old.reserved_until::text, 'none') ||
                                 ' to ' || coalesce(new.reserved_until::text, 'none')),
                auth.uid());
      end if;
      if new.reservation_hold_reason is distinct from old.reservation_hold_reason then
        insert into public.cemetery_site_events (org_id, site_id, event_type, event_date, purchaser_id, notes, actor_user_id)
        values (new.org_id, new.id,
                case when new.reservation_hold_reason is null then 'reservation_hold_cleared' else 'reservation_hold_set' end,
                public.cemetery_event_date(), new.reserved_for_purchaser_id,
                coalesce(new.reservation_hold_reason, v_note), auth.uid());
      end if;
    end if;
    return new;
  end if;
  -- 'sold' and 'sale_cancelled' are logged by the sale itself (with the sale's own dates).
  v_type := case
    when new.sale_status = 'reserved' then 'reserved'
    when old.sale_status = 'reserved' and new.sale_status = 'available' then
      case when v_release = 'reservation_expired' then 'reservation_expired' else 'reservation_released' end
    when new.sale_status = 'unavailable' then 'withdrawn'
    when old.sale_status = 'unavailable' and new.sale_status = 'available' then 'returned_to_sale'
  end;
  if v_type is not null then
    insert into public.cemetery_site_events (org_id, site_id, event_type, event_date, purchaser_id, notes, actor_user_id)
    values (
      new.org_id, new.id, v_type, public.cemetery_event_date(),
      case when v_type = 'reserved' then new.reserved_for_purchaser_id
           when v_type in ('reservation_released', 'reservation_expired') then old.reserved_for_purchaser_id end,
      case v_type when 'reserved' then new.reservation_notes
                  when 'withdrawn' then new.unavailable_reason
                  when 'reservation_expired' then 'Reserved until ' || old.reserved_until::text end,
      auth.uid()
    );
  end if;
  return new;
end;
$$;

-- Audit: include the end date (no personal information -- the hold reason is free text and stays in the
-- accountant+-only site history, not in audit_events, which every member can read).
drop trigger cemetery_sites_audit_trigger on public.cemetery_sites;
create trigger cemetery_sites_audit_trigger after update or delete on public.cemetery_sites
  for each row execute function public.cemetery_audit_trigger('id', 'reference', 'sale_status', 'burial_status',
                                                                'list_price', 'max_interments', 'reserved_until');

-- ---------------------------------------------------------------------------------------------------------------
-- Workflow functions (SECURITY INVOKER, as in 184: the caller's RLS applies -- manager+ write)
-- ---------------------------------------------------------------------------------------------------------------

-- Extend (or shorten) a reservation that is still reserved. The new end date cannot be in the past.
create or replace function public.cemetery_extend_reservation(p_site_id uuid, p_reserved_until date, p_reason text)
returns void
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_site public.cemetery_sites%rowtype;
begin
  if p_reason is null or length(trim(p_reason)) = 0 then
    raise exception 'cemetery_reason_required' using errcode = '22023';
  end if;
  if p_reserved_until is null or p_reserved_until < public.cemetery_today() then
    raise exception 'cemetery_reservation_end_in_past: the new end date must be today or later' using errcode = '22023';
  end if;
  select * into v_site from public.cemetery_sites where id = p_site_id for update;
  if not found then
    raise exception 'cemetery_site_not_found' using errcode = 'P0002';
  end if;
  if v_site.sale_status <> 'reserved' then
    raise exception 'cemetery_site_not_reserved: grave site % is not reserved', v_site.reference using errcode = 'P0001';
  end if;
  perform set_config('proplyst.cemetery_event_note',
    'Extended from ' || coalesce(v_site.reserved_until::text, 'no end date') || ' to ' || p_reserved_until::text ||
    ': ' || left(trim(p_reason), 300), true);
  update public.cemetery_sites set reserved_until = p_reserved_until where id = p_site_id;
  perform set_config('proplyst.cemetery_event_note', '', true);
end;
$$;

-- Place (p_hold = true, reason required) or lift an expiry hold on a reserved site.
create or replace function public.cemetery_set_reservation_hold(p_site_id uuid, p_hold boolean, p_reason text default null)
returns void
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_site public.cemetery_sites%rowtype;
begin
  if p_hold and (p_reason is null or length(trim(p_reason)) = 0) then
    raise exception 'cemetery_reason_required' using errcode = '22023';
  end if;
  select * into v_site from public.cemetery_sites where id = p_site_id for update;
  if not found then
    raise exception 'cemetery_site_not_found' using errcode = 'P0002';
  end if;
  if v_site.sale_status <> 'reserved' then
    raise exception 'cemetery_site_not_reserved: grave site % is not reserved', v_site.reference using errcode = 'P0001';
  end if;
  perform set_config('proplyst.cemetery_event_note',
    case when p_hold then '' else 'Hold lifted' || coalesce(': ' || nullif(left(trim(p_reason), 300), ''), '') end, true);
  update public.cemetery_sites
     set reservation_hold_reason = case when p_hold then left(trim(p_reason), 300) end
   where id = p_site_id;
  perform set_config('proplyst.cemetery_event_note', '', true);
end;
$$;

-- The daily expiry sweep (service role only). Releases every lapsed, unprotected reservation in cemetery-enabled
-- organisations and reports the protected ones. Idempotent (a released site is no longer reserved) and safe to run
-- concurrently (SKIP LOCKED: a site being changed by someone right now is left for the next run).
create or replace function public.cemetery_expire_reservations()
returns table (org_id uuid, site_id uuid, reference text, reserved_until date, outcome text)
language plpgsql
security invoker
set search_path = public
as $$
#variable_conflict use_column
declare
  v_today date := public.cemetery_today();
  r record;
begin
  for r in
    select s.id, s.org_id, s.reference, s.reserved_until, s.reservation_hold_reason, s.burial_status
      from public.cemetery_sites s
      join public.organizations o on o.id = s.org_id and o.cemetery_enabled
     where s.sale_status = 'reserved'
       and s.reserved_until is not null
       and s.reserved_until < v_today
     order by s.org_id, s.reference
       for update of s skip locked
  loop
    org_id := r.org_id;
    site_id := r.id;
    reference := r.reference;
    reserved_until := r.reserved_until;
    if r.reservation_hold_reason is not null then
      outcome := 'held';
    elsif r.burial_status = 'occupied' then
      outcome := 'occupied_needs_review';
    else
      perform set_config('proplyst.cemetery_event_date', v_today::text, true);
      perform set_config('proplyst.cemetery_release_event', 'reservation_expired', true);
      update public.cemetery_sites s
         set sale_status = 'available', reserved_for_purchaser_id = null, reserved_until = null, reservation_notes = null
       where s.id = r.id;
      perform set_config('proplyst.cemetery_release_event', '', true);
      perform set_config('proplyst.cemetery_event_date', '', true);
      outcome := 'expired';
    end if;
    return next;
  end loop;
end;
$$;

revoke all on function public.cemetery_extend_reservation(uuid, date, text) from public, anon;
revoke all on function public.cemetery_set_reservation_hold(uuid, boolean, text) from public, anon;
revoke all on function public.cemetery_expire_reservations() from public, anon, authenticated;
grant execute on function public.cemetery_extend_reservation(uuid, date, text) to authenticated, service_role;
grant execute on function public.cemetery_set_reservation_hold(uuid, boolean, text) to authenticated, service_role;
grant execute on function public.cemetery_expire_reservations() to service_role;
revoke all on function public.cemetery_sites_clear_reservation_hold() from public, anon, authenticated;
