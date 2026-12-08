-- Rollback for 20260101000237_occupancy_scope_followups.sql: restores the 236 bodies of
-- has_tenant_property_access, assistant_action_decide, log_redacted_audit_event and
-- revert_rental_schedule_import, the 233 confirm_unit_occupancy, and the 236 occupancy audit trigger.
-- Reintroduces findings N1-N4 and N6.
begin;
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
drop trigger if exists unit_occupancies_audit_trigger on public.unit_occupancies;
create trigger unit_occupancies_audit_trigger
  after insert or update or delete on public.unit_occupancies
  for each row execute function public.log_redacted_audit_event(
    'id', 'org_id', 'property_id', 'tenant_id', 'status', 'lease_paperwork', 'source',
    'source_reference', 'import_id', 'superseded_by_lease_id', 'verified_at', 'verified_by', 'ended_at');
drop function if exists public.try_uuid(text);
delete from supabase_migrations.schema_migrations where version = '20260101000237';
commit;
