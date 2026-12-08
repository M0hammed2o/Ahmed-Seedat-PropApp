-- 237: Follow-ups from the second independent review (of 236), 2026-12-06.
--
-- N1 (Medium) 236 let ANY occupancy link scope (and therefore grant) access to a tenant. An import
--            that name-matched an existing tenant leased at property X created an UNVERIFIED
--            occupancy at Y, after which staff of Y could read and edit that tenant. Now an
--            occupancy awaiting verification counts only for a tenant with no firm link (no lease
--            link and no verified occupancy) -- i.e. a tenant the import itself created. A pending
--            link never widens access to an existing tenant. Confirming an occupancy additionally
--            requires that the confirmer can already see the tenant, so a name match can only be
--            turned into access by someone who can see both sides.
-- N2 (Low)   236 compared schedule ids as text, so a non-canonical spelling of a live schedule id
--            (upper case, braces) was treated as deleted and the scope check failed open. Ids are
--            now compared as uuid: unknown valid ids are ignored, unparseable ones are out of scope
--            (fail closed). An out-of-scope action can still be REJECTED by a principal or an
--            all-properties manager, so nothing is stranded.
-- N3 (Low)   redacted audit rows now fill audit_events.property_id like log_audit_event_trigger.
-- N4 (Low)   revert keeps a unit or tenant still referenced by ANOTHER committed import's rows
--            (revert the newer import first to remove them).
-- N6 (Info)  occupancy audit rows no longer copy source_reference (it carries the sheet name).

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
  with firm as (
    select
      exists (select 1 from public.lease_tenants lt where lt.tenant_id = target_tenant_id) as has_lease,
      exists (select 1 from public.unit_occupancies o
              where o.tenant_id = target_tenant_id and o.status <> 'pending_verification') as has_verified,
      exists (select 1 from public.unit_occupancies o
              where o.tenant_id = target_tenant_id and o.status = 'pending_verification') as has_pending
  )
  select
    (not f.has_lease and not f.has_verified and not f.has_pending)
    or exists (
      select 1
      from public.lease_tenants lt
      join public.leases l on l.id = lt.lease_id
      join public.units u on u.id = l.unit_id
      where lt.tenant_id = target_tenant_id
        and public.has_property_access(u.property_id, min_role)
    )
    or exists (
      select 1 from public.unit_occupancies o
      where o.tenant_id = target_tenant_id and o.status <> 'pending_verification'
        and public.has_property_access(o.property_id, min_role)
    )
    or (
      not f.has_lease and not f.has_verified
      and exists (
        select 1 from public.unit_occupancies o
        where o.tenant_id = target_tenant_id and o.status = 'pending_verification'
          and public.has_property_access(o.property_id, min_role)
      )
    )
  from firm f;
$$;

comment on function public.has_tenant_property_access(uuid, public.property_role) is
  'True if the tenant has no lease or occupancy links (unassigned, org-wide by design), OR the caller
   holds has_property_access() at min_role on a property behind a lease link or a verified (not
   pending) occupancy, OR -- only for a tenant with no lease link and no verified occupancy -- behind
   an occupancy awaiting verification. A pending link never widens access to an existing tenant (237).';

-- N1: confirming requires that the confirmer can see the tenant.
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
  if not public.has_tenant_property_access(v_occ.tenant_id, 'read_only') then
    raise exception 'insufficient_permission: this tenant is recorded at another property; ask someone with access to both to confirm'
      using errcode = '42501';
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

-- N2: uuid parsing that never raises.
create or replace function public.try_uuid(p_value text)
returns uuid
language plpgsql
immutable
set search_path = public
as $$
begin
  return p_value::uuid;
exception when others then
  return null;
end;
$$;
revoke all on function public.try_uuid(text) from public, anon, authenticated;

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
      left join public.rent_schedules rs on rs.id = public.try_uuid(s.id)
      where public.try_uuid(s.id) is null
         or (rs.id is not null
             and (rs.org_id <> v_action.org_id
                  or not coalesce(public.has_property_operations_write(public.lease_property_id(rs.lease_id)), false)))
    );
  elsif v_action.kind = 'send_tenant_update' then
    v_in_scope := exists (
      select 1 from public.properties p
      where p.id = public.try_uuid(v_action.payload->>'propertyId')
        and p.org_id = v_action.org_id
        and public.has_property_operations_write(p.id)
    );
  end if;
  -- Out of scope: never approvable; rejectable only by someone with access to every property.
  if not v_in_scope and (p_approve or not public.caller_can_import_portfolio(v_action.org_id)) then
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

