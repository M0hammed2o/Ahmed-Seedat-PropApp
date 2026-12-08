-- ROLLBACK of migration 199 (grave locations). NOT a migration: run with psql together with redeploying app code that
-- does not use it. Opens its own transaction and stops at the first error. REFUSES once any coordinate is recorded
-- (survey data would be lost).

\set ON_ERROR_STOP on
begin;

do $$
begin
  if exists (select 1 from public.cemetery_sites where latitude is not null)
     or exists (select 1 from public.cemeteries where map_center_latitude is not null or entrance_latitude is not null) then
    raise exception 'Rollback refused: grave or cemetery coordinates are recorded. Keep 199 in place.';
  end if;
end $$;

drop trigger if exists cemetery_sites_gps_guard on public.cemetery_sites;
drop function if exists public.cemetery_sites_gps_guard();
drop function if exists public.cemetery_set_map_settings(uuid, numeric, numeric, integer, numeric, numeric);
drop function if exists public.cemetery_import_coordinates(uuid, text, jsonb);
drop function if exists public.cemetery_set_site_location(uuid, numeric, numeric, text, numeric);
drop function if exists public.cemetery_distance_m(numeric, numeric, numeric, numeric);

drop trigger if exists cemetery_sites_audit_trigger on public.cemetery_sites;
create trigger cemetery_sites_audit_trigger after update or delete on public.cemetery_sites
  for each row execute function public.cemetery_audit_trigger('id', 'reference', 'sale_status', 'burial_status',
                                                                'list_price', 'max_interments', 'reserved_until');

alter table public.cemeteries
  drop constraint if exists cemeteries_entrance_pair,
  drop constraint if exists cemeteries_map_center_pair,
  drop column if exists entrance_longitude,
  drop column if exists entrance_latitude,
  drop column if exists map_radius_m,
  drop column if exists map_center_longitude,
  drop column if exists map_center_latitude;
alter table public.cemetery_sites
  drop constraint if exists cemetery_sites_gps_source,
  drop constraint if exists cemetery_sites_gps_pair,
  drop column if exists gps_recorded_by,
  drop column if exists gps_recorded_at,
  drop column if exists gps_source,
  drop column if exists gps_accuracy_m,
  drop column if exists longitude,
  drop column if exists latitude;

commit;
