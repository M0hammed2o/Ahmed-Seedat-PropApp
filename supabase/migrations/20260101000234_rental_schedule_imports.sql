-- 234: Rental-schedule imports (staged, reconciled, transactional, idempotent, reversible).
--
-- A landlord's existing rental schedule (Excel) is parsed and reconciled in the application (see
-- apps/admin/lib/rentalScheduleImport). This migration stores the result and turns approved parts
-- of it into Proplyst records, following the cemetery record-import pattern (migration 198):
--
--   stage_rental_schedule_import   -- stores the parsed sheet: one row per source record with its
--                                     displayed AND recalculated figures, formulas and issues.
--                                     Idempotent on (org, file SHA-256, sheet).
--   commit_rental_schedule_import  -- one transaction: creates or links properties, units, tenants
--                                     and occupancies AWAITING VERIFICATION. It never creates a
--                                     lease, rent schedule, invoice, payment, journal entry, trust
--                                     posting or message: the schedule is historical evidence, and
--                                     billing starts only from a verified, activated lease.
--   revert_rental_schedule_import  -- compensating operation: removes what the commit created and
--                                     nothing else; anything confirmed or used since is kept.
--
-- Imports are portfolio-wide by nature, so only a principal or a manager with access to ALL
-- properties may read or run them.

create table public.rental_schedule_imports (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete cascade,
  file_name text not null check (char_length(file_name) between 1 and 255),
  file_sha256 text not null check (file_sha256 ~ '^[0-9a-f]{64}$'),
  sheet_name text not null check (char_length(sheet_name) between 1 and 120),
  schedule_title text check (schedule_title is null or char_length(schedule_title) <= 300),
  -- The month the schedule's figures relate to. Historical: never treated as current balances.
  period_month date not null check (period_month = date_trunc('month', period_month)::date),
  parser_version text not null check (char_length(parser_version) <= 40),
  status text not null default 'staged' check (status in ('staged', 'committed', 'reverted')),
  summary jsonb not null default '{}'::jsonb,
  issues jsonb not null default '[]'::jsonb,
  commit_plan jsonb,
  commit_result jsonb,
  revert_result jsonb,
  created_by uuid references auth.users(id) on delete set null default auth.uid(),
  created_at timestamptz not null default now(),
  committed_at timestamptz,
  committed_by uuid references auth.users(id) on delete set null,
  reverted_at timestamptz,
  reverted_by uuid references auth.users(id) on delete set null,
  unique (org_id, file_sha256, sheet_name),
  check ((status = 'staged') = (committed_at is null)),
  check ((status = 'reverted') = (reverted_at is not null))
);

create table public.rental_schedule_import_rows (
  id uuid primary key default gen_random_uuid(),
  import_id uuid not null references public.rental_schedule_imports(id) on delete cascade,
  org_id uuid not null references public.organizations(id) on delete cascade,
  source_row integer not null check (source_row > 0),
  source_key text not null check (char_length(source_key) <= 200),
  -- The sheet's own reference number: a label only (schedules repeat and skip them).
  source_ref integer,
  section_key text not null check (char_length(section_key) <= 20),
  entity_label text check (entity_label is null or char_length(entity_label) <= 200),
  property_label text check (property_label is null or char_length(property_label) <= 200),
  property_address text check (property_address is null or char_length(property_address) <= 200),
  summary_group text check (summary_group is null or char_length(summary_group) <= 220),
  record_class text not null check (record_class in ('tenant', 'vacant', 'placeholder', 'ambiguous_label')),
  raw_name text check (raw_name is null or char_length(raw_name) <= 300),
  tenant_name text check (tenant_name is null or char_length(tenant_name) <= 200),
  unit_codes text[] not null default '{}',
  area_m2 numeric(10,2),
  vat_percent numeric(5,2),
  amounts jsonb not null,
  annotations jsonb not null default '{}'::jsonb,
  issue_codes text[] not null default '{}',
  outcome text check (outcome is null or outcome in ('created', 'matched', 'skipped', 'conflict')),
  outcome_note text check (outcome_note is null or char_length(outcome_note) <= 500),
  property_id uuid references public.properties(id) on delete set null,
  unit_ids uuid[] not null default '{}',
  created_unit_ids uuid[] not null default '{}',
  tenant_id uuid references public.tenants(id) on delete set null,
  tenant_created boolean not null default false,
  occupancy_id uuid references public.unit_occupancies(id) on delete set null,
  unique (import_id, source_row)
);

