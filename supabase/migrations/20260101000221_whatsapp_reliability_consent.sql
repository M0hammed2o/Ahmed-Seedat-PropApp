-- WhatsApp reliability, tenant consent/preferences, assistant context (2026-11-22).
-- See docs/WHATSAPP_AI_AUDIT.md ("Update 2026-11-22 (b)") and docs/PILOT_ROLLOUT_PLAN.md.
--
-- 1. Outbox on whatsapp_messages. A message is recorded 'queued' BEFORE the provider call (WA-03,
--    migration 218 unique index keeps it idempotent). A transient provider failure now leaves the
--    row 'queued' with exponential backoff instead of 'failed'; whatsapp_claim_outbox() hands due
--    rows to the processor with a lease (FOR UPDATE SKIP LOCKED, so two workers never send the
--    same row); after 5 attempts, or on a permanent provider error, the row is dead-lettered
--    ('failed' + dead_lettered_at). The payload is cleared as soon as it is no longer needed (POPIA
--    minimisation): on send, on cancellation, at once for a dead-lettered free-text reply (it can
--    never be re-sent), and for a dead-lettered template either when a manager re-queues it or by
--    whatsapp_purge_old_payloads() after 30 days.
-- 2. system_job_runs: one row per scheduled-job run, for failure monitoring and staleness alerts.
-- 3. tenant_communication_preferences + tenant_consent_events: POPIA/Meta opt-in record per tenant,
--    preferred language, reminder/assistant switches. Consent events are append-only.
-- 4. whatsapp_sender_contexts: a number verified for more than one tenancy picks one explicitly.
-- 5. tenant_conversations.context: short-lived follow-up state (pending clarification, last ticket).
-- 6. tenant_messaging_settings: require_recorded_consent, notify_tenant_on_action_completion,
--    auto_overdue_reminders; assistant_actions kinds send_tenant_update and inspection_schedule.
--
-- Rollback: supabase/rollback/20260101000221_down.sql.

-- ============================================================
-- 1. Outbox
-- ============================================================

alter table public.whatsapp_messages
  add column if not exists message_kind text check (message_kind is null or message_kind in ('template', 'text')),
  add column if not exists payload jsonb,
  add column if not exists attempt_count integer not null default 0,
  add column if not exists next_attempt_at timestamptz,
  add column if not exists lease_until timestamptz,
  add column if not exists sent_at timestamptz,
  add column if not exists dead_lettered_at timestamptz,
  add column if not exists last_error text check (last_error is null or length(last_error) <= 500),
  add column if not exists to_user_id uuid references auth.users(id) on delete set null,
  add column if not exists actor_user_id uuid references auth.users(id) on delete set null;

create index if not exists whatsapp_messages_outbox_due_idx
  on public.whatsapp_messages (next_attempt_at)
  where direction = 'outbound' and status = 'queued' and payload is not null and provider_message_id is null;
create index if not exists whatsapp_messages_dead_letter_idx
  on public.whatsapp_messages (org_id, dead_lettered_at desc)
  where dead_lettered_at is not null;

-- Claim due messages (service role only).
create or replace function public.whatsapp_claim_outbox(p_limit integer default 50)
returns setof public.whatsapp_messages
language plpgsql
security definer
set search_path = public
as $$
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'whatsapp_forbidden: the outbox is processed by the server only' using errcode = '42501';
  end if;
  return query
  update public.whatsapp_messages m
     set lease_until = now() + interval '2 minutes',
         attempt_count = m.attempt_count + 1
   where m.id in (
     select w.id from public.whatsapp_messages w
     where w.direction = 'outbound'
       and w.status = 'queued'
       and w.payload is not null
       and w.provider_message_id is null
       and w.dead_lettered_at is null
       and coalesce(w.next_attempt_at, w.created_at) <= now()
       and (w.lease_until is null or w.lease_until < now())
     order by coalesce(w.next_attempt_at, w.created_at)
     limit greatest(1, least(coalesce(p_limit, 50), 200))
     for update skip locked)
  returning m.*;
end;
$$;

