-- 236: Hardening of 233-235 after an independent adversarial review (2026-12-06).
--
-- F1 (High)  revert_rental_schedule_import deleted imported units/tenants guarded only by occupancy,
--            lease and lease_tenants checks, so ON DELETE CASCADE removed records created since the
--            import (inspections, consent events, tenant invitations, applications, meters...).
--            Now a unit or tenant is deleted only when NO other row references it, checked against
--            every foreign key in the catalogue (so tables added later are covered too); otherwise
--            it is kept. The unit row is locked first so a concurrent lease cannot slip in.
-- F2 (Medium) audit_events is readable by any org viewer and the generic trigger copied whole rows,
--            exposing occupancy rents/balances and import totals that the tables' own RLS restricts.
--            These two tables now write redacted audit rows (identifying/status columns plus the
--            NAMES of changed fields, never amounts, summaries or file names), and a restrictive
--            policy limits who may read them to the same people who may read the tables.
-- F3 (Medium) has_tenant_property_access treated a tenant without lease links as org-wide, so a
--            tenant recorded only by occupancy was visible and editable from any property. Occupancy
--            links (any status) now scope the tenant exactly like lease links.
-- F4 (Low)   record_unit_occupancy accepted any same-org tenant id; the caller must now be able to
--            see the tenant.
-- F7 (Low)   race between record_unit_occupancy and a lease activation on the same unit: both the
--            occupancy guard and the lease trigger now lock the unit row before checking.
-- 235 follow-up: an approval request whose rent schedules were since deleted could no longer be
--            decided by anyone, and a malformed scheduleIds raised 22023. Deleted schedules are now
--            ignored (nothing to reach) and a malformed payload is treated as empty.

-- ---------------------------------------------------------------------------------------------
-- F3: tenant scoping counts occupancies as well as leases.
create or replace function public.has_tenant_property_access(
  target_tenant_id uuid,
  min_role public.property_role default 'read_only'
)
returns boolean
language sql
security definer
set search_path = public
stable
as $$
  select
    (
      not exists (select 1 from public.lease_tenants lt where lt.tenant_id = target_tenant_id)
      and not exists (select 1 from public.unit_occupancies o where o.tenant_id = target_tenant_id)
    )
    or exists (
      select 1
      from public.lease_tenants lt
      join public.leases l on l.id = lt.lease_id
      join public.units u on u.id = l.unit_id
      where lt.tenant_id = target_tenant_id
        and public.has_property_access(u.property_id, min_role)
    )
    or exists (
      select 1
      from public.unit_occupancies o
      where o.tenant_id = target_tenant_id
        and public.has_property_access(o.property_id, min_role)
    );
$$;

comment on function public.has_tenant_property_access(uuid, public.property_role) is
  'True if the tenant has no lease_tenants AND no unit_occupancies links yet (unassigned, org-wide by
   design) OR the caller holds has_property_access() at min_role on a property behind one of those
   links (current or historical). 236 added occupancy links (occupancy without a lease, 233).';

-- ---------------------------------------------------------------------------------------------
-- F7: lock the unit row before the active-lease check (occupancy side) ...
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
  select * into v_unit from public.units where id = new.unit_id for update;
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

-- ... and before releasing occupancies (lease side), so whichever commits second sees the other.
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
    perform 1 from public.units where id = new.unit_id for update;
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

-- F5 (Low, wording): an occupancy, like a lease, makes a maintenance unit occupied.
comment on function public.refresh_unit_occupancy_status(uuid) is
  'Derives units.status occupied/vacant from active leases AND confirmed occupancies (233). An
   occupancy, like an active lease (079), makes a vacant or maintenance unit occupied; ending it
   returns the unit to vacant. Never touches archived units. Internal: called by triggers only.';

-- ---------------------------------------------------------------------------------------------
-- F4: the tenant must be visible to the caller.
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

-- ---------------------------------------------------------------------------------------------
-- F1: is a row referenced by anything else? Checks every single-column foreign key pointing at the
-- table (ignoring the listed referencing tables), so a table added later is covered automatically.
create or replace function public.row_is_referenced(p_table regclass, p_id uuid, p_ignore regclass[] default '{}')
returns boolean
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  r record;
  v_found boolean;
begin
  for r in
    select c.conrelid::regclass as tbl, a.attname as col
    from pg_constraint c
    join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1]
    where c.contype = 'f' and c.confrelid = p_table and cardinality(c.conkey) = 1
      and not (c.conrelid = any(p_ignore))
  loop
    execute format('select exists (select 1 from %s where %I = $1)', r.tbl, r.col) into v_found using p_id;
    if v_found then
      return true;
    end if;
  end loop;
  return false;
