-- Migration 240: audit history follows property access (TD-104); indexes for reference checks (TD-105).
--
-- TD-104. audit_events is readable by every organisation member, and the generic audit trigger
-- copies whole rows, so a member limited to selected properties could read the history (including
-- amounts and personal details) of leases, tenants, units, invoices and other records of properties
-- they cannot open. 236 closed this for occupancies and imports only. Every audit row already
-- carries the record as JSON, so visibility is now decided per row from that record:
--   * imports: principal or all-properties manager (caller_can_import_portfolio), as before;
--   * accounting cutovers: caller_can_manage_accounting_cutover;
--   * members with access to every property (principal, or property_access_mode 'all') see every
--     other row (set-based check, evaluated once per statement);
--   * otherwise a row is visible only if the property it belongs to is one the caller can read:
--     resolved from audit_events.property_id, the record's property_id, its unit, its lease, its
--     invoice, or the entity itself (properties/units/leases/invoices); tenant rows follow
--     has_tenant_property_access; a row whose record names a tenant and nothing narrower follows
--     that tenant;
--   * rows that belong to no property (organisation settings, members, billing) stay visible to
--     every member, as before.
-- audit_events stays immutable; nothing is rewritten.
--
-- TD-105. Reverting an import checks every foreign key that points at the imported units and
-- tenants (row_is_referenced); 23 of those referencing columns had no index, so each check was a
-- sequential scan while holding row locks. Indexed here (plus the lease references used by the
-- same checks and by occupancy/agreement lookups).

create or replace function public.caller_all_access_org_ids()
returns setof uuid
language sql
stable
security definer
set search_path = public
as $$
  select m.org_id
  from public.organization_members m
  join public.organizations o on o.id = m.org_id
  where m.user_id = auth.uid() and m.status = 'active' and o.status <> 'archived'
    and (m.role = 'principal' or m.property_access_mode = 'all');
$$;

comment on function public.caller_all_access_org_ids() is
  'Organisations in which the caller is an active principal or a member with access to every property
   (migration 240). Set-returning so policies evaluate it once per statement.';

create or replace function public.audit_event_property_visible(
  p_entity_type text,
  p_entity_id uuid,
  p_property_id uuid,
  p_before jsonb,
  p_after jsonb
)
returns boolean
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_rec jsonb := coalesce(p_after, p_before, '{}'::jsonb);
  v_property uuid := p_property_id;
  v_unit uuid;
  v_lease uuid;
  v_invoice uuid;
  v_tenant uuid;
begin
  if p_entity_type = 'tenants' then
    if p_entity_id is null or not exists (select 1 from public.tenants where id = p_entity_id) then
      return false; -- a removed tenant's history: members with access to every property only
    end if;
    return public.has_tenant_property_access(p_entity_id, 'read_only');
  end if;

  if v_property is null then
    v_property := public.try_uuid(v_rec->>'property_id');
  end if;
  if v_property is null and p_entity_type = 'properties' then
    v_property := p_entity_id;
  end if;
  if v_property is null then
    v_unit := coalesce(public.try_uuid(v_rec->>'unit_id'), case when p_entity_type = 'units' then p_entity_id end);
    if v_unit is not null then
      select property_id into v_property from public.units where id = v_unit;
      if v_property is null then
        return false; -- names a unit that no longer exists
      end if;
    end if;
  end if;
  if v_property is null then
    v_lease := coalesce(public.try_uuid(v_rec->>'lease_id'), case when p_entity_type = 'leases' then p_entity_id end);
    if v_lease is not null then
      v_property := public.lease_property_id(v_lease);
      if v_property is null then
        return false;
      end if;
    end if;
  end if;
  if v_property is null then
    v_invoice := coalesce(public.try_uuid(v_rec->>'invoice_id'), case when p_entity_type = 'invoices' then p_entity_id end);
    if v_invoice is not null then
      select public.lease_property_id(i.lease_id) into v_property from public.invoices i where i.id = v_invoice;
      if v_property is null then
        return false;
      end if;
    end if;
  end if;
  if v_property is not null then
    return public.has_property_access(v_property, 'read_only');
  end if;

  v_tenant := public.try_uuid(v_rec->>'tenant_id');
  if v_tenant is not null then
    if not exists (select 1 from public.tenants where id = v_tenant) then
      return false;
    end if;
    return public.has_tenant_property_access(v_tenant, 'read_only');
  end if;
  return true; -- belongs to no property (organisation-level record)