-- N3: property_id on redacted audit rows.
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
  insert into public.audit_events (org_id, actor_user_id, actor_type, action, entity_type, entity_id, before, after, property_id)
  values (
    (v_row->>'org_id')::uuid,
    auth.uid(),
    (case when auth.uid() is null then 'system' else 'user' end)::public.audit_actor_type,
    tg_table_name || '.' || lower(tg_op),
    tg_table_name,
    (v_row->>'id')::uuid,
    v_before,
    v_after,
    nullif(v_row->>'property_id', '')::uuid
  );
  return coalesce(new, old);
end;
$$;
revoke all on function public.log_redacted_audit_event() from public, anon, authenticated;

-- N6: no source_reference in occupancy audit rows.
drop trigger if exists unit_occupancies_audit_trigger on public.unit_occupancies;
create trigger unit_occupancies_audit_trigger
  after insert or update or delete on public.unit_occupancies
  for each row execute function public.log_redacted_audit_event(
    'id', 'org_id', 'property_id', 'tenant_id', 'status', 'lease_paperwork', 'source',
    'import_id', 'superseded_by_lease_id', 'verified_at', 'verified_by', 'ended_at');

-- N4: keep units/tenants that another import's staged rows still point at.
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

  for v_occ in select id, status from public.unit_occupancies where import_id = p_import_id for update loop
    if v_occ.status = 'pending_verification' then
      delete from public.unit_occupancies where id = v_occ.id;
      v_result := jsonb_set(v_result, '{occupancies_removed}', to_jsonb((v_result->>'occupancies_removed')::int + 1));
    else
      v_result := jsonb_set(v_result, '{occupancies_kept}', to_jsonb((v_result->>'occupancies_kept')::int + 1));
    end if;
  end loop;

  for v_unit in select distinct unnest(created_unit_ids) from public.rental_schedule_import_rows where import_id = p_import_id loop
    perform 1 from public.units where id = v_unit for update;
    if not found then
      continue;
    end if;
    if public.row_is_referenced('public.units'::regclass, v_unit)
       or exists (select 1 from public.rental_schedule_import_rows r
                  join public.rental_schedule_imports i on i.id = r.import_id and i.status = 'committed'
                  where r.import_id <> p_import_id and v_unit = any(r.unit_ids)) then
      v_result := jsonb_set(v_result, '{units_kept}', to_jsonb((v_result->>'units_kept')::int + 1));
    else
      delete from public.units where id = v_unit;
      v_result := jsonb_set(v_result, '{units_removed}', to_jsonb((v_result->>'units_removed')::int + 1));
    end if;
  end loop;

  for v_tenant in select distinct tenant_id from public.rental_schedule_import_rows
                  where import_id = p_import_id and tenant_created and tenant_id is not null loop
    perform 1 from public.tenants where id = v_tenant for update;
    if not found then
      continue;
    end if;
    if public.row_is_referenced('public.tenants'::regclass, v_tenant, array['public.rental_schedule_import_rows'::regclass])
       or exists (select 1 from public.rental_schedule_import_rows r
                  join public.rental_schedule_imports i on i.id = r.import_id and i.status = 'committed'
                  where r.import_id <> p_import_id and r.tenant_id = v_tenant) then
      v_result := jsonb_set(v_result, '{tenants_kept}', to_jsonb((v_result->>'tenants_kept')::int + 1));
    else
      delete from public.tenants where id = v_tenant;
      v_result := jsonb_set(v_result, '{tenants_removed}', to_jsonb((v_result->>'tenants_removed')::int + 1));
    end if;
  end loop;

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

revoke all on function public.confirm_unit_occupancy(uuid) from public, anon;
grant execute on function public.confirm_unit_occupancy(uuid) to authenticated, service_role;
revoke all on function public.assistant_action_decide(uuid, boolean) from public, anon;
grant execute on function public.assistant_action_decide(uuid, boolean) to authenticated, service_role;
revoke all on function public.revert_rental_schedule_import(uuid) from public, anon;
grant execute on function public.revert_rental_schedule_import(uuid) to authenticated, service_role;
