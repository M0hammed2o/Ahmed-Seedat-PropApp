-- 235: Property scope on assistant-action approval.
--
-- assistant_action_decide (219) let any org manager approve a proposed action, checking property
-- access only when the action names a tenant. Two copilot actions name no tenant:
--   * send_overdue_reminders  -- payload.scheduleIds (rent schedules across properties)
--   * send_tenant_update      -- payload.propertyId
-- Both execute with the service role after approval, so a manager limited to SELECTED properties
-- could approve reminders or a broadcast for tenants of properties they cannot see. Found while
-- reviewing assistant access for property groups (family members with property-level access).
--
-- The approver must now hold operations access (property manager, owner or all-properties
-- administrator) to EVERY property the action touches. Hidden or unknown targets fail closed with
-- the same 'action_not_found' as before, so the existence of other properties is not revealed.

create or replace function public.assistant_action_decide(p_action_id uuid, p_approve boolean)
returns public.assistant_actions
language plpgsql
security definer
set search_path = public
as $$
declare
  v_action public.assistant_actions%rowtype;
  v_in_scope boolean := true;
begin
  select * into v_action from public.assistant_actions where id = p_action_id for update;
  if not found
     or not public.has_org_role(v_action.org_id, 'manager')
     or (v_action.tenant_id is not null and not public.has_tenant_property_access(v_action.tenant_id, 'property_manager')) then
    raise exception 'action_not_found' using errcode = 'P0002';
  end if;

  if v_action.kind = 'send_overdue_reminders' then
    v_in_scope := not exists (
      select 1
      from jsonb_array_elements_text(coalesce(v_action.payload->'scheduleIds', '[]'::jsonb)) as s(id)
      left join public.rent_schedules rs on rs.id = s.id::uuid and rs.org_id = v_action.org_id
      where rs.id is null
         or not coalesce(public.has_property_operations_write(public.lease_property_id(rs.lease_id)), false)
    );
  elsif v_action.kind = 'send_tenant_update' then
    v_in_scope := exists (
      select 1 from public.properties p
      where p.id = nullif(v_action.payload->>'propertyId', '')::uuid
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
