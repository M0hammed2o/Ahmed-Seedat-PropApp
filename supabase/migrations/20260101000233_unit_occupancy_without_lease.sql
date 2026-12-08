-- 233: Occupancy without a lease.
--
-- Landlords onboarding an existing portfolio often have tenants in place long before the lease
-- paperwork is in Proplyst (or before a signed lease exists at all). Until now the only link from a
-- tenant to a unit was a lease, a lease needs a commencement date (NOT NULL), and an ACTIVE lease
-- immediately starts rent schedules and automatic WhatsApp reminders. So the only way to show an
-- occupied unit was to invent a commencement date and switch billing on.
--
-- This migration separates OCCUPANCY from LEASE DOCUMENTATION:
--   * unit_occupancies       -- who occupies which unit(s), agreed rent, VAT treatment, declared
--                               deposit/balance, and whether the lease paperwork is pending.
--   * unit_occupancy_units   -- the unit(s) an occupancy covers: one tenant may occupy several
--                               units on ONE rent (no charge is ever split between units).
--
-- An occupancy never bills, never creates rent schedules, never sends a message and never posts to
-- the ledger: billing starts only when a real lease (with a real commencement date) is recorded and
-- activated through the existing lease flow. When that happens, the occupancy of that unit is
-- superseded by the lease automatically.
--
-- Statuses:
--   pending_verification  -- e.g. staged from a historical rental schedule; does NOT mark the unit
--                            occupied (a name on an old schedule is not proof of current occupancy).
--   occupied              -- confirmed by an authorised user; the unit shows as occupied.
--   ended                 -- the tenant left / the record was withdrawn.
--   superseded_by_lease   -- a lease now governs every unit this occupancy covered.
--
-- units.status stays the single source the dashboards, reports, Android and the assistant read:
-- refresh_unit_occupancy_status() derives 'occupied' from an active lease OR a confirmed occupancy,
-- and reverts to 'vacant' only when neither exists (never touching 'maintenance' or 'archived').

create type public.occupancy_status as enum ('pending_verification', 'occupied', 'ended', 'superseded_by_lease');
create type public.occupancy_paperwork_status as enum ('pending', 'on_file', 'not_applicable');

