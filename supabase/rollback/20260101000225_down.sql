-- Rollback for 20260101000225_property_isolation_utility_settings.sql: restores the org-level
-- policies from 163 and 032 (WARNING: re-opens cross-property reads/writes for selected-property
-- members). No data changes.

begin;

drop policy if exists "utility_responsibility_settings_select_org_member" on public.utility_responsibility_settings;
create policy "utility_responsibility_settings_select_org_member"
  on public.utility_responsibility_settings for select
  using (public.has_org_role(org_id, 'viewer'));
drop policy if exists "utility_responsibility_settings_write_accountant_plus" on public.utility_responsibility_settings;
create policy "utility_responsibility_settings_write_accountant_plus"
  on public.utility_responsibility_settings for all
  using (public.has_org_role(org_id, 'accountant'))
  with check (public.has_org_role(org_id, 'accountant'));

drop policy if exists "property_expected_categories_select_org_member" on public.property_expected_categories;
create policy "property_expected_categories_select_org_member"
  on public.property_expected_categories for select
  using (exists (
    select 1 from public.properties p
    where p.id = property_expected_categories.property_id and public.has_org_role(p.org_id, 'viewer')));
drop policy if exists "property_expected_categories_write_agent_plus" on public.property_expected_categories;
create policy "property_expected_categories_write_agent_plus"
  on public.property_expected_categories for all
  using (exists (
    select 1 from public.properties p
    where p.id = property_expected_categories.property_id and public.has_org_role(p.org_id, 'agent')))
  with check (exists (
    select 1 from public.properties p
    where p.id = property_expected_categories.property_id and public.has_org_role(p.org_id, 'agent')));

delete from supabase_migrations.schema_migrations where version = '20260101000225';

commit;
