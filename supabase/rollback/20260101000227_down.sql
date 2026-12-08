-- Rollback for 20260101000227: restores the org-level announcement and tenant-invitation policies
-- and anon EXECUTE on the seat functions (WARNING: re-opens the cross-property reads 227 closed).

begin;

drop policy if exists announcements_select_org_or_tenant on public.announcements;
create policy announcements_select_org_or_tenant on public.announcements for select
  using (public.has_org_role(org_id, 'viewer') or public.tenant_can_view_property_announcement(org_id, property_id));
drop policy if exists announcements_write_agent_plus on public.announcements;
create policy announcements_write_agent_plus on public.announcements for all
  using (public.has_org_role(org_id, 'agent')) with check (public.has_org_role(org_id, 'agent'));

drop policy if exists tenant_invitations_select_staff on public.tenant_invitations;
create policy tenant_invitations_select_staff on public.tenant_invitations for select
  using (public.has_org_role(org_id, 'agent'));
drop policy if exists tenant_invitations_insert_staff on public.tenant_invitations;
create policy tenant_invitations_insert_staff on public.tenant_invitations for insert
  with check (public.has_org_role(org_id, 'agent'));
drop policy if exists tenant_invitations_update_staff on public.tenant_invitations;
create policy tenant_invitations_update_staff on public.tenant_invitations for update
  using (public.has_org_role(org_id, 'agent')) with check (public.has_org_role(org_id, 'agent'));

grant execute on function public.available_staff_seats(uuid) to anon;
grant execute on function public.available_owner_slots(uuid) to anon;

delete from supabase_migrations.schema_migrations where version = '20260101000227';

commit;