-- Record one send attempt (service role only). Backoff: 1, 2, 4, 8 minutes; 5th failure dead-letters.
create or replace function public.whatsapp_record_send_result(
  p_message_id uuid,
  p_ok boolean,
  p_provider_message_id text default null,
  p_error text default null,
  p_permanent boolean default false
)
returns public.whatsapp_messages
language plpgsql
security definer
set search_path = public
as $$
declare
  v_m public.whatsapp_messages%rowtype;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'whatsapp_forbidden: the outbox is processed by the server only' using errcode = '42501';
  end if;
  select * into v_m from public.whatsapp_messages where id = p_message_id for update;
  if not found or v_m.status <> 'queued' or v_m.provider_message_id is not null then
    return v_m; -- already settled (idempotent)
  end if;
  if p_ok then
    update public.whatsapp_messages
       set status = 'sent', provider_message_id = p_provider_message_id, sent_at = now(),
           payload = null, lease_until = null, next_attempt_at = null, last_error = null
     where id = v_m.id returning * into v_m;
  elsif p_permanent or v_m.attempt_count >= 5 or v_m.payload is null then
    update public.whatsapp_messages
       set status = 'failed', failed_at = now(), dead_lettered_at = now(),
           failure_reason = case when p_permanent then 'permanent_provider_error'
                                 when v_m.payload is null then 'not_retryable' else 'retries_exhausted' end,
           last_error = left(p_error, 500), lease_until = null, next_attempt_at = null,
           -- A template's variables are kept so a manager can re-queue it (purged after 30 days).
           payload = case when v_m.message_kind = 'template' then v_m.payload else null end
     where id = v_m.id returning * into v_m;
  else
    update public.whatsapp_messages
       set last_error = left(p_error, 500), lease_until = null,
           next_attempt_at = now() + make_interval(mins => (2 ^ greatest(v_m.attempt_count - 1, 0))::int)
     where id = v_m.id returning * into v_m;
  end if;
  return v_m;
end;
$$;

-- Cancel a queued message before it is sent (service role only): STOP received, 24-hour window
-- closed, template no longer approved, consent withdrawn. Recorded as a dead letter with a reason.
create or replace function public.whatsapp_cancel_queued(p_message_id uuid, p_reason text)
returns public.whatsapp_messages
language plpgsql
security definer
set search_path = public
as $$
declare
  v_m public.whatsapp_messages%rowtype;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'whatsapp_forbidden: the outbox is processed by the server only' using errcode = '42501';
  end if;
  if p_reason is null or p_reason !~ '^[a-z_]{3,40}$' then
    raise exception 'invalid_reason' using errcode = '22023';
  end if;
  update public.whatsapp_messages
     set status = 'failed', failed_at = now(), dead_lettered_at = now(), failure_reason = p_reason,
         payload = null, lease_until = null, next_attempt_at = null
   where id = p_message_id and status = 'queued' and provider_message_id is null
  returning * into v_m;
  return v_m;
end;
$$;

-- A manager re-queues a dead-lettered template message (e.g. after fixing a template). Free-text
-- replies cannot be re-queued: their payload is gone and the 24-hour window has usually closed.
-- Re-queueing creates a NEW row (the failed one stays as history); the 218 unique index refuses
-- it if an equivalent message is already queued or sent.
create or replace function public.whatsapp_requeue_dead_letter(p_message_id uuid, p_variables jsonb default null)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_m public.whatsapp_messages%rowtype;
  v_id uuid;
begin
  select * into v_m from public.whatsapp_messages where id = p_message_id;
  if not found then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  if not public.has_org_role(v_m.org_id, 'manager') then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  if v_m.dead_lettered_at is null or v_m.direction <> 'outbound' or v_m.template_name is null then
    raise exception 'not_requeueable' using errcode = 'P0001';
  end if;
  if exists (select 1 from public.whatsapp_channel_blocks b where b.phone_e164 = v_m.to_number) then
    raise exception 'recipient_opted_out' using errcode = 'P0001';
  end if;
  -- The kept variables are reused unless the manager supplies corrected ones.
  p_variables := coalesce(p_variables, v_m.payload -> 'variables');
  if p_variables is null or jsonb_typeof(p_variables) <> 'object' then
    raise exception 'variables_required' using errcode = '22023';
  end if;
  insert into public.whatsapp_messages (org_id, direction, to_number, from_number, related_entity_type,
    related_entity_id, template_name, status, message_kind, payload, next_attempt_at, actor_user_id, to_user_id)
  values (v_m.org_id, 'outbound', v_m.to_number, v_m.from_number, v_m.related_entity_type,
    v_m.related_entity_id, v_m.template_name, 'queued', 'template', jsonb_build_object('variables', p_variables),
    now(), auth.uid(), v_m.to_user_id)
  returning id into v_id;
  update public.whatsapp_messages set payload = null where id = v_m.id;
  insert into public.audit_events (org_id, actor_type, actor_user_id, action, entity_type, entity_id, after)
  values (v_m.org_id, 'user', auth.uid(), 'whatsapp_message.requeued', 'whatsapp_messages', v_id,
    jsonb_build_object('previousMessageId', v_m.id, 'templateName', v_m.template_name));
  return v_id;