end;
$$;
revoke all on function public.row_is_referenced(regclass, uuid, regclass[]) from public, anon, authenticated;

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
  for v_occ in select id, status from public.unit_occupancies where import_id = p_import_id for update loop
    if v_occ.status = 'pending_verification' then
      delete from public.unit_occupancies where id = v_occ.id;
      v_result := jsonb_set(v_result, '{occupancies_removed}', to_jsonb((v_result->>'occupancies_removed')::int + 1));
    else
      v_result := jsonb_set(v_result, '{occupancies_kept}', to_jsonb((v_result->>'occupancies_kept')::int + 1));
    end if;
  end loop;

  -- Units the commit created: deleted only when nothing else refers to them (locked first).
  for v_unit in select distinct unnest(created_unit_ids) from public.rental_schedule_import_rows where import_id = p_import_id loop
    perform 1 from public.units where id = v_unit for update;
    if not found then
      continue;
    end if;
    if public.row_is_referenced('public.units'::regclass, v_unit) then
      v_result := jsonb_set(v_result, '{units_kept}', to_jsonb((v_result->>'units_kept')::int + 1));
    else
      delete from public.units where id = v_unit;
      v_result := jsonb_set(v_result, '{units_removed}', to_jsonb((v_result->>'units_removed')::int + 1));
    end if;
  end loop;

  -- Tenants the commit created: deleted only when nothing but the import's own rows refers to them.
  for v_tenant in select distinct tenant_id from public.rental_schedule_import_rows
                  where import_id = p_import_id and tenant_created and tenant_id is not null loop
    perform 1 from public.tenants where id = v_tenant for update;
    if not found then
      continue;
    end if;
    if public.row_is_referenced('public.tenants'::regclass, v_tenant, array['public.rental_schedule_import_rows'::regclass]) then
      v_result := jsonb_set(v_result, '{tenants_kept}', to_jsonb((v_result->>'tenants_kept')::int + 1));
    else
      delete from public.tenants where id = v_tenant;
      v_result := jsonb_set(v_result, '{tenants_removed}', to_jsonb((v_result->>'tenants_removed')::int + 1));
    end if;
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

-- ---------------------------------------------------------------------------------------------
-- F2: redacted audit rows for the two new tables. TG_ARGV lists the columns that may be copied;
-- every other changed column is recorded by NAME only.
create or replace function public.log_redacted_audit_event()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_old jsonb := case when tg_op = 'INSERT' then null else to_jsonb(old) end;
  v_new jsonb := case when tg_op = 'DELETE' then null else to_jsonb(new) end;
  v_row jsonb := coalesce(v_new, v_old);
  v_allowed text[] := tg_argv;
  v_changed text[];
  v_before jsonb;
  v_after jsonb;
begin
  select array_agg(k order by k) into v_changed
  from (select jsonb_object_keys(v_row) as k) keys
  where v_old is null or v_new is null or (v_old -> keys.k) is distinct from (v_new -> keys.k);
  if v_old is not null then
    select jsonb_object_agg(k, v_old -> k) into v_before from unnest(v_allowed) as k where v_old ? k;
  end if;
  if v_new is not null then
    select jsonb_object_agg(k, v_new -> k) into v_after from unnest(v_allowed) as k where v_new ? k;
    v_after := coalesce(v_after, '{}'::jsonb) || jsonb_build_object('changed_fields', to_jsonb(coalesce(v_changed, '{}')));
  end if;
  insert into public.audit_events (org_id, actor_user_id, actor_type, action, entity_type, entity_id, before, after)
  values (
    (v_row->>'org_id')::uuid,
    auth.uid(),
    (case when auth.uid() is null then 'system' else 'user' end)::public.audit_actor_type,
    tg_table_name || '.' || lower(tg_op),
    tg_table_name,
    (v_row->>'id')::uuid,
    v_before,
    v_after
  );
  return coalesce(new, old);
end;
$$;
revoke all on function public.log_redacted_audit_event() from public, anon, authenticated;

drop trigger if exists unit_occupancies_audit_trigger on public.unit_occupancies;
create trigger unit_occupancies_audit_trigger
  after insert or update or delete on public.unit_occupancies
  for each row execute function public.log_redacted_audit_event(
    'id', 'org_id', 'property_id', 'tenant_id', 'status', 'lease_paperwork', 'source',
    'source_reference', 'import_id', 'superseded_by_lease_id', 'verified_at', 'verified_by', 'ended_at');

