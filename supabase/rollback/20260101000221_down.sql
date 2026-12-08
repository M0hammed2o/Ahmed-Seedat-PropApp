-- Rollback for 20260101000221_whatsapp_reliability_consent.sql.
-- WARNING: drops the consent log, communication preferences, job-run history and sender contexts.
-- Export tenant_consent_events first: it is the POPIA consent record.
-- Queued outbox rows keep their status; after rollback the application must be on a build that
-- does not use the outbox columns (the pre-221 build ignores them).
begin;

-- Restore the 219 settings function and action-kind check (rows with the new kinds must go first).
delete from public.assistant_actions where kind in ('send_tenant_update', 'inspection_schedule');
alter table public.assistant_actions drop constraint if exists assistant_actions_kind_check;
alter table public.assistant_actions add constraint assistant_actions_kind_check check (kind in (
  'create_maintenance_ticket', 'add_maintenance_photo', 'inspection_request', 'send_document',
  'send_overdue_reminders', 'handover'));

create or replace function public.upsert_tenant_messaging_settings(p_org_id uuid, p_settings jsonb)
returns public.tenant_messaging_settings
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.tenant_messaging_settings%rowtype;
  v_cur public.tenant_messaging_settings%rowtype;
begin
  if not public.has_org_role(p_org_id, 'manager') then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  select * into v_cur from public.tenant_messaging_settings where org_id = p_org_id;
  if not found then
    insert into public.tenant_messaging_settings (org_id) values (p_org_id) returning * into v_cur;
  end if;
  update public.tenant_messaging_settings s set
    assistant_mode = coalesce(p_settings ->> 'assistant_mode', v_cur.assistant_mode),
    copilot_mode = coalesce(p_settings ->> 'copilot_mode', v_cur.copilot_mode),
    ai_model = coalesce(p_settings ->> 'ai_model', v_cur.ai_model),
    rent_due_reminders_enabled = coalesce((p_settings ->> 'rent_due_reminders_enabled')::boolean, v_cur.rent_due_reminders_enabled),
    rent_due_days_before = coalesce((p_settings ->> 'rent_due_days_before')::integer, v_cur.rent_due_days_before),
    overdue_notices_enabled = coalesce((p_settings ->> 'overdue_notices_enabled')::boolean, v_cur.overdue_notices_enabled),
    overdue_notice_max_days = coalesce((p_settings ->> 'overdue_notice_max_days')::integer, v_cur.overdue_notice_max_days),
    lease_expiry_reminders_enabled = coalesce((p_settings ->> 'lease_expiry_reminders_enabled')::boolean, v_cur.lease_expiry_reminders_enabled),
    lease_expiry_days_before = coalesce((p_settings ->> 'lease_expiry_days_before')::integer, v_cur.lease_expiry_days_before),
    maintenance_requires_approval = coalesce((p_settings ->> 'maintenance_requires_approval')::boolean, v_cur.maintenance_requires_approval),
    inspection_requires_approval = coalesce((p_settings ->> 'inspection_requires_approval')::boolean, v_cur.inspection_requires_approval),
    document_links_enabled = coalesce((p_settings ->> 'document_links_enabled')::boolean, v_cur.document_links_enabled),
    inbound_messages_per_hour = coalesce((p_settings ->> 'inbound_messages_per_hour')::integer, v_cur.inbound_messages_per_hour),
    handover_message = case when p_settings ? 'handover_message' then nullif(btrim(p_settings ->> 'handover_message'), '') else v_cur.handover_message end,
    updated_by = auth.uid(),
    updated_at = now()
  where s.org_id = p_org_id
  returning * into v_row;
  insert into public.audit_events (org_id, actor_type, actor_user_id, action, entity_type, entity_id, after)
  values (p_org_id, 'user', auth.uid(), 'tenant_messaging_settings.updated', 'organizations', p_org_id, to_jsonb(v_row) - 'updated_by');
  return v_row;
end;
$$;

alter table public.tenant_messaging_settings
  drop column if exists require_recorded_consent,
  drop column if exists notify_tenant_on_action_completion,
  drop column if exists auto_overdue_reminders;
alter table public.tenant_conversations
  drop column if exists context,
  drop column if exists context_expires_at,
  drop column if exists language;

drop table if exists public.whatsapp_sender_contexts;
drop function if exists public.set_tenant_communication_preferences(uuid, jsonb);
drop function if exists public.record_tenant_consent(uuid, text, text, text, text);
drop table if exists public.tenant_consent_events;
drop function if exists public.tenant_consent_events_immutable();
drop table if exists public.tenant_communication_preferences;
drop table if exists public.system_job_runs;

drop policy if exists whatsapp_messages_select_manager on public.whatsapp_messages;
create policy whatsapp_messages_select_org_member on public.whatsapp_messages for select
  using (public.has_org_role(org_id, 'viewer'));
drop function if exists public.whatsapp_requeue_dead_letter(uuid, jsonb);
drop function if exists public.whatsapp_purge_old_payloads();
drop function if exists public.whatsapp_cancel_queued(uuid, text);
drop function if exists public.whatsapp_record_send_result(uuid, boolean, text, text, boolean);
drop function if exists public.whatsapp_claim_outbox(integer);
drop index if exists public.whatsapp_messages_dead_letter_idx;
drop index if exists public.whatsapp_messages_outbox_due_idx;
alter table public.whatsapp_messages
  drop column if exists message_kind,
  drop column if exists payload,
  drop column if exists attempt_count,
  drop column if exists next_attempt_at,
  drop column if exists lease_until,
  drop column if exists sent_at,
  drop column if exists dead_lettered_at,
  drop column if exists last_error,
  drop column if exists to_user_id,
  drop column if exists actor_user_id;

delete from supabase_migrations.schema_migrations where version = '20260101000221';
commit;