end;
$$;

-- Retention: dead-letter payloads older than 30 days are cleared (run by the outbox job).
create or replace function public.whatsapp_purge_old_payloads()
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_count integer;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'whatsapp_forbidden' using errcode = '42501';
  end if;
  update public.whatsapp_messages set payload = null
   where payload is not null and dead_lettered_at < now() - interval '30 days';
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

revoke execute on function public.whatsapp_purge_old_payloads() from public, anon, authenticated;
grant execute on function public.whatsapp_purge_old_payloads() to service_role;
revoke execute on function public.whatsapp_claim_outbox(integer) from public, anon, authenticated;
revoke execute on function public.whatsapp_record_send_result(uuid, boolean, text, text, boolean) from public, anon, authenticated;
revoke execute on function public.whatsapp_cancel_queued(uuid, text) from public, anon, authenticated;
revoke execute on function public.whatsapp_requeue_dead_letter(uuid, jsonb) from public, anon;
grant execute on function public.whatsapp_claim_outbox(integer) to service_role;
grant execute on function public.whatsapp_record_send_result(uuid, boolean, text, text, boolean) to service_role;
grant execute on function public.whatsapp_cancel_queued(uuid, text) to service_role;
grant execute on function public.whatsapp_requeue_dead_letter(uuid, jsonb) to authenticated, service_role;

-- whatsapp_messages was readable by every org member (viewer+) regardless of property access, and
-- stored assistant replies contain tenant balances and lease details (SEC-02 class). No application
-- screen reads it with a user session; delivery administration is a manager task, and staff see
-- tenant conversations through the property-scoped tenant_conversation_messages instead.
drop policy if exists whatsapp_messages_select_org_member on public.whatsapp_messages;
create policy whatsapp_messages_select_manager on public.whatsapp_messages for select
  using (public.has_org_role(org_id, 'manager'));

-- ============================================================
-- 2. Scheduled-job monitoring
-- ============================================================

create table if not exists public.system_job_runs (
  id uuid primary key default gen_random_uuid(),
  job_name text not null check (job_name ~ '^[a-z0-9_:-]{2,60}$'),
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  status text not null default 'running' check (status in ('running', 'succeeded', 'failed')),
  summary jsonb,
  error text check (error is null or length(error) <= 1000)
);
create index if not exists system_job_runs_job_started_idx on public.system_job_runs (job_name, started_at desc);
alter table public.system_job_runs enable row level security;
-- No policies: service role only (Platform Admin reads it through server routes).
revoke all on public.system_job_runs from anon, authenticated;

-- ============================================================
-- 3. Tenant communication preferences and consent
-- ============================================================

create table if not exists public.tenant_communication_preferences (
  tenant_id uuid primary key references public.tenants(id) on delete cascade,
  org_id uuid not null references public.organizations(id) on delete cascade,
  whatsapp_consent text not null default 'unknown' check (whatsapp_consent in ('unknown', 'granted', 'withdrawn')),
  whatsapp_consent_at timestamptz,
  preferred_language text not null default 'en' check (preferred_language in ('en', 'zu')),
  reminders_enabled boolean not null default true,
  assistant_enabled boolean not null default true,
  updated_at timestamptz not null default now(),
  updated_by uuid references auth.users(id) on delete set null
);
create index if not exists tenant_communication_preferences_org_idx on public.tenant_communication_preferences (org_id);

create table if not exists public.tenant_consent_events (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete cascade,
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  channel text not null default 'whatsapp' check (channel in ('whatsapp')),
  event text not null check (event in ('granted', 'withdrawn')),
  source text not null check (source in ('tenant_whatsapp', 'tenant_portal', 'staff_recorded', 'stop_keyword', 'start_keyword')),
  consent_text_version text check (consent_text_version is null or length(consent_text_version) <= 40),
  evidence text check (evidence is null or length(evidence) <= 500),
  recorded_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now()
);
create index if not exists tenant_consent_events_tenant_idx on public.tenant_consent_events (tenant_id, created_at desc);

