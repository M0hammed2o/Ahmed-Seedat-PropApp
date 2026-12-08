-- 227: TD-91 continued -- the cases whose product semantics are unambiguous.
--
--   announcements      : a notice FOR ONE PROPERTY is that property's data -- staff without access to
--                        the property no longer see or change it. Org-wide notices (property_id null)
--                        are unchanged: every staff member still sees them, and any agent can still
--                        post one (whether selected-property staff may post org-wide is a product
--                        decision, documented in docs/SECURITY_ACCESS_MODEL.md).
--   tenant_invitations : follow the tenant's own rule (tenants policies, has_tenant_property_access):
--                        a tenant with no lease yet is visible to all staff; otherwise only staff with
--                        access to the lease's property. Creating/updating needs the same
--                        property_manager level as editing the tenant.
--   available_staff_seats / available_owner_slots : no anonymous caller exists (the app calls them as
--                        a signed-in user; no database function depends on them) -- anon EXECUTE revoked.
--
-- Still org-level by decision pending (docs/SECURITY_ACCESS_MODEL.md): bank_transactions,
-- whatsapp_messages.

drop policy if exists announcements_select_org_or_tenant on public.announcements;
create policy announcements_select_org_or_tenant on public.announcements for select
  using (
    (public.has_org_role(org_id, 'viewer')
      and (property_id is null or property_id in (select public.caller_accessible_property_ids('read_only'))))
    or public.tenant_can_view_property_announcement(org_id, property_id)
  );
drop policy if exists announcements_write_agent_plus on public.announcements;
create policy announcements_write_agent_plus on public.announcements for all
  using (public.has_org_role(org_id, 'agent')
         and (property_id is null or public.has_property_operations_write(property_id)))
  with check (public.has_org_role(org_id, 'agent')
         and (property_id is null or public.has_property_operations_write(property_id)));

drop policy if exists tenant_invitations_select_staff on public.tenant_invitations;
create policy tenant_invitations_select_staff on public.tenant_invitations for select
  using (public.has_org_role(org_id, 'agent') and public.has_tenant_property_access(tenant_id, 'read_only'));
drop policy if exists tenant_invitations_insert_staff on public.tenant_invitations;
create policy tenant_invitations_insert_staff on public.tenant_invitations for insert
  with check (public.has_org_role(org_id, 'agent') and public.has_tenant_property_access(tenant_id, 'property_manager'));
drop policy if exists tenant_invitations_update_staff on public.tenant_invitations;
create policy tenant_invitations_update_staff on public.tenant_invitations for update
  using (public.has_org_role(org_id, 'agent') and public.has_tenant_property_access(tenant_id, 'property_manager'))
  with check (public.has_org_role(org_id, 'agent') and public.has_tenant_property_access(tenant_id, 'property_manager'));

revoke execute on function public.available_staff_seats(uuid) from anon, public;
revoke execute on function public.available_owner_slots(uuid) from anon, public;
grant execute on function public.available_staff_seats(uuid) to authenticated, service_role;
grant execute on function public.available_owner_slots(uuid) to authenticated, service_role;