create table public.unit_occupancies (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete cascade,
  property_id uuid not null references public.properties(id) on delete cascade,
  tenant_id uuid not null references public.tenants(id) on delete restrict,
  status public.occupancy_status not null default 'occupied',
  lease_paperwork public.occupancy_paperwork_status not null default 'pending',
  -- Monthly rent excluding VAT, as agreed. Null when not yet known.
  agreed_rent numeric(12,2) check (agreed_rent is null or agreed_rent >= 0),
  -- Null = VAT treatment not specified; 0 = explicitly no VAT; 15 = standard rate. Never inferred.
  rent_vat_percent numeric(5,2) check (rent_vat_percent is null or (rent_vat_percent >= 0 and rent_vat_percent <= 100)),
  -- Null = unknown. Never defaulted: a missing date must not become an invented one.
  occupied_since date,
  -- Declared by the landlord; NOT a trust-ledger posting and not treated as cash received.
  declared_deposit_held numeric(12,2) check (declared_deposit_held is null or declared_deposit_held >= 0),
  -- Declared balance at a date: positive = tenant owes, negative = tenant in credit. Not posted.
  declared_balance numeric(12,2),
  declared_balance_as_of date,
  notes text check (notes is null or char_length(notes) <= 2000),
  source text not null default 'manual' check (source in ('manual', 'rental_schedule_import', 'demo_migration')),
  source_reference text check (source_reference is null or char_length(source_reference) <= 200),
  import_id uuid,
  superseded_by_lease_id uuid references public.leases(id) on delete set null,
  verified_at timestamptz,
  verified_by uuid references auth.users(id) on delete set null,
  ended_at timestamptz,
  end_reason text check (end_reason is null or char_length(end_reason) <= 500),
  created_by uuid references auth.users(id) on delete set null default auth.uid(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check ((declared_balance is null) = (declared_balance_as_of is null)),
  check ((status in ('ended', 'superseded_by_lease')) = (ended_at is not null)),
  check (status <> 'occupied' or verified_at is not null)
);

comment on table public.unit_occupancies is
  'Occupancy of one or more units by a tenant, independent of lease documentation. Never bills:
   rent schedules, invoices and reminders start only from an activated lease (migration 233).';

create index unit_occupancies_org_idx on public.unit_occupancies (org_id);
create index unit_occupancies_property_idx on public.unit_occupancies (property_id);
create index unit_occupancies_tenant_idx on public.unit_occupancies (tenant_id);
create index unit_occupancies_import_idx on public.unit_occupancies (import_id) where import_id is not null;

create table public.unit_occupancy_units (
  occupancy_id uuid not null references public.unit_occupancies(id) on delete cascade,
  unit_id uuid not null references public.units(id) on delete restrict,
  org_id uuid not null references public.organizations(id) on delete cascade,
  is_primary boolean not null default false,
  released_at timestamptz,
  release_reason text check (release_reason is null or char_length(release_reason) <= 200),
  created_at timestamptz not null default now(),
  primary key (occupancy_id, unit_id)
);

-- One current claimant per unit (a confirmed occupancy or one awaiting verification).
create unique index unit_occupancy_units_one_current_per_unit
  on public.unit_occupancy_units (unit_id) where released_at is null;
create index unit_occupancy_units_unit_idx on public.unit_occupancy_units (unit_id);

alter table public.unit_occupancies enable row level security;
alter table public.unit_occupancy_units enable row level security;

-- Reads: org member AND property access (agreed rent is financial, so the owner-only read path
-- used for units does not apply -- same rule migration 220 applied to the money tables).
create policy unit_occupancies_select on public.unit_occupancies
  for select to authenticated
  using (
    public.has_org_role(org_id, 'viewer')
    and property_id in (select public.caller_accessible_property_ids('read_only'))
  );

create policy unit_occupancy_units_select on public.unit_occupancy_units
  for select to authenticated
  using (
    public.has_org_role(org_id, 'viewer')
    and exists (
      select 1 from public.unit_occupancies o
      where o.id = unit_occupancy_units.occupancy_id
        and o.property_id in (select public.caller_accessible_property_ids('read_only'))
    )
  );
-- No client INSERT/UPDATE/DELETE policies: every write goes through the RPCs below, which check
-- roles and property access explicitly and keep the occupancy and its units consistent.

-- Supabase's default privileges grant anon/authenticated every table right on new tables, leaving
-- RLS as the only barrier. Revoke writes explicitly as well (defence in depth).
revoke all on public.unit_occupancies, public.unit_occupancy_units from anon, authenticated;
grant select on public.unit_occupancies, public.unit_occupancy_units to authenticated;

create trigger unit_occupancies_audit_trigger
  after insert or update or delete on public.unit_occupancies
  for each row execute function public.log_audit_event_trigger();

-- ---------------------------------------------------------------------------------------------
-- Unit status derivation

create or replace function public.refresh_unit_occupancy_status(p_unit_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_status public.unit_status;
  v_occupied boolean;
begin
  select status into v_status from public.units where id = p_unit_id for update;
  if v_status is null or v_status = 'archived' then
    return;
  end if;
  v_occupied :=
    exists (select 1 from public.leases where unit_id = p_unit_id and status = 'active')
    or exists (
      select 1 from public.unit_occupancy_units ou
      join public.unit_occupancies o on o.id = ou.occupancy_id
      where ou.unit_id = p_unit_id and ou.released_at is null and o.status = 'occupied'
    );
  if v_occupied and v_status <> 'occupied' then
    update public.units set status = 'occupied' where id = p_unit_id;
  elsif not v_occupied and v_status = 'occupied' then
    update public.units set status = 'vacant' where id = p_unit_id;
  end if;
end;
$$;

revoke all on function public.refresh_unit_occupancy_status(uuid) from public, anon, authenticated;

comment on function public.refresh_unit_occupancy_status(uuid) is
  'Derives units.status occupied/vacant from active leases AND confirmed occupancies (233). Never
   overwrites maintenance or archived. Internal: called by triggers only.';

-- Lease trigger (replaces the 079 body): a lease becoming active supersedes any occupancy of that
-- unit; a lease ending re-derives the status instead of blindly setting vacant.
create or replace function public.sync_unit_status_from_lease()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_occ record;
begin
  if new.status = 'active' and (tg_op = 'INSERT' or old.status is distinct from 'active') then
    for v_occ in
      select ou.occupancy_id
      from public.unit_occupancy_units ou
      where ou.unit_id = new.unit_id and ou.released_at is null
    loop
      update public.unit_occupancy_units
        set released_at = now(), release_reason = 'lease_activated'
        where occupancy_id = v_occ.occupancy_id and unit_id = new.unit_id and released_at is null;
      if not exists (
        select 1 from public.unit_occupancy_units
        where occupancy_id = v_occ.occupancy_id and released_at is null
      ) then
        update public.unit_occupancies
          set status = 'superseded_by_lease', superseded_by_lease_id = new.id,
              ended_at = now(), end_reason = 'Superseded by an activated lease', updated_at = now()
          where id = v_occ.occupancy_id and status in ('pending_verification', 'occupied');
      end if;
    end loop;
    update public.units set status = 'occupied' where id = new.unit_id and status <> 'archived';
  elsif tg_op = 'UPDATE' and old.status = 'active' and new.status in ('expired', 'terminated') then
    perform public.refresh_unit_occupancy_status(new.unit_id);
  end if;
  return new;
end;
$$;

-- Occupancy-unit guard: same org and property, unit not archived, no active lease on the unit.
create or replace function public.guard_unit_occupancy_unit()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_occ public.unit_occupancies%rowtype;
  v_unit public.units%rowtype;
begin
  select * into v_occ from public.unit_occupancies where id = new.occupancy_id;
  select * into v_unit from public.units where id = new.unit_id;
  if v_unit.id is null then
    raise exception 'not_found: Unit not found' using errcode = 'P0002';
  end if;
  if v_unit.org_id <> v_occ.org_id or v_unit.property_id <> v_occ.property_id or new.org_id <> v_occ.org_id then
    raise exception 'occupancy_unit_mismatch: every unit of an occupancy must belong to the same property'
      using errcode = '22023';
  end if;
  if new.released_at is null then
    if v_unit.status = 'archived' then
      raise exception 'unit_archived: an archived unit cannot be occupied' using errcode = '22023';
    end if;
    if exists (select 1 from public.leases where unit_id = new.unit_id and status = 'active') then
      raise exception 'unit_has_active_lease: this unit already has an active lease' using errcode = '22023';
    end if;
  end if;
  return new;
end;
$$;

create trigger guard_unit_occupancy_unit_trigger
  before insert or update of unit_id, released_at on public.unit_occupancy_units
  for each row execute function public.guard_unit_occupancy_unit();

create or replace function public.unit_occupancy_units_refresh_status()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if tg_op in ('UPDATE', 'DELETE') then
    perform public.refresh_unit_occupancy_status(old.unit_id);
  end if;
  if tg_op in ('INSERT', 'UPDATE') and (tg_op = 'INSERT' or new.unit_id <> old.unit_id) then
    perform public.refresh_unit_occupancy_status(new.unit_id);
  end if;
  return coalesce(new, old);
end;
$$;

create trigger unit_occupancy_units_refresh_status_trigger
  after insert or update or delete on public.unit_occupancy_units
  for each row execute function public.unit_occupancy_units_refresh_status();

create or replace function public.unit_occupancies_refresh_status()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_unit uuid;
begin
  if new.status is distinct from old.status then
    if new.status in ('ended', 'superseded_by_lease') then
      update public.unit_occupancy_units
        set released_at = coalesce(released_at, now()),
            release_reason = coalesce(release_reason, new.status::text)
        where occupancy_id = new.id and released_at is null;
    end if;
    for v_unit in select unit_id from public.unit_occupancy_units where occupancy_id = new.id loop
      perform public.refresh_unit_occupancy_status(v_unit);
    end loop;
  end if;
  return new;
end;
$$;

create trigger unit_occupancies_refresh_status_trigger
  after update of status on public.unit_occupancies
  for each row execute function public.unit_occupancies_refresh_status();

revoke all on function public.guard_unit_occupancy_unit() from public, anon, authenticated;
revoke all on function public.unit_occupancy_units_refresh_status() from public, anon, authenticated;
revoke all on function public.unit_occupancies_refresh_status() from public, anon, authenticated;

-- archive_unit (latest: 148) gains a guard: a unit with a current occupancy cannot be archived.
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
    return; -- idempotent
  end if;

  select count(*) into v_active_lease_count
  from public.leases where unit_id = p_unit_id and status = 'active';
  if v_active_lease_count > 0 then
    raise exception 'unit_has_active_lease: this unit cannot be archived while it has an active lease -- end the tenancy first';
  end if;

  if exists (select 1 from public.unit_occupancy_units where unit_id = p_unit_id and released_at is null) then
    raise exception 'unit_has_current_occupancy: this unit cannot be archived while it is occupied -- end the occupancy first';
  end if;

  update public.units set status = 'archived' where id = p_unit_id;
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- RPCs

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
  if v_tenant_org is null or v_tenant_org <> v_org_id then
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

  -- A manually created tenant stays 'pending' until something marks them as a current tenant;
  -- a confirmed occupancy is that signal.
  update public.tenants set status = 'active' where id = p_tenant_id and status = 'pending';

  return v_id;
end;
$$;

create or replace function public.update_unit_occupancy(p_occupancy_id uuid, p_changes jsonb)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_occ public.unit_occupancies%rowtype;
  v_key text;
begin
  select * into v_occ from public.unit_occupancies where id = p_occupancy_id for update;
  if v_occ.id is null then
    raise exception 'not_found: occupancy not found' using errcode = 'P0002';
  end if;
  if not public.has_org_role(v_occ.org_id, 'agent') or not public.has_property_operations_write(v_occ.property_id) then
    raise exception 'insufficient_permission: you cannot change this occupancy' using errcode = '42501';
  end if;
  if v_occ.status not in ('pending_verification', 'occupied') then
    raise exception 'occupancy_closed: an ended occupancy cannot be changed' using errcode = '22023';
  end if;
  for v_key in select jsonb_object_keys(coalesce(p_changes, '{}'::jsonb)) loop
    if v_key not in ('agreed_rent', 'rent_vat_percent', 'occupied_since', 'lease_paperwork',
                     'declared_deposit_held', 'declared_balance', 'declared_balance_as_of', 'notes') then
      raise exception 'invalid_field: % cannot be changed here', v_key using errcode = '22023';
    end if;
  end loop;

  update public.unit_occupancies set
    agreed_rent = case when p_changes ? 'agreed_rent' then (p_changes->>'agreed_rent')::numeric else agreed_rent end,
    rent_vat_percent = case when p_changes ? 'rent_vat_percent' then (p_changes->>'rent_vat_percent')::numeric else rent_vat_percent end,
    occupied_since = case when p_changes ? 'occupied_since' then (p_changes->>'occupied_since')::date else occupied_since end,
    lease_paperwork = case when p_changes ? 'lease_paperwork' then (p_changes->>'lease_paperwork')::public.occupancy_paperwork_status else lease_paperwork end,
    declared_deposit_held = case when p_changes ? 'declared_deposit_held' then (p_changes->>'declared_deposit_held')::numeric else declared_deposit_held end,
    declared_balance = case when p_changes ? 'declared_balance' then (p_changes->>'declared_balance')::numeric else declared_balance end,
    declared_balance_as_of = case when p_changes ? 'declared_balance_as_of' then (p_changes->>'declared_balance_as_of')::date else declared_balance_as_of end,
    notes = case when p_changes ? 'notes' then nullif(trim(p_changes->>'notes'), '') else notes end,
    updated_at = now()
  where id = p_occupancy_id;
end;
$$;

-- Confirms an occupancy staged for verification (e.g. from an imported schedule).
create or replace function public.confirm_unit_occupancy(p_occupancy_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_occ public.unit_occupancies%rowtype;
begin
  select * into v_occ from public.unit_occupancies where id = p_occupancy_id for update;
  if v_occ.id is null then
    raise exception 'not_found: occupancy not found' using errcode = 'P0002';
  end if;
  if not public.has_org_role(v_occ.org_id, 'agent') or not public.has_property_operations_write(v_occ.property_id) then
    raise exception 'insufficient_permission: you cannot confirm this occupancy' using errcode = '42501';
  end if;
  if v_occ.status = 'occupied' then
    return; -- idempotent
  end if;
  if v_occ.status <> 'pending_verification' then
    raise exception 'occupancy_closed: only an occupancy awaiting verification can be confirmed' using errcode = '22023';
  end if;
  update public.unit_occupancies
    set status = 'occupied', verified_at = now(), verified_by = auth.uid(), updated_at = now()
    where id = p_occupancy_id;
  update public.tenants set status = 'active' where id = v_occ.tenant_id and status = 'pending';
end;
$$;

create or replace function public.end_unit_occupancy(p_occupancy_id uuid, p_reason text default null)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_occ public.unit_occupancies%rowtype;
begin
  select * into v_occ from public.unit_occupancies where id = p_occupancy_id for update;
  if v_occ.id is null then
    raise exception 'not_found: occupancy not found' using errcode = 'P0002';
  end if;
  if not public.has_org_role(v_occ.org_id, 'agent') or not public.has_property_operations_write(v_occ.property_id) then
    raise exception 'insufficient_permission: you cannot end this occupancy' using errcode = '42501';
  end if;
  if v_occ.status in ('ended', 'superseded_by_lease') then
    return; -- idempotent
  end if;
  update public.unit_occupancies
    set status = 'ended', ended_at = now(), end_reason = nullif(trim(p_reason), ''), updated_at = now()
    where id = p_occupancy_id;
end;
$$;

revoke all on function public.record_unit_occupancy(uuid[], uuid, numeric, numeric, date, public.occupancy_paperwork_status, numeric, numeric, date, text) from public, anon;
revoke all on function public.update_unit_occupancy(uuid, jsonb) from public, anon;
revoke all on function public.confirm_unit_occupancy(uuid) from public, anon;
revoke all on function public.end_unit_occupancy(uuid, text) from public, anon;
grant execute on function public.record_unit_occupancy(uuid[], uuid, numeric, numeric, date, public.occupancy_paperwork_status, numeric, numeric, date, text) to authenticated, service_role;
grant execute on function public.update_unit_occupancy(uuid, jsonb) to authenticated, service_role;
grant execute on function public.confirm_unit_occupancy(uuid) to authenticated, service_role;
grant execute on function public.end_unit_occupancy(uuid, text) to authenticated, service_role;
