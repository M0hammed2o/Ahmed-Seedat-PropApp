-- Cemetery grave locations: surveyed coordinates per grave (with source and accuracy), per-cemetery map settings,
-- coordinate import, and a public, consent-free navigation point per cemetery (docs/cemetery-v2/MAPS.md).
--
-- Design rules:
--   * Coordinates are recorded with their source and accuracy. Consumer phone GPS (typically several metres) cannot
--     tell neighbouring graves apart; the UI always shows section / row / plot first and treats GPS as guidance.
--   * A coordinate must lie within the cemetery's configured radius when a centre is set (catches swapped or
--     mistyped values).
--   * Changing a coordinate is audited; nothing is deleted.
--
-- Additive only. Rollback: supabase/rollback/20260101000199_down.sql.

alter table public.cemetery_sites
  add column latitude numeric(9, 6) check (latitude is null or latitude between -90 and 90),
  add column longitude numeric(9, 6) check (longitude is null or longitude between -180 and 180),
  add column gps_accuracy_m numeric(6, 2) check (gps_accuracy_m is null or gps_accuracy_m between 0 and 1000),
  add column gps_source text check (gps_source is null or gps_source in ('survey', 'drone', 'phone', 'manual')),
  add column gps_recorded_at timestamptz,
  add column gps_recorded_by uuid references auth.users(id) on delete set null,
  add constraint cemetery_sites_gps_pair check ((latitude is null) = (longitude is null)),
  add constraint cemetery_sites_gps_source check (latitude is null or gps_source is not null);

alter table public.cemeteries
  add column map_center_latitude numeric(9, 6) check (map_center_latitude is null or map_center_latitude between -90 and 90),
  add column map_center_longitude numeric(9, 6) check (map_center_longitude is null or map_center_longitude between -180 and 180),
  add column map_radius_m integer not null default 2000 check (map_radius_m between 50 and 20000),
  add column entrance_latitude numeric(9, 6) check (entrance_latitude is null or entrance_latitude between -90 and 90),
  add column entrance_longitude numeric(9, 6) check (entrance_longitude is null or entrance_longitude between -180 and 180),
  add constraint cemeteries_map_center_pair check ((map_center_latitude is null) = (map_center_longitude is null)),
  add constraint cemeteries_entrance_pair check ((entrance_latitude is null) = (entrance_longitude is null));

-- Great-circle distance in metres.
create or replace function public.cemetery_distance_m(lat1 numeric, lng1 numeric, lat2 numeric, lng2 numeric)
returns numeric
language sql
immutable
as $$
  select 2 * 6371000 * asin(sqrt(
           power(sin(radians((lat2 - lat1) / 2)), 2)
           + cos(radians(lat1)) * cos(radians(lat2)) * power(sin(radians((lng2 - lng1) / 2)), 2)));
$$;

create or replace function public.cemetery_set_site_location(
  p_site_id uuid, p_latitude numeric, p_longitude numeric, p_source text, p_accuracy_m numeric default null
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_site public.cemetery_sites%rowtype;
  v_c public.cemeteries%rowtype;
begin
  select * into v_site from public.cemetery_sites where id = p_site_id for update;
  if not found then
    raise exception 'cemetery_site_not_found' using errcode = 'P0002';
  end if;
  perform public.cemetery_require_role(v_site.org_id, 'manager');
  select * into v_c from public.cemeteries where id = v_site.cemetery_id;
  if p_latitude is null or p_longitude is null then
    raise exception 'cemetery_location_invalid: give both latitude and longitude' using errcode = '22023';
  end if;
  if v_c.map_center_latitude is not null
     and public.cemetery_distance_m(v_c.map_center_latitude, v_c.map_center_longitude, p_latitude, p_longitude) > v_c.map_radius_m then
    raise exception 'cemetery_location_outside: that point is more than % m from the cemetery centre (check for swapped or mistyped values)', v_c.map_radius_m
      using errcode = '22023';
  end if;
  perform set_config('cemetery.site_location', v_site.id::text, true);
  update public.cemetery_sites
     set latitude = round(p_latitude, 6), longitude = round(p_longitude, 6), gps_source = p_source, gps_accuracy_m = p_accuracy_m,
         gps_recorded_at = now(), gps_recorded_by = auth.uid()
   where id = v_site.id;
  perform set_config('cemetery.site_location', '', true);
end;
$$;

-- Coordinates for many graves at once: [{site_reference, latitude, longitude, accuracy_m?}] (all or nothing).
create or replace function public.cemetery_import_coordinates(p_cemetery_id uuid, p_source text, p_rows jsonb)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_org uuid;
  v_row jsonb;
  v_site uuid;
  v_n integer := 0;
begin
  select org_id into v_org from public.cemeteries where id = p_cemetery_id;
  if v_org is null then
    raise exception 'cemetery_not_found: cemetery not found' using errcode = 'P0002';
  end if;
  perform public.cemetery_require_role(v_org, 'manager');
  if p_source not in ('survey', 'drone', 'phone', 'manual') then
    raise exception 'cemetery_location_invalid: unknown source' using errcode = '22023';
  end if;
  if p_rows is null or jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) between 1 and 20000 is not true then
    raise exception 'cemetery_import_rows_invalid: give between 1 and 20,000 rows' using errcode = '22023';
  end if;
  for v_row in select * from jsonb_array_elements(p_rows) loop
    v_n := v_n + 1;
    select id into v_site from public.cemetery_sites
     where cemetery_id = p_cemetery_id and reference = upper(btrim(coalesce(v_row ->> 'site_reference', '')));
    if v_site is null then
      raise exception 'cemetery_import_row_invalid: row % — grave % does not exist', v_n, v_row ->> 'site_reference' using errcode = '22023';
    end if;
    perform public.cemetery_set_site_location(v_site, (v_row ->> 'latitude')::numeric, (v_row ->> 'longitude')::numeric, p_source,
                                              nullif(v_row ->> 'accuracy_m', '')::numeric);
  end loop;
  return v_n;
