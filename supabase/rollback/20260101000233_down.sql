-- Rollback for 20260101000233_unit_occupancy_without_lease.sql.
-- Restores the 079 lease trigger body and the 148 archive_unit body, then drops the occupancy
-- tables. Run only when no occupancy data needs keeping: dropping unit_occupancies discards it.
-- Units currently 'occupied' only because of an occupancy are set back to 'vacant' first.
begin;

update public.units u set status = 'vacant'
where u.status = 'occupied'
  and not exists (select 1 from public.leases l where l.unit_id = u.id and l.status = 'active');

create or replace function public.sync_unit_status_from_lease()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.status = 'active' and (tg_op = 'INSERT' or old.status is distinct from 'active') then
    update public.units set status = 'occupied' where id = new.unit_id;
  elsif tg_op = 'UPDATE' and old.status = 'active' and new.status in ('expired', 'terminated') then
    update public.units set status = 'vacant' where id = new.unit_id and status = 'occupied';
  end if;
  return new;
end;
$$;

create or replace function public.archive_unit(p_unit_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_org_id uuid;
  v_property_id uuid;
  v_status public.unit_status;
  v_active_lease_count integer;
begin
  select org_id, property_id, status into v_org_id, v_property_id, v_status
  from public.units where id = p_unit_id;
  if v_org_id is null then
    raise exception 'not_found: Unit not found';
  end if;
  if not public.has_org_role(v_org_id, 'agent') then
    raise exception 'insufficient_permission: Caller does not have permission to archive this unit';
  end if;
  if not (public.has_property_access(v_property_id, 'property_manager') or public.has_property_access(v_property_id, 'owner')) then
    raise exception 'insufficient_permission: Caller does not have property-level permission to archive this unit';
  end if;
  if v_status = 'archived' then
    return;
  end if;
  select count(*) into v_active_lease_count
  from public.leases where unit_id = p_unit_id and status = 'active';
  if v_active_lease_count > 0 then
    raise exception 'unit_has_active_lease: this unit cannot be archived while it has an active lease -- end the tenancy first';
  end if;
  update public.units set status = 'archived' where id = p_unit_id;
end;
$$;

drop function if exists public.record_unit_occupancy(uuid[], uuid, numeric, numeric, date, public.occupancy_paperwork_status, numeric, numeric, date, text);
drop function if exists public.update_unit_occupancy(uuid, jsonb);
drop function if exists public.confirm_unit_occupancy(uuid);
drop function if exists public.end_unit_occupancy(uuid, text);
drop table if exists public.unit_occupancy_units;
drop table if exists public.unit_occupancies;
drop function if exists public.unit_occupancies_refresh_status();
drop function if exists public.unit_occupancy_units_refresh_status();
drop function if exists public.guard_unit_occupancy_unit();
drop function if exists public.refresh_unit_occupancy_status(uuid);
drop type if exists public.occupancy_paperwork_status;
drop type if exists public.occupancy_status;
delete from supabase_migrations.schema_migrations where version = '20260101000233';
commit;
