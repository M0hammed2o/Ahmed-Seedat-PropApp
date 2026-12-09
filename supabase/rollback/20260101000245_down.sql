-- Rollback for 20260101000245: restores migration 125's provision_staff_member (password-only established check).
begin;
create or replace function public.provision_staff_member(
  p_org_id uuid,
  p_email citext,
  p_full_name text,
  p_role public.organization_member_role,
  p_property_access_mode public.property_access_mode,
  p_selected_properties jsonb default '[]'::jsonb
)
returns table (
  is_existing_active_user boolean,
  auth_user_id uuid,
  provision_id uuid,
  membership_activated boolean
)
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_caller_role public.organization_member_role;
  v_target_auth_id uuid;
  v_target_has_password boolean;
  v_seat_limit integer;
  v_current_count integer;
  v_provision_id uuid;
begin
  if auth.uid() is null then
    raise exception 'provision_staff_member requires an authenticated user';
  end if;
  if p_role = 'principal' then
    raise exception 'Principal cannot be assigned through staff provisioning';
  end if;
  if p_property_access_mode = 'selected' and jsonb_array_length(p_selected_properties) = 0 then
    raise exception 'Select at least one property, or choose All properties.';
  end if;

  select role into v_caller_role from public.organization_members
    where org_id = p_org_id and user_id = auth.uid() and status = 'active';
  -- Staff security hardening (this date): the manager+ ceiling logic this used to have (a manager
  -- could provision agent/accountant/viewer but not manager/principal) is now moot -- staff
  -- administration is principal-only, full stop, not a ranked ceiling. A Manager's own operational
  -- abilities elsewhere (properties/tenants/leases, via property_access) are entirely unaffected.
  if v_caller_role is null or v_caller_role <> 'principal' then
    raise exception 'Only the organization principal may provision staff';
  end if;

  if not public.org_commercially_active(p_org_id) then
    raise exception 'org_not_commercially_active: this organization has not completed billing setup yet';
  end if;

  perform 1 from public.organizations where id = p_org_id for update;

  select id, (encrypted_password is not null and encrypted_password <> '')
    into v_target_auth_id, v_target_has_password
    from auth.users where email = p_email;

  v_seat_limit := public.org_staff_seat_limit(p_org_id);
  v_current_count := public.org_active_billable_staff_count(p_org_id);

  if v_target_auth_id is not null and v_target_has_password then
    if v_seat_limit is not null and v_current_count >= v_seat_limit then
      raise exception 'staff_seat_limit_reached: this organization has no remaining staff seats available.';
    end if;

    insert into public.organization_members (
      org_id, user_id, role, status, joined_at, invited_by, property_access_mode
    )
    values (p_org_id, v_target_auth_id, p_role, 'active', now(), auth.uid(), p_property_access_mode)
    on conflict (org_id, user_id) do update
      set role = excluded.role, status = 'active', joined_at = now(),
          property_access_mode = excluded.property_access_mode;

    if p_property_access_mode = 'selected' then
      insert into public.property_access (property_id, user_id, property_role, granted_by)
      select (elem->>'propertyId')::uuid, v_target_auth_id, (elem->>'propertyRole')::public.property_role, auth.uid()
      from jsonb_array_elements(p_selected_properties) as elem
      on conflict (property_id, user_id) do update
        set property_role = excluded.property_role, updated_at = now();
    end if;

    insert into public.organization_staff_provisions (
      org_id, email, full_name, role, property_access_mode, invited_by, auth_user_id, status, activated_at
    )
    values (p_org_id, p_email, p_full_name, p_role, p_property_access_mode, auth.uid(), v_target_auth_id, 'activated', now())
    returning id into v_provision_id;

    insert into public.audit_events (org_id, actor_user_id, actor_type, action, entity_type, entity_id, after, actor_role)
    values (p_org_id, auth.uid(), 'user', 'staff.provisioned_existing_user', 'organization_members', v_target_auth_id,
      jsonb_build_object('role', p_role, 'propertyAccessMode', p_property_access_mode), v_caller_role);

    return query select true, v_target_auth_id, v_provision_id, true;
  else
    if v_seat_limit is not null and v_current_count >= v_seat_limit then
      raise exception 'staff_seat_limit_reached: this organization has no remaining staff seats available.';
    end if;

    insert into public.organization_staff_provisions (
      org_id, email, full_name, role, property_access_mode, invited_by, auth_user_id, status
    )
    values (p_org_id, p_email, p_full_name, p_role, p_property_access_mode, auth.uid(), v_target_auth_id, 'pending')
    returning id into v_provision_id;

    if p_property_access_mode = 'selected' then
      insert into public.organization_staff_provision_properties (provision_id, property_id, property_role)
      select v_provision_id, (elem->>'propertyId')::uuid, (elem->>'propertyRole')::public.property_role
      from jsonb_array_elements(p_selected_properties) as elem;
    end if;

    insert into public.audit_events (org_id, actor_user_id, actor_type, action, entity_type, entity_id, after, actor_role)
    values (p_org_id, auth.uid(), 'user', 'staff.provision_created', 'organization_staff_provisions', v_provision_id,
      jsonb_build_object('email', p_email, 'role', p_role, 'propertyAccessMode', p_property_access_mode), v_caller_role);

    return query select false, v_target_auth_id, v_provision_id, false;
  end if;
end;
$function$;

create or replace function public.revoke_organization_invite(p_invite_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_org_id uuid;
begin
  if auth.uid() is null then
    raise exception 'revoke_organization_invite requires an authenticated user';
  end if;
  select org_id into v_org_id from public.organization_invites where id = p_invite_id;
  if v_org_id is null then
    raise exception 'Invite not found';
  end if;
  if not public.has_org_role(v_org_id, 'principal') then
    raise exception 'Only the organization principal may revoke an organization invite';
  end if;
  update public.organization_invites
  set revoked_at = now()
  where id = p_invite_id and accepted_at is null and revoked_at is null;

  if found then
    insert into public.audit_events (org_id, actor_user_id, actor_type, action, entity_type, entity_id, after, actor_role)
    values (v_org_id, auth.uid(), 'user', 'organization_invite.revoked', 'organization_invites', p_invite_id, null, 'principal');
  end if;
end;
$$;


delete from supabase_migrations.schema_migrations where version = '20260101000245';
commit;
