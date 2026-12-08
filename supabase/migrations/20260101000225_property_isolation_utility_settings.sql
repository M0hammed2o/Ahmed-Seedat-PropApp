-- 225: property-level isolation for two TD-91 tables whose property_id is NOT NULL (no product
-- decision needed). Same pattern as 220 (SEC-02, property_budgets): a selected-property member only
-- sees and changes rows for properties they have access to. Before this, any org viewer could read
-- (and any org accountant/agent could change) these rows for EVERY property in the organisation.
--
--   utility_responsibility_settings (163): who pays each utility per property/unit -- drives Smart
--     Utilities recoveries and the municipal tenant-impact suggestions (223).
--   property_expected_categories (007/032): which document categories a property expects.
--
-- Still org-level (TD-91 remains open for these; each needs a product decision): announcements
-- (property_id nullable = org-wide notices), bank_transactions (scoped by bank account, not
-- property), tenant_invitations, whatsapp_messages (manager-wide), available_staff_seats /
-- available_owner_slots (anon-executable seat counts).

drop policy if exists "utility_responsibility_settings_select_org_member" on public.utility_responsibility_settings;
create policy "utility_responsibility_settings_select_org_member" on public.utility_responsibility_settings for select
  using (public.has_org_role(org_id, 'viewer') and property_id in (select public.caller_accessible_property_ids('read_only')));
drop policy if exists "utility_responsibility_settings_write_accountant_plus" on public.utility_responsibility_settings;
create policy "utility_responsibility_settings_write_accountant_plus" on public.utility_responsibility_settings for all
  using (public.has_org_role(org_id, 'accountant') and public.has_property_finance_write(property_id))
  with check (public.has_org_role(org_id, 'accountant') and public.has_property_finance_write(property_id));

drop policy if exists "property_expected_categories_select_org_member" on public.property_expected_categories;
create policy "property_expected_categories_select_org_member" on public.property_expected_categories for select
  using (exists (
    select 1 from public.properties p
     where p.id = property_expected_categories.property_id
       and public.has_org_role(p.org_id, 'viewer')
       and p.id in (select public.caller_accessible_property_ids('read_only'))));
drop policy if exists "property_expected_categories_write_agent_plus" on public.property_expected_categories;
create policy "property_expected_categories_write_agent_plus" on public.property_expected_categories for all
  using (exists (
    select 1 from public.properties p
     where p.id = property_expected_categories.property_id
       and public.has_org_role(p.org_id, 'agent')
       and public.has_property_operations_write(p.id)))
  with check (exists (
    select 1 from public.properties p
     where p.id = property_expected_categories.property_id
       and public.has_org_role(p.org_id, 'agent')
       and public.has_property_operations_write(p.id)));