end;
$$;

comment on function public.audit_event_property_visible(text, uuid, uuid, jsonb, jsonb) is
  'Migration 240 (TD-104): whether a selected-access member may read an audit row, decided from the
   property the audited record belongs to. Organisation-level rows stay visible.';

drop policy if exists audit_events_scope_occupancy_import on public.audit_events;
create policy audit_events_property_scope on public.audit_events
  as restrictive
  for select
  using (
    case entity_type
      when 'rental_schedule_imports' then public.caller_can_import_portfolio(org_id)
      when 'accounting_cutovers' then public.caller_can_manage_accounting_cutover(org_id)
      else org_id in (select public.caller_all_access_org_ids())
        or public.audit_event_property_visible(entity_type, entity_id, property_id, before, after)
    end
  );

comment on policy audit_events_property_scope on public.audit_events is
  'Migration 240 (TD-104): audit history follows property access; replaces the 236 policy that covered
   occupancies and imports only.';

revoke all on function public.caller_all_access_org_ids() from public, anon;
revoke all on function public.audit_event_property_visible(text, uuid, uuid, jsonb, jsonb) from public, anon;
grant execute on function public.caller_all_access_org_ids() to authenticated;
grant execute on function public.audit_event_property_visible(text, uuid, uuid, jsonb, jsonb) to authenticated;

-- ---------------------------------------------------------------------------------------------
-- TD-105: indexes for every single-column foreign key to units/tenants/leases that had none.
create index if not exists bank_transactions_unit_id_idx on public.bank_transactions (unit_id);
create index if not exists inspections_unit_id_idx on public.inspections (unit_id);
create index if not exists maintenance_tickets_unit_id_idx on public.maintenance_tickets (unit_id);
create index if not exists utility_alerts_unit_id_idx on public.utility_alerts (unit_id);
create index if not exists utility_allocation_members_unit_id_idx on public.utility_allocation_members (unit_id);
create index if not exists utility_credits_unit_id_idx on public.utility_credits (unit_id);
create index if not exists utility_supply_sources_unit_id_idx on public.utility_supply_sources (unit_id);
create index if not exists announcement_reads_tenant_id_idx on public.announcement_reads (tenant_id);
create index if not exists assistant_actions_tenant_id_idx on public.assistant_actions (tenant_id);
create index if not exists bank_transactions_tenant_id_idx on public.bank_transactions (tenant_id);
create index if not exists invoices_tenant_id_idx on public.invoices (tenant_id);
create index if not exists journal_lines_tenant_id_idx on public.journal_lines (tenant_id);
create index if not exists maintenance_tickets_submitted_by_tenant_id_idx on public.maintenance_tickets (submitted_by_tenant_id);
create index if not exists maintenance_tickets_tenant_id_idx on public.maintenance_tickets (tenant_id);
create index if not exists rental_schedule_import_rows_tenant_id_idx on public.rental_schedule_import_rows (tenant_id);
create index if not exists tenant_conversations_tenant_id_idx on public.tenant_conversations (tenant_id);
create index if not exists utility_charges_tenant_id_idx on public.utility_charges (tenant_id);
create index if not exists utility_credits_tenant_id_idx on public.utility_credits (tenant_id);
create index if not exists utility_statements_tenant_id_idx on public.utility_statements (tenant_id);
create index if not exists whatsapp_sender_contexts_selected_tenant_id_idx on public.whatsapp_sender_contexts (selected_tenant_id);
create index if not exists cash_receipts_lease_id_idx on public.cash_receipts (lease_id);
create index if not exists compliance_acknowledgements_lease_id_idx on public.compliance_acknowledgements (lease_id);
create index if not exists compliance_requirements_lease_id_idx on public.compliance_requirements (lease_id);
create index if not exists documents_lease_id_idx on public.documents (lease_id);
create index if not exists maintenance_tickets_lease_id_idx on public.maintenance_tickets (lease_id);
create index if not exists meter_telemetry_readings_lease_id_idx on public.meter_telemetry_readings (lease_id);
create index if not exists unit_occupancies_superseded_by_lease_id_idx on public.unit_occupancies (superseded_by_lease_id);
create index if not exists utility_charges_lease_id_idx on public.utility_charges (lease_id);
create index if not exists utility_credits_lease_id_idx on public.utility_credits (lease_id);
create index if not exists utility_statements_lease_id_idx on public.utility_statements (lease_id);
