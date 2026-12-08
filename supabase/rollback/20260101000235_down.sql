-- Rollback for 20260101000235_assistant_action_property_scope.sql: restores the 219 body (org
-- manager role + tenant property check only). Reintroduces the cross-property approval gap.
begin;
create or replace function public.assistant_action_decide(p_action_id uuid, p_approve boolean)
returns public.assistant_actions
language plpgsql
security definer
set search_path = public
as $$
declare
  v_action public.assistant_actions%rowtype;
begin
  select * into v_action from public.assistant_actions where id = p_action_id for update;
  if not found
     or not public.has_org_role(v_action.org_id, 'manager')
     or (v_action.tenant_id is not null and not public.has_tenant_property_access(v_action.tenant_id, 'property_manager')) then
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
delete from supabase_migrations.schema_migrations where version = '20260101000235';
commit;
