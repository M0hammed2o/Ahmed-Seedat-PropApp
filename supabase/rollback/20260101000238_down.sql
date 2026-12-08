-- Rollback for 20260101000238_rental_agreements_without_signed_lease.sql.
-- Refuses to run while any unsigned rental agreement exists: dropping the columns would silently turn
-- those rows into ordinary leases with recurring rent ON (the scheduled generator would then create
-- rent schedules and reminders). End or convert those agreements first.
-- Restores generate_rent_schedules_for_lease (143 body) and record_unit_occupancy (236 body, which
-- reintroduces the arbitrary primary-unit order).
begin;
do $$
begin
  if exists (select 1 from public.leases where agreement_basis = 'unsigned_agreement') then
    raise exception 'rollback refused: % unsigned rental agreement row(s) exist', (select count(*) from public.leases where agreement_basis = 'unsigned_agreement');
  end if;
end $$;

drop function if exists public.create_rental_agreement_from_occupancy(uuid, date, date, numeric);
drop function if exists public.set_rental_agreement_rent_invoicing(uuid, date, numeric);
drop function if exists public.record_rental_agreement_paperwork(uuid, uuid, text);
drop trigger if exists guard_lease_agreement_fields_trigger on public.leases;
drop function if exists public.guard_lease_agreement_fields();

create or replace function public.generate_rent_schedules_for_lease(
  p_lease_id uuid,
  p_through date default (current_date + interval '1 month')::date
)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_lease public.leases%rowtype;
  v_anchor_date date;
  v_period_count integer;
  v_due_date date;
  v_created integer := 0;
begin
  select * into v_lease from public.leases where id = p_lease_id for update;
  if not found then
    raise exception 'Lease % not found', p_lease_id;
  end if;

  -- draft/expired/terminated leases never get new schedule rows -- only an active lease is
  -- expected to keep accruing rent due.
  if v_lease.status <> 'active' then
    return 0;
  end if;

  v_anchor_date := coalesce(v_lease.rent_tracking_start_date, v_lease.start_date);

  select count(*) into v_period_count from public.rent_schedules where lease_id = p_lease_id;

  loop
    v_due_date := (v_anchor_date + (v_period_count || ' months')::interval)::date;
    exit when v_due_date > p_through;
    exit when v_lease.end_date is not null and v_due_date >= v_lease.end_date;

    insert into public.rent_schedules (org_id, lease_id, due_date, amount, status)
    values (v_lease.org_id, v_lease.id, v_due_date, v_lease.rent_amount, 'pending')
    on conflict (lease_id, due_date) do nothing;

    if found then
      v_created := v_created + 1;
    end if;

    v_period_count := v_period_count + 1;
  end loop;

  return v_created;
end;
$$;

revoke execute on function public.generate_rent_schedules_for_lease(uuid, date) from public;
revoke execute on function public.generate_rent_schedules_for_lease(uuid, date) from anon, authenticated;
grant execute on function public.generate_rent_schedules_for_lease(uuid, date) to service_role;

create or replace function public.record_unit_occupancy(
  p_unit_ids uuid[],
  p_tenant_id uuid,
  p_agreed_rent numeric default null,
  p_rent_vat_percent numeric default null,
  p_occupied_since date default null,
  p_lease_paperwork public.occupancy_paperwork_status default 'pending',
  p_declared_deposit_held numeric default null,
  p_declared_balance numeric default null,
  p_declared_balance_as_of date default null,
  p_notes text default null
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_org_id uuid;
  v_property_id uuid;
  v_units integer;
  v_tenant_org uuid;
  v_id uuid;
  v_unit uuid;
  v_first boolean := true;
begin
  if p_unit_ids is null or cardinality(p_unit_ids) = 0 then
    raise exception 'invalid_units: choose at least one unit' using errcode = '22023';
  end if;
  select count(distinct id), min(org_id::text)::uuid, min(property_id::text)::uuid
    into v_units, v_org_id, v_property_id
  from public.units where id = any(p_unit_ids);
  if v_units <> cardinality(array(select distinct unnest(p_unit_ids))) then
    raise exception 'not_found: one or more units were not found' using errcode = 'P0002';
  end if;
  if (select count(distinct property_id) from public.units where id = any(p_unit_ids)) <> 1 then
    raise exception 'occupancy_unit_mismatch: every unit of an occupancy must belong to the same property'
      using errcode = '22023';
  end if;

  if not public.has_org_role(v_org_id, 'agent') or not public.has_property_operations_write(v_property_id) then
    raise exception 'insufficient_permission: you cannot record occupancy for this property' using errcode = '42501';
  end if;
  if not public.org_commercially_active(v_org_id) then
    raise exception 'commercial_setup_required: finish billing setup first' using errcode = '42501';
  end if;

  select org_id into v_tenant_org from public.tenants where id = p_tenant_id;
  if v_tenant_org is null or v_tenant_org <> v_org_id
     or not public.has_tenant_property_access(p_tenant_id, 'read_only') then
    raise exception 'not_found: tenant not found in this organisation' using errcode = 'P0002';
  end if;
  if (p_declared_balance is null) <> (p_declared_balance_as_of is null) then
    raise exception 'invalid_balance: a declared balance needs an as-of date (and vice versa)' using errcode = '22023';
  end if;

  insert into public.unit_occupancies (
    org_id, property_id, tenant_id, status, lease_paperwork, agreed_rent, rent_vat_percent,
    occupied_since, declared_deposit_held, declared_balance, declared_balance_as_of, notes,
    source, verified_at, verified_by
  ) values (
    v_org_id, v_property_id, p_tenant_id, 'occupied', coalesce(p_lease_paperwork, 'pending'), p_agreed_rent,
    p_rent_vat_percent, p_occupied_since, p_declared_deposit_held, p_declared_balance,
    p_declared_balance_as_of, nullif(trim(p_notes), ''), 'manual', now(), auth.uid()
  ) returning id into v_id;

  foreach v_unit in array array(select distinct unnest(p_unit_ids)) loop
    begin
      insert into public.unit_occupancy_units (occupancy_id, unit_id, org_id, is_primary)
      values (v_id, v_unit, v_org_id, v_first);
    exception when unique_violation then
      raise exception 'unit_already_occupied: a unit you chose already has a current occupancy' using errcode = '23505';
    end;
    v_first := false;
  end loop;

  update public.tenants set status = 'active' where id = p_tenant_id and status = 'pending';
  return v_id;
end;
$$;

drop index if exists public.leases_source_occupancy_idx;
drop index if exists public.leases_agreement_group_idx;
alter table public.leases
  drop constraint if exists leases_unsigned_agreement_consistency,
  drop constraint if exists leases_paperwork_completion_consistency,
  drop constraint if exists leases_paperwork_on_file_has_time,
  drop column if exists agreement_basis,
  drop column if exists paperwork_status,
  drop column if exists paperwork_completed_at,
  drop column if exists paperwork_completed_by,
  drop column if exists paperwork_document_id,
  drop column if exists paperwork_note,
  drop column if exists rent_amount_excl_vat,
  drop column if exists rent_vat_percent,
  drop column if exists recurring_rent_invoicing,
  drop column if exists billing_authorised_by,
  drop column if exists billing_authorised_at,
  drop column if exists source_occupancy_id,
  drop column if exists agreement_group_id;
delete from supabase_migrations.schema_migrations where version = '20260101000238';
commit;
