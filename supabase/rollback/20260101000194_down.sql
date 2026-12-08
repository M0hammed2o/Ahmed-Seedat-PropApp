-- ROLLBACK of migration 194 (burial scheduling). NOT a migration: run with psql together with redeploying app code
-- that does not use scheduling. Opens its own transaction and stops at the first error.
--
-- REFUSES once any booking exists (bookings are operational records families rely on). Configuration-only data is
-- dropped.

\set ON_ERROR_STOP on
begin;

do $$
declare
  v_bookings bigint;
begin
  select count(*) into v_bookings from public.cemetery_burial_bookings;
  if v_bookings > 0 then
    raise exception 'Rollback refused: % burial bookings exist. Keep 194 in place.', v_bookings;
  end if;
end $$;

drop function if exists public.cemetery_update_task(uuid, text, uuid, boolean);
drop function if exists public.cemetery_save_task(uuid, text, timestamptz, text, uuid, uuid, text);
drop function if exists public.cemetery_complete_booking(uuid, uuid);
drop function if exists public.cemetery_cancel_booking(uuid, text);
drop function if exists public.cemetery_reschedule_booking(uuid, timestamptz, text);
drop function if exists public.cemetery_decide_booking(uuid, boolean, text);
drop function if exists public.cemetery_create_booking(uuid, timestamptz, text, text, text, text, uuid, uuid, uuid, date, text, boolean, text, uuid, jsonb, text, uuid[], text, integer);
drop function if exists public.cemetery_on_booking_confirmed(uuid);
drop function if exists public.cemetery_available_slots(uuid, date);
drop function if exists public.cemetery_check_slot(uuid, timestamptz, timestamptz, boolean, uuid);
drop function if exists public.cemetery_day_hours(uuid, date);

drop table if exists public.cemetery_tasks;
drop table if exists public.cemetery_booking_resources;
drop table if exists public.cemetery_burial_bookings;
drop sequence if exists public.cemetery_booking_reference_seq;
drop table if exists public.cemetery_resources;
drop table if exists public.cemetery_schedule_exceptions;
drop table if exists public.cemetery_operating_hours;
drop table if exists public.cemetery_schedule_settings;

commit;
