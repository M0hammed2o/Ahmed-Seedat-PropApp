-- Rollback for 20260101000240_audit_property_scope_and_reference_indexes.sql.
-- Restores the 236/237 restrictive audit policy (occupancies and imports only), which REOPENS TD-104
-- (selected-access members can again read other properties' audit history). Drops the TD-105 indexes.
begin;
drop policy if exists audit_events_property_scope on public.audit_events;
create policy audit_events_scope_occupancy_import on public.audit_events
  as restrictive
  for select
  using (
    case entity_type
      when 'rental_schedule_imports' then public.caller_can_import_portfolio(org_id)
      when 'unit_occupancies' then (nullif(coalesce(after, before) ->> 'property_id', ''))::uuid in (
        select public.caller_accessible_property_ids('read_only'::public.property_role))
      else true
    end
  );
drop function if exists public.audit_event_property_visible(text, uuid, uuid, jsonb, jsonb);
drop function if exists public.caller_all_access_org_ids();
drop index if exists public.bank_transactions_unit_id_idx;
drop index if exists public.inspections_unit_id_idx;
drop index if exists public.maintenance_tickets_unit_id_idx;
drop index if exists public.utility_alerts_unit_id_idx;
drop index if exists public.utility_allocation_members_unit_id_idx;
drop index if exists public.utility_credits_unit_id_idx;
drop index if exists public.utility_supply_sources_unit_id_idx;
drop index if exists public.announcement_reads_tenant_id_idx;
drop index if exists public.assistant_actions_tenant_id_idx;
drop index if exists public.bank_transactions_tenant_id_idx;
drop index if exists public.invoices_tenant_id_idx;
drop index if exists public.journal_lines_tenant_id_idx;
drop index if exists public.maintenance_tickets_submitted_by_tenant_id_idx;
drop index if exists public.maintenance_tickets_tenant_id_idx;
drop index if exists public.rental_schedule_import_rows_tenant_id_idx;
drop index if exists public.tenant_conversations_tenant_id_idx;
drop index if exists public.utility_charges_tenant_id_idx;
drop index if exists public.utility_credits_tenant_id_idx;
drop index if exists public.utility_statements_tenant_id_idx;
drop index if exists public.whatsapp_sender_contexts_selected_tenant_id_idx;
drop index if exists public.cash_receipts_lease_id_idx;
drop index if exists public.compliance_acknowledgements_lease_id_idx;
drop index if exists public.compliance_requirements_lease_id_idx;
drop index if exists public.documents_lease_id_idx;
drop index if exists public.maintenance_tickets_lease_id_idx;
drop index if exists public.meter_telemetry_readings_lease_id_idx;
drop index if exists public.unit_occupancies_superseded_by_lease_id_idx;
drop index if exists public.utility_charges_lease_id_idx;
drop index if exists public.utility_credits_lease_id_idx;
drop index if exists public.utility_statements_lease_id_idx;
delete from supabase_migrations.schema_migrations where version = '20260101000240';
commit;