drop trigger if exists rental_schedule_imports_audit_trigger on public.rental_schedule_imports;
create trigger rental_schedule_imports_audit_trigger
  after insert or update or delete on public.rental_schedule_imports
  for each row execute function public.log_redacted_audit_event(
    'id', 'org_id', 'period_month', 'parser_version', 'status',
    'committed_at', 'committed_by', 'reverted_at', 'reverted_by');

-- Visibility of those audit rows follows the tables' own rules: import rows only for callers who may
-- import; occupancy rows only for callers with access to the occupancy's property. A RESTRICTIVE
-- policy, so it narrows the existing org-member policy for these two entity types and nothing else.
drop policy if exists audit_events_scope_occupancy_import on public.audit_events;
create policy audit_events_scope_occupancy_import on public.audit_events
  as restrictive for select to authenticated
  using (
    case entity_type
      when 'rental_schedule_imports' then public.caller_can_import_portfolio(org_id)
      when 'unit_occupancies' then
        nullif(coalesce(after, before)->>'property_id', '')::uuid in (select public.caller_accessible_property_ids('read_only'))
      else true
    end
  );

-- ---------------------------------------------------------------------------------------------
-- 235 follow-up: deleted schedules are ignored; a malformed scheduleIds is treated as empty.
create or replace function public.assistant_action_decide(p_action_id uuid, p_approve boolean)
returns public.assistant_actions
language plpgsql
security definer
set search_path = public
as $$
declare
  v_action public.assistant_actions%rowtype;
  v_in_scope boolean := true;
  v_ids jsonb;
begin
  select * into v_action from public.assistant_actions where id = p_action_id for update;
  if not found
     or not public.has_org_role(v_action.org_id, 'manager')
     or (v_action.tenant_id is not null and not public.has_tenant_property_access(v_action.tenant_id, 'property_manager')) then
    raise exception 'action_not_found' using errcode = 'P0002';
  end if;

  if v_action.kind = 'send_overdue_reminders' then
    v_ids := case when jsonb_typeof(v_action.payload->'scheduleIds') = 'array' then v_action.payload->'scheduleIds' else '[]'::jsonb end;
    v_in_scope := not exists (
      select 1
      from jsonb_array_elements_text(v_ids) as s(id)
      join public.rent_schedules rs on rs.id::text = s.id
      where rs.org_id <> v_action.org_id
         or not coalesce(public.has_property_operations_write(public.lease_property_id(rs.lease_id)), false)
    );
  elsif v_action.kind = 'send_tenant_update' then
    v_in_scope := exists (
      select 1 from public.properties p
      where p.id::text = v_action.payload->>'propertyId'
        and p.org_id = v_action.org_id
        and public.has_property_operations_write(p.id)
    );
  end if;
  if not v_in_scope then
    raise exception 'action_not_found' using errcode = 'P0002';
  end if;

  if v_action.status <> 'proposed' then
    raise exception 'action_already_decided' using errcode = 'P0001';
  end if;
  update public.assistant_actions
     set status = case when p_approve then 'approved' else 'rejected' end,
         decided_by = auth.uid(), decided_at = now()
   where id = p_action_id
   returning * into v_action;
  insert into public.audit_events (org_id, actor_type, actor_user_id, action, entity_type, entity_id, after)
  values (v_action.org_id, 'user', auth.uid(),
          case when p_approve then 'assistant_action.approved' else 'assistant_action.rejected' end,
          'assistant_actions', v_action.id, jsonb_build_object('kind', v_action.kind));
  return v_action;
end;
$$;

revoke all on function public.assistant_action_decide(uuid, boolean) from public, anon;
grant execute on function public.assistant_action_decide(uuid, boolean) to authenticated, service_role;
revoke all on function public.record_unit_occupancy(uuid[], uuid, numeric, numeric, date, public.occupancy_paperwork_status, numeric, numeric, date, text) from public, anon;
grant execute on function public.record_unit_occupancy(uuid[], uuid, numeric, numeric, date, public.occupancy_paperwork_status, numeric, numeric, date, text) to authenticated, service_role;
revoke all on function public.revert_rental_schedule_import(uuid) from public, anon;
grant execute on function public.revert_rental_schedule_import(uuid) to authenticated, service_role;
