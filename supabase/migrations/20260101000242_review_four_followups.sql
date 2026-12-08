-- Migration 242: follow-ups from the fourth independent review (2026-12-06).
--   F3 residual (Medium): an import could still link a same-name tenant whose only link elsewhere was an
--     ENDED (or superseded) occupancy, exposing that tenant to the other property once confirmed. Any
--     occupancy at another property, whatever its status, now disqualifies the match (as any lease does).
--   Month-end drift (Low): an unsigned agreement's schedules now fall on anchor + n months (31 Jan ->
--     28 Feb -> 31 Mar), like ordinary leases, instead of adding a month to the previous due date.
--   Oracle (Low): caller_sees_every_tenant_link is used only inside a definer function; clients can no
--     longer execute it (it distinguished linked tenants of other organisations from random ids).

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
  v_dup boolean;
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

    -- Tenant: reuse an existing tenant of the same name ONLY if every link it has is at this same
    -- property (241, F3); a same-name tenant elsewhere is never linked automatically -- a new tenant is
    -- created and flagged as a possible duplicate for someone who can see both to merge.
    v_tenant_created := false;
    v_dup := false;
    select t.id into v_tenant_id from public.tenants t
    where t.org_id = v_imp.org_id
      and lower(regexp_replace(trim(t.full_name), '\s+', ' ', 'g')) = lower(regexp_replace(trim(coalesce(v_row.tenant_name, v_row.raw_name)), '\s+', ' ', 'g'))
      and not exists (select 1 from public.lease_tenants lt join public.leases l on l.id = lt.lease_id
                      join public.units u on u.id = l.unit_id
                      where lt.tenant_id = t.id and u.property_id <> v_property_id)
      -- 242: ANY occupancy at another property (ended and superseded included) disqualifies.
      and not exists (select 1 from public.unit_occupancies o
                      where o.tenant_id = t.id and o.property_id <> v_property_id)
    order by t.created_at limit 1;
    if v_tenant_id is null then
      v_dup := exists (select 1 from public.tenants t where t.org_id = v_imp.org_id
        and lower(regexp_replace(trim(t.full_name), '\s+', ' ', 'g')) = lower(regexp_replace(trim(coalesce(v_row.tenant_name, v_row.raw_name)), '\s+', ' ', 'g')));
      insert into public.tenants (org_id, full_name, status)
      values (v_imp.org_id, left(coalesce(v_row.tenant_name, v_row.raw_name), 200), 'pending')
      returning id into v_tenant_id;
      v_tenant_created := true;
      v_counts := jsonb_set(v_counts, '{tenants_created}', to_jsonb((v_counts->>'tenants_created')::int + 1));
      if v_dup then
        v_counts := jsonb_set(v_counts, '{possible_duplicates}', to_jsonb(coalesce((v_counts->>'possible_duplicates')::int, 0) + 1));
      end if;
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
          outcome_note = case when v_dup
            then 'Occupancy staged for verification. Possible duplicate: a tenant with the same name is recorded at another property; merge them only if it is the same person.'
            else 'Occupancy staged for verification' end
      where id = v_row.id;
  end loop;

  update public.rental_schedule_imports
    set status = 'committed', committed_at = now(), committed_by = auth.uid(), commit_plan = p_plan,
        commit_result = v_counts || jsonb_build_object('created_property_ids', to_jsonb(v_created_properties))
    where id = p_import_id;

  return v_counts || jsonb_build_object('created_property_ids', to_jsonb(v_created_properties));
end;
$$;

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

  if v_lease.status <> 'active' then
    return 0;
  end if;
  -- 238: an agreement with recurring rent invoicing off gets no schedules, and an unsigned agreement's
  -- secondary unit rows (rent 0) never do.
  if not v_lease.recurring_rent_invoicing
     or (v_lease.agreement_basis = 'unsigned_agreement' and v_lease.rent_amount <= 0) then
    return 0;
  end if;

  v_anchor_date := coalesce(v_lease.rent_tracking_start_date, v_lease.start_date);

  -- 241 (F4): an unsigned agreement continues from the month after its last schedule, or from its
  -- (resume) anchor if that is later -- a paused period is never back-filled.
  if v_lease.agreement_basis = 'unsigned_agreement' then
    -- 242: due dates are anchor + n months (month-end anchors stay at month end); n starts after the last
    -- existing schedule, or at 0 when the anchor (a resume date) is later than every schedule.
    select max(due_date) into v_due_date from public.rent_schedules where lease_id = p_lease_id;
    if v_due_date is null or v_due_date < v_anchor_date then
      v_period_count := 0;
    else
      v_period_count := (extract(year from age(date_trunc('month', v_due_date), date_trunc('month', v_anchor_date))) * 12
                        + extract(month from age(date_trunc('month', v_due_date), date_trunc('month', v_anchor_date))))::int + 1;
    end if;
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
  end if;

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

revoke execute on function public.caller_sees_every_tenant_link(uuid) from authenticated, anon, public;