-- Append-only: no UPDATE and no direct DELETE, even for the service role through PostgREST. The
-- one allowed delete is the cascade when the tenant row itself is deleted (pg_trigger_depth() > 1:
-- the delete comes from the foreign key's own trigger), so removing a tenant is never blocked.
create or replace function public.tenant_consent_events_immutable()
returns trigger
language plpgsql
as $$
begin
  if tg_op = 'DELETE' and pg_trigger_depth() > 1 then
    return old;
  end if;
  raise exception 'tenant_consent_events is append-only' using errcode = '42501';
end;
$$;
drop trigger if exists tenant_consent_events_immutable on public.tenant_consent_events;
create trigger tenant_consent_events_immutable before update or delete on public.tenant_consent_events
  for each row execute function public.tenant_consent_events_immutable();
revoke execute on function public.tenant_consent_events_immutable() from public, anon, authenticated;

alter table public.tenant_communication_preferences enable row level security;
alter table public.tenant_consent_events enable row level security;

create policy tenant_communication_preferences_select_staff on public.tenant_communication_preferences for select
  using (public.has_org_role(org_id, 'viewer') and public.has_tenant_property_access(tenant_id, 'read_only'));
create policy tenant_communication_preferences_select_self on public.tenant_communication_preferences for select
  using (tenant_id in (select public.caller_tenant_ids()));
create policy tenant_consent_events_select_staff on public.tenant_consent_events for select
  using (public.has_org_role(org_id, 'viewer') and public.has_tenant_property_access(tenant_id, 'read_only'));
create policy tenant_consent_events_select_self on public.tenant_consent_events for select
  using (tenant_id in (select public.caller_tenant_ids()));
-- Writes only through set_tenant_communication_preferences() / record_tenant_consent().

-- Consent change: the tenant themself, staff (agent+ with property-manager access to the tenant),
-- or the service role (WhatsApp STOP/START and assistant opt-in).
create or replace function public.record_tenant_consent(
  p_tenant_id uuid,
  p_event text,
  p_source text,
  p_consent_text_version text default null,
  p_evidence text default null
)
returns public.tenant_communication_preferences
language plpgsql
security definer
set search_path = public
as $$
declare
  v_org uuid;
  v_row public.tenant_communication_preferences%rowtype;
  v_is_service boolean := auth.role() = 'service_role';
  v_is_self boolean;
begin
  select org_id into v_org from public.tenants where id = p_tenant_id;
  if v_org is null then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  v_is_self := exists (select 1 from public.tenants t where t.id = p_tenant_id and t.user_id = auth.uid());
  if not v_is_service and not v_is_self
     and not (public.has_org_role(v_org, 'agent') and public.has_tenant_property_access(p_tenant_id, 'property_manager')) then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  if p_event not in ('granted', 'withdrawn') then
    raise exception 'invalid_event' using errcode = '22023';
  end if;
  -- Sources are tied to who may claim them.
  if (p_source in ('tenant_whatsapp', 'stop_keyword', 'start_keyword') and not v_is_service)
     or (p_source = 'tenant_portal' and not v_is_self and not v_is_service)
     or (p_source = 'staff_recorded' and v_is_self and not v_is_service and
         not (public.has_org_role(v_org, 'agent') and public.has_tenant_property_access(p_tenant_id, 'property_manager'))) then
    raise exception 'invalid_source' using errcode = '22023';
  end if;
  if p_source = 'staff_recorded' and (p_evidence is null or length(btrim(p_evidence)) < 5) then
    raise exception 'evidence_required: describe how the tenant gave consent' using errcode = '22023';
  end if;

  insert into public.tenant_consent_events (org_id, tenant_id, event, source, consent_text_version, evidence, recorded_by)
  values (v_org, p_tenant_id, p_event, p_source, p_consent_text_version, nullif(btrim(p_evidence), ''), auth.uid());

  insert into public.tenant_communication_preferences (tenant_id, org_id, whatsapp_consent, whatsapp_consent_at, updated_by)
  values (p_tenant_id, v_org, p_event, now(), auth.uid())
  on conflict (tenant_id) do update
    set whatsapp_consent = excluded.whatsapp_consent, whatsapp_consent_at = now(),
        updated_at = now(), updated_by = auth.uid()
  returning * into v_row;
  return v_row;
end;
$$;

create or replace function public.set_tenant_communication_preferences(p_tenant_id uuid, p_prefs jsonb)
returns public.tenant_communication_preferences
language plpgsql
security definer
set search_path = public
as $$
declare
  v_org uuid;
  v_row public.tenant_communication_preferences%rowtype;
begin
  select org_id into v_org from public.tenants where id = p_tenant_id;
  if v_org is null then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  if auth.role() is distinct from 'service_role'
     and not exists (select 1 from public.tenants t where t.id = p_tenant_id and t.user_id = auth.uid())
     and not (public.has_org_role(v_org, 'agent') and public.has_tenant_property_access(p_tenant_id, 'property_manager')) then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  if p_prefs ? 'preferred_language' and (p_prefs ->> 'preferred_language') not in ('en', 'zu') then
    raise exception 'invalid_language' using errcode = '22023';
  end if;
  insert into public.tenant_communication_preferences (tenant_id, org_id, updated_by)
  values (p_tenant_id, v_org, auth.uid())
  on conflict (tenant_id) do nothing;
  update public.tenant_communication_preferences p set
    preferred_language = coalesce(p_prefs ->> 'preferred_language', p.preferred_language),
    reminders_enabled = coalesce((p_prefs ->> 'reminders_enabled')::boolean, p.reminders_enabled),
    assistant_enabled = coalesce((p_prefs ->> 'assistant_enabled')::boolean, p.assistant_enabled),
    updated_at = now(),
    updated_by = auth.uid()
  where p.tenant_id = p_tenant_id
  returning * into v_row;
  insert into public.audit_events (org_id, actor_type, actor_user_id, action, entity_type, entity_id, after)
  values (v_org, (case when auth.uid() is null then 'system' else 'user' end)::public.audit_actor_type, auth.uid(),
    'tenant_communication_preferences.updated', 'tenants', p_tenant_id, to_jsonb(v_row) - 'updated_by');
  return v_row;
end;
$$;

revoke execute on function public.record_tenant_consent(uuid, text, text, text, text) from public, anon;
revoke execute on function public.set_tenant_communication_preferences(uuid, jsonb) from public, anon;
grant execute on function public.record_tenant_consent(uuid, text, text, text, text) to authenticated, service_role;
grant execute on function public.set_tenant_communication_preferences(uuid, jsonb) to authenticated, service_role;

-- ============================================================
-- 4. Sender context selection (one number, several tenancies)
-- ============================================================

create table if not exists public.whatsapp_sender_contexts (
  phone_e164 text primary key check (phone_e164 ~ '^\+[1-9][0-9]{7,14}$'),
  selected_tenant_id uuid references public.tenants(id) on delete cascade,
  pending_options jsonb,
  expires_at timestamptz not null,
  updated_at timestamptz not null default now()
);
alter table public.whatsapp_sender_contexts enable row level security;
-- No policies: service role only.
revoke all on public.whatsapp_sender_contexts from anon, authenticated;

-- ============================================================
-- 5. Conversation context
-- ============================================================

alter table public.tenant_conversations
  add column if not exists context jsonb not null default '{}'::jsonb,
  add column if not exists context_expires_at timestamptz,
  add column if not exists language text not null default 'en' check (language in ('en', 'zu'));

-- ============================================================
-- 6. Settings and action kinds
-- ============================================================

alter table public.tenant_messaging_settings
  add column if not exists require_recorded_consent boolean not null default false,
  add column if not exists notify_tenant_on_action_completion boolean not null default true,
  add column if not exists auto_overdue_reminders boolean not null default false;

alter table public.assistant_actions drop constraint if exists assistant_actions_kind_check;
alter table public.assistant_actions add constraint assistant_actions_kind_check check (kind in (
  'create_maintenance_ticket', 'add_maintenance_photo', 'inspection_request', 'send_document',
  'send_overdue_reminders', 'handover', 'send_tenant_update', 'inspection_schedule'));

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
    require_recorded_consent = coalesce((p_settings ->> 'require_recorded_consent')::boolean, v_cur.require_recorded_consent),
    notify_tenant_on_action_completion = coalesce((p_settings ->> 'notify_tenant_on_action_completion')::boolean, v_cur.notify_tenant_on_action_completion),
    auto_overdue_reminders = coalesce((p_settings ->> 'auto_overdue_reminders')::boolean, v_cur.auto_overdue_reminders),
    updated_by = auth.uid(),
    updated_at = now()
  where s.org_id = p_org_id
  returning * into v_row;
  insert into public.audit_events (org_id, actor_type, actor_user_id, action, entity_type, entity_id, after)
  values (p_org_id, 'user', auth.uid(), 'tenant_messaging_settings.updated', 'organizations', p_org_id, to_jsonb(v_row) - 'updated_by');
  return v_row;
end;
$$;
revoke execute on function public.upsert_tenant_messaging_settings(uuid, jsonb) from public, anon;
grant execute on function public.upsert_tenant_messaging_settings(uuid, jsonb) to authenticated, service_role;