create index rental_schedule_import_rows_import_idx on public.rental_schedule_import_rows (import_id);

alter table public.unit_occupancies
  add constraint unit_occupancies_import_fk foreign key (import_id)
  references public.rental_schedule_imports(id) on delete set null;

alter table public.rental_schedule_imports enable row level security;
alter table public.rental_schedule_import_rows enable row level security;
revoke all on public.rental_schedule_imports, public.rental_schedule_import_rows from anon, authenticated;
grant select on public.rental_schedule_imports, public.rental_schedule_import_rows to authenticated;

-- Portfolio-wide privilege: principal, or manager whose property access mode is 'all'.
create or replace function public.caller_can_import_portfolio(p_org_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select public.has_org_role(p_org_id, 'manager')
     and exists (
       select 1 from public.organization_members m
       where m.org_id = p_org_id and m.user_id = auth.uid() and m.status = 'active'
         and m.role in ('principal', 'manager') and m.property_access_mode = 'all'
         and not coalesce(m.suspended_by_plan, false)
     );
$$;
revoke all on function public.caller_can_import_portfolio(uuid) from public, anon;
grant execute on function public.caller_can_import_portfolio(uuid) to authenticated, service_role;

create policy rental_schedule_imports_select on public.rental_schedule_imports
  for select to authenticated using (public.caller_can_import_portfolio(org_id));
create policy rental_schedule_import_rows_select on public.rental_schedule_import_rows
  for select to authenticated using (public.caller_can_import_portfolio(org_id));

create trigger rental_schedule_imports_audit_trigger
  after insert or update or delete on public.rental_schedule_imports
  for each row execute function public.log_audit_event_trigger();

-- ---------------------------------------------------------------------------------------------

create or replace function public.stage_rental_schedule_import(
  p_org_id uuid,
  p_file_name text,
  p_file_sha256 text,
  p_sheet_name text,
  p_schedule_title text,
  p_period_month date,
  p_parser_version text,
  p_summary jsonb,
  p_issues jsonb,
  p_rows jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_existing public.rental_schedule_imports%rowtype;
  v_id uuid;
  v_row jsonb;
begin
  if not public.caller_can_import_portfolio(p_org_id) then
    raise exception 'insufficient_permission: only a principal or an all-properties manager can import a rental schedule'
      using errcode = '42501';
  end if;
  if jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) > 5000 then
    raise exception 'invalid_rows: rows must be an array of at most 5000 records' using errcode = '22023';
  end if;

  select * into v_existing from public.rental_schedule_imports
  where org_id = p_org_id and file_sha256 = lower(p_file_sha256) and sheet_name = p_sheet_name;
  if v_existing.id is not null then
    return jsonb_build_object('id', v_existing.id, 'duplicate', true, 'status', v_existing.status);
  end if;

  insert into public.rental_schedule_imports (
    org_id, file_name, file_sha256, sheet_name, schedule_title, period_month, parser_version, summary, issues
  ) values (
    p_org_id, p_file_name, lower(p_file_sha256), p_sheet_name, p_schedule_title,
    date_trunc('month', p_period_month)::date, p_parser_version, coalesce(p_summary, '{}'::jsonb), coalesce(p_issues, '[]'::jsonb)
  ) returning id into v_id;

  for v_row in select * from jsonb_array_elements(p_rows) loop
    insert into public.rental_schedule_import_rows (
      import_id, org_id, source_row, source_key, source_ref, section_key, entity_label, property_label,
      property_address, summary_group, record_class, raw_name, tenant_name, unit_codes, area_m2,
      vat_percent, amounts, annotations, issue_codes
    ) values (
      v_id, p_org_id, (v_row->>'source_row')::integer, v_row->>'source_key', (v_row->>'source_ref')::integer,
      v_row->>'section_key', v_row->>'entity_label', v_row->>'property_label', v_row->>'property_address',
      v_row->>'summary_group', v_row->>'record_class', v_row->>'raw_name', v_row->>'tenant_name',
      coalesce(array(select jsonb_array_elements_text(v_row->'unit_codes')), '{}'),
      (v_row->>'area_m2')::numeric, (v_row->>'vat_percent')::numeric, coalesce(v_row->'amounts', '{}'::jsonb),
      coalesce(v_row->'annotations', '{}'::jsonb),
      coalesce(array(select jsonb_array_elements_text(v_row->'issue_codes')), '{}')
    );
  end loop;

  return jsonb_build_object('id', v_id, 'duplicate', false, 'status', 'staged');
end;
$$;

-- Finds or creates a unit by label within a property. Returns (unit id, created?).
create or replace function public.rental_import_ensure_unit(
  p_org_id uuid, p_property_id uuid, p_label text, p_size_sqm numeric
)
returns table (unit_id uuid, created boolean)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_id uuid;
begin
  select u.id into v_id from public.units u
  where u.property_id = p_property_id and lower(trim(u.unit_label)) = lower(trim(p_label)) and u.status <> 'archived'
  order by u.created_at limit 1;
  if v_id is not null then
    return query select v_id, false;
    return;
  end if;
  insert into public.units (property_id, org_id, unit_label, size_sqm, status)
  values (p_property_id, p_org_id, left(p_label, 60), p_size_sqm, 'vacant')
  returning id into v_id;
  return query select v_id, true;
end;
$$;
revoke all on function public.rental_import_ensure_unit(uuid, uuid, text, numeric) from public, anon, authenticated;

create or replace function public.commit_rental_schedule_import(p_import_id uuid, p_plan jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_imp public.rental_schedule_imports%rowtype;
  v_section jsonb;
  v_action text;
  v_property_id uuid;
  v_section_property jsonb := '{}'::jsonb;
  v_created_properties uuid[] := '{}';
  v_include_rows integer[];
  v_row public.rental_schedule_import_rows%rowtype;
  v_unit_labels text[];
  v_label text;
  v_unit record;
  v_unit_ids uuid[];
  v_uid uuid;
  v_created_units uuid[];
  v_tenant_id uuid;
  v_tenant_created boolean;
  v_existing_occ record;
  v_occ_id uuid;
  v_first boolean;
  v_rent numeric;
  v_deposit numeric;
  v_counts jsonb := jsonb_build_object('properties_created', 0, 'properties_linked', 0, 'units_created', 0,
    'units_matched', 0, 'tenants_created', 0, 'tenants_matched', 0, 'occupancies_created', 0,
    'occupancies_matched', 0, 'rows_skipped', 0, 'rows_conflict', 0);
begin
  select * into v_imp from public.rental_schedule_imports where id = p_import_id for update;
  if v_imp.id is null then
    raise exception 'not_found: import not found' using errcode = 'P0002';
  end if;
  if not public.caller_can_import_portfolio(v_imp.org_id) then
    raise exception 'insufficient_permission: only a principal or an all-properties manager can import a rental schedule'
      using errcode = '42501';
  end if;
  if v_imp.status <> 'staged' then
    raise exception 'import_not_staged: this import has already been %', v_imp.status using errcode = '22023';
  end if;
  if not public.org_commercially_active(v_imp.org_id) then
    raise exception 'commercial_setup_required: finish billing setup first' using errcode = '42501';
  end if;

  v_include_rows := coalesce(array(select (jsonb_array_elements_text(coalesce(p_plan->'include_ambiguous_rows', '[]'::jsonb)))::integer), '{}');

  -- 1. Sections -> properties
  for v_section in select * from jsonb_array_elements(coalesce(p_plan->'sections', '[]'::jsonb)) loop
    v_action := v_section->>'action';
    if v_action = 'create' then
      v_property_id := public.create_property(
        v_imp.org_id,
        v_section->>'nickname',
        v_section->>'address_line1',
        v_section->>'city',
        coalesce(nullif(v_section->>'country', ''), 'ZA'),
        coalesce(nullif(v_section->>'property_type', ''), 'commercial')::public.property_type,
        nullif(v_section->>'address_line2', ''),
        null, null, null, null,
        'Created by rental-schedule import ' || v_imp.id::text
      );
      v_created_properties := v_created_properties || v_property_id;
      v_counts := jsonb_set(v_counts, '{properties_created}', to_jsonb((v_counts->>'properties_created')::int + 1));
    elsif v_action = 'link' then
      v_property_id := (v_section->>'property_id')::uuid;
      if not exists (select 1 from public.properties where id = v_property_id and org_id = v_imp.org_id and status <> 'archived') then
        raise exception 'not_found: linked property % is not an active property of this organisation', v_property_id using errcode = 'P0002';
      end if;
      v_counts := jsonb_set(v_counts, '{properties_linked}', to_jsonb((v_counts->>'properties_linked')::int + 1));
    elsif v_action = 'skip' then
      continue;
    else
      raise exception 'invalid_plan: section action must be create, link or skip' using errcode = '22023';
    end if;
    if not public.has_property_operations_write(v_property_id) then
      raise exception 'insufficient_permission: no operations access to property %', v_property_id using errcode = '42501';
    end if;
    v_section_property := v_section_property || jsonb_build_object(v_section->>'key', v_property_id);
  end loop;

  -- 2. Records
  for v_row in
    select * from public.rental_schedule_import_rows where import_id = p_import_id order by source_row
  loop
    v_property_id := (v_section_property->>v_row.section_key)::uuid;
    if v_property_id is null then
      update public.rental_schedule_import_rows set outcome = 'skipped', outcome_note = 'Section not imported' where id = v_row.id;
      v_counts := jsonb_set(v_counts, '{rows_skipped}', to_jsonb((v_counts->>'rows_skipped')::int + 1));
      continue;
    end if;
    if v_row.record_class = 'placeholder'
       or (v_row.record_class = 'ambiguous_label' and not (v_row.source_row = any(v_include_rows))) then
      update public.rental_schedule_import_rows
        set outcome = 'skipped', property_id = v_property_id,
            outcome_note = case when v_row.record_class = 'placeholder' then 'Blank placeholder row' else 'Ambiguous label: not confirmed as a tenant' end
        where id = v_row.id;
      v_counts := jsonb_set(v_counts, '{rows_skipped}', to_jsonb((v_counts->>'rows_skipped')::int + 1));
      continue;
    end if;
    if v_row.record_class = 'vacant' and cardinality(v_row.unit_codes) = 0 then
      update public.rental_schedule_import_rows
        set outcome = 'skipped', property_id = v_property_id, outcome_note = 'Vacant entry without a unit identifier'
        where id = v_row.id;
      v_counts := jsonb_set(v_counts, '{rows_skipped}', to_jsonb((v_counts->>'rows_skipped')::int + 1));
      continue;
    end if;

    -- Units: the schedule's own unit codes, or a clearly-labelled staging unit when it has none.
    v_unit_labels := case when cardinality(v_row.unit_codes) > 0 then v_row.unit_codes
                          else array['Unassigned (schedule row ' || v_row.source_row || ')'] end;
    v_unit_ids := '{}';
    v_created_units := '{}';
    foreach v_label in array v_unit_labels loop
      select * into v_unit from public.rental_import_ensure_unit(
        v_imp.org_id, v_property_id, v_label,
        case when cardinality(v_unit_labels) = 1 then v_row.area_m2 else null end  -- combined areas are never split
      );
      v_unit_ids := v_unit_ids || v_unit.unit_id;
      if v_unit.created then
        v_created_units := v_created_units || v_unit.unit_id;
        v_counts := jsonb_set(v_counts, '{units_created}', to_jsonb((v_counts->>'units_created')::int + 1));
      else
        v_counts := jsonb_set(v_counts, '{units_matched}', to_jsonb((v_counts->>'units_matched')::int + 1));
      end if;
    end loop;

    if v_row.record_class = 'vacant' then
      update public.rental_schedule_import_rows
        set outcome = case when cardinality(v_created_units) > 0 then 'created' else 'matched' end,
            property_id = v_property_id, unit_ids = v_unit_ids, created_unit_ids = v_created_units,
            outcome_note = 'Vacant unit; no tenant created and no amount applied'
        where id = v_row.id;
      continue;
    end if;

    -- Conflicts are decided BEFORE any tenant is created, so a conflicting row leaves nothing behind.
    -- An existing current occupancy of these units by a tenant of the SAME name is a match
    -- (idempotent re-import); by anyone else, a conflict. An active lease is always a conflict.
    select o.id, o.tenant_id, t.full_name into v_existing_occ
    from public.unit_occupancy_units ou
    join public.unit_occupancies o on o.id = ou.occupancy_id
    join public.tenants t on t.id = o.tenant_id
    where ou.unit_id = any(v_unit_ids) and ou.released_at is null
    limit 1;
    if v_existing_occ.id is not null then
      if lower(regexp_replace(trim(v_existing_occ.full_name), '\s+', ' ', 'g'))
         = lower(regexp_replace(trim(coalesce(v_row.tenant_name, v_row.raw_name)), '\s+', ' ', 'g')) then
        update public.rental_schedule_import_rows
          set outcome = 'matched', outcome_note = 'Already recorded',
              property_id = v_property_id, unit_ids = v_unit_ids, created_unit_ids = v_created_units,
              tenant_id = v_existing_occ.tenant_id, tenant_created = false, occupancy_id = v_existing_occ.id
          where id = v_row.id;
        v_counts := jsonb_set(v_counts, '{occupancies_matched}', to_jsonb((v_counts->>'occupancies_matched')::int + 1));
      else
        update public.rental_schedule_import_rows
          set outcome = 'conflict', outcome_note = 'Unit already occupied by another tenant; not changed',
              property_id = v_property_id, unit_ids = v_unit_ids, created_unit_ids = v_created_units
          where id = v_row.id;
        v_counts := jsonb_set(v_counts, '{rows_conflict}', to_jsonb((v_counts->>'rows_conflict')::int + 1));
      end if;
      continue;
    end if;
    if exists (select 1 from public.leases where unit_id = any(v_unit_ids) and status = 'active') then
      update public.rental_schedule_import_rows
        set outcome = 'conflict', outcome_note = 'Unit already has an active lease; not changed',
            property_id = v_property_id, unit_ids = v_unit_ids, created_unit_ids = v_created_units
        where id = v_row.id;
      v_counts := jsonb_set(v_counts, '{rows_conflict}', to_jsonb((v_counts->>'rows_conflict')::int + 1));
      continue;
    end if;

    -- Tenant: reuse an existing tenant of the same name in this organisation.
    v_tenant_created := false;
    select t.id into v_tenant_id from public.tenants t
    where t.org_id = v_imp.org_id
      and lower(regexp_replace(trim(t.full_name), '\s+', ' ', 'g')) = lower(regexp_replace(trim(coalesce(v_row.tenant_name, v_row.raw_name)), '\s+', ' ', 'g'))
    order by t.created_at limit 1;
    if v_tenant_id is null then
      insert into public.tenants (org_id, full_name, status)
      values (v_imp.org_id, left(coalesce(v_row.tenant_name, v_row.raw_name), 200), 'pending')
      returning id into v_tenant_id;
      v_tenant_created := true;
      v_counts := jsonb_set(v_counts, '{tenants_created}', to_jsonb((v_counts->>'tenants_created')::int + 1));
    else
      v_counts := jsonb_set(v_counts, '{tenants_matched}', to_jsonb((v_counts->>'tenants_matched')::int + 1));
    end if;

    v_rent := nullif((v_row.amounts->'basicRent'->>'displayed')::numeric, 0);
    v_deposit := nullif((v_row.amounts->'deposit'->>'displayed')::numeric, 0);
    insert into public.unit_occupancies (
      org_id, property_id, tenant_id, status, lease_paperwork, agreed_rent, rent_vat_percent,
      declared_deposit_held, notes, source, source_reference, import_id
    ) values (
      v_imp.org_id, v_property_id, v_tenant_id, 'pending_verification', 'pending',
      case when v_rent is null then null else round(v_rent, 2) end, v_row.vat_percent,
      case when v_deposit is null or v_deposit < 0 then null else round(v_deposit, 2) end,
      left('Staged from rental schedule "' || coalesce(v_imp.schedule_title, v_imp.file_name) || '" ('
        || to_char(v_imp.period_month, 'YYYY-MM') || '), row ' || v_row.source_row || ': ' || coalesce(v_row.raw_name, '')
        || '. Rent, VAT and deposit are as shown on that historical schedule and are unverified.', 2000),
      'rental_schedule_import', v_row.source_key, v_imp.id
    ) returning id into v_occ_id;
    v_first := true;
    foreach v_uid in array v_unit_ids loop
      insert into public.unit_occupancy_units (occupancy_id, unit_id, org_id, is_primary)
      values (v_occ_id, v_uid, v_imp.org_id, v_first);
      v_first := false;
    end loop;
    v_counts := jsonb_set(v_counts, '{occupancies_created}', to_jsonb((v_counts->>'occupancies_created')::int + 1));

    update public.rental_schedule_import_rows
      set outcome = 'created', property_id = v_property_id, unit_ids = v_unit_ids, created_unit_ids = v_created_units,
          tenant_id = v_tenant_id, tenant_created = v_tenant_created, occupancy_id = v_occ_id,
          outcome_note = 'Occupancy staged for verification'
      where id = v_row.id;
  end loop;

  update public.rental_schedule_imports
    set status = 'committed', committed_at = now(), committed_by = auth.uid(), commit_plan = p_plan,
        commit_result = v_counts || jsonb_build_object('created_property_ids', to_jsonb(v_created_properties))
    where id = p_import_id;

  return v_counts || jsonb_build_object('created_property_ids', to_jsonb(v_created_properties));
end;
$$;

create or replace function public.revert_rental_schedule_import(p_import_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_imp public.rental_schedule_imports%rowtype;
  v_occ record;
  v_unit uuid;
  v_tenant uuid;
  v_property uuid;
  v_result jsonb := jsonb_build_object('occupancies_removed', 0, 'occupancies_kept', 0, 'units_removed', 0,
    'units_kept', 0, 'tenants_removed', 0, 'tenants_kept', 0, 'properties_archived', 0, 'properties_kept', 0);
begin
  select * into v_imp from public.rental_schedule_imports where id = p_import_id for update;
  if v_imp.id is null then
    raise exception 'not_found: import not found' using errcode = 'P0002';
  end if;
  if not public.caller_can_import_portfolio(v_imp.org_id) then
    raise exception 'insufficient_permission: only a principal or an all-properties manager can revert an import'
      using errcode = '42501';
  end if;
  if v_imp.status <> 'committed' then
    raise exception 'import_not_committed: only a committed import can be reverted' using errcode = '22023';
  end if;

  -- Occupancies still awaiting verification are removed; anything confirmed since is kept.
  for v_occ in select id, status from public.unit_occupancies where import_id = p_import_id loop
    if v_occ.status = 'pending_verification' then
      delete from public.unit_occupancies where id = v_occ.id;
      v_result := jsonb_set(v_result, '{occupancies_removed}', to_jsonb((v_result->>'occupancies_removed')::int + 1));
    else
      v_result := jsonb_set(v_result, '{occupancies_kept}', to_jsonb((v_result->>'occupancies_kept')::int + 1));
    end if;
  end loop;

  -- Units the commit created, unless now used by an occupancy, a lease or anything else.
  for v_unit in select distinct unnest(created_unit_ids) from public.rental_schedule_import_rows where import_id = p_import_id loop
    if exists (select 1 from public.unit_occupancy_units where unit_id = v_unit)
       or exists (select 1 from public.leases where unit_id = v_unit) then
      v_result := jsonb_set(v_result, '{units_kept}', to_jsonb((v_result->>'units_kept')::int + 1));
      continue;
    end if;
    begin
      delete from public.units where id = v_unit;
      v_result := jsonb_set(v_result, '{units_removed}', to_jsonb((v_result->>'units_removed')::int + 1));
    exception when foreign_key_violation then
      v_result := jsonb_set(v_result, '{units_kept}', to_jsonb((v_result->>'units_kept')::int + 1));
    end;
  end loop;

  -- Tenants the commit created, unless now referenced elsewhere.
  for v_tenant in select distinct tenant_id from public.rental_schedule_import_rows
                  where import_id = p_import_id and tenant_created and tenant_id is not null loop
    if exists (select 1 from public.unit_occupancies where tenant_id = v_tenant)
       or exists (select 1 from public.lease_tenants where tenant_id = v_tenant) then
      v_result := jsonb_set(v_result, '{tenants_kept}', to_jsonb((v_result->>'tenants_kept')::int + 1));
      continue;
    end if;
    begin
      delete from public.tenants where id = v_tenant;
      v_result := jsonb_set(v_result, '{tenants_removed}', to_jsonb((v_result->>'tenants_removed')::int + 1));
    exception when foreign_key_violation then
      v_result := jsonb_set(v_result, '{tenants_kept}', to_jsonb((v_result->>'tenants_kept')::int + 1));
    end;
  end loop;

  -- Properties the commit created are archived (never hard-deleted: their audit history stays).
  for v_property in select jsonb_array_elements_text(coalesce(v_imp.commit_result->'created_property_ids', '[]'::jsonb))::uuid loop
    if exists (select 1 from public.units where property_id = v_property and status <> 'archived') then
      v_result := jsonb_set(v_result, '{properties_kept}', to_jsonb((v_result->>'properties_kept')::int + 1));
      continue;
    end if;
    update public.properties set status = 'archived' where id = v_property and status <> 'archived';
    v_result := jsonb_set(v_result, '{properties_archived}', to_jsonb((v_result->>'properties_archived')::int + 1));
  end loop;

  update public.rental_schedule_imports
    set status = 'reverted', reverted_at = now(), reverted_by = auth.uid(), revert_result = v_result
    where id = p_import_id;
  return v_result;
end;
$$;

revoke all on function public.stage_rental_schedule_import(uuid, text, text, text, text, date, text, jsonb, jsonb, jsonb) from public, anon;
revoke all on function public.commit_rental_schedule_import(uuid, jsonb) from public, anon;
revoke all on function public.revert_rental_schedule_import(uuid) from public, anon;
grant execute on function public.stage_rental_schedule_import(uuid, text, text, text, text, date, text, jsonb, jsonb, jsonb) to authenticated, service_role;
grant execute on function public.commit_rental_schedule_import(uuid, jsonb) to authenticated, service_role;
grant execute on function public.revert_rental_schedule_import(uuid) to authenticated, service_role;