end;
$$;

-- Cemetery map settings (manager+).
create or replace function public.cemetery_set_map_settings(
  p_cemetery_id uuid, p_center_lat numeric, p_center_lng numeric, p_radius_m integer, p_entrance_lat numeric, p_entrance_lng numeric
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_org uuid;
begin
  select org_id into v_org from public.cemeteries where id = p_cemetery_id;
  if v_org is null then
    raise exception 'cemetery_not_found: cemetery not found' using errcode = 'P0002';
  end if;
  perform public.cemetery_require_role(v_org, 'manager');
  update public.cemeteries
     set map_center_latitude = p_center_lat, map_center_longitude = p_center_lng, map_radius_m = coalesce(p_radius_m, map_radius_m),
         entrance_latitude = p_entrance_lat, entrance_longitude = p_entrance_lng
   where id = p_cemetery_id;
end;
$$;

drop trigger if exists cemetery_sites_audit_trigger on public.cemetery_sites;
create trigger cemetery_sites_audit_trigger after update or delete on public.cemetery_sites
  for each row execute function public.cemetery_audit_trigger('id', 'reference', 'sale_status', 'burial_status', 'list_price',
                                                              'max_interments', 'reserved_until', 'latitude', 'longitude', 'gps_source');

-- Clients keep UPDATE on cemetery_sites (migration 184), so a direct UPDATE could skip the radius check and name
-- someone else as the recorder. GPS columns change only inside cemetery_set_site_location (transaction-local flag).
create or replace function public.cemetery_sites_gps_guard()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if auth.uid() is not null
     and (new.latitude, new.longitude, new.gps_accuracy_m, new.gps_source, new.gps_recorded_at, new.gps_recorded_by)
         is distinct from (old.latitude, old.longitude, old.gps_accuracy_m, old.gps_source, old.gps_recorded_at, old.gps_recorded_by)
     and coalesce(current_setting('cemetery.site_location', true), '') <> new.id::text then
    raise exception 'cemetery_forbidden: grave coordinates are recorded through the location function only' using errcode = '42501';
  end if;
  return new;
end;
$$;
drop trigger if exists cemetery_sites_gps_guard on public.cemetery_sites;
create trigger cemetery_sites_gps_guard before update on public.cemetery_sites
  for each row execute function public.cemetery_sites_gps_guard();
revoke all on function public.cemetery_sites_gps_guard() from public, anon, authenticated;

revoke all on function public.cemetery_distance_m(numeric, numeric, numeric, numeric) from public, anon;
grant execute on function public.cemetery_distance_m(numeric, numeric, numeric, numeric) to authenticated, service_role;
do $$
declare
  f text;
begin
  foreach f in array array[
    'public.cemetery_set_site_location(uuid, numeric, numeric, text, numeric)',
    'public.cemetery_import_coordinates(uuid, text, jsonb)',
    'public.cemetery_set_map_settings(uuid, numeric, numeric, integer, numeric, numeric)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated, service_role', f);
  end loop;
end $$;
