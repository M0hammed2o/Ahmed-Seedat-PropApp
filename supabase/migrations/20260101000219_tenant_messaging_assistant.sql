-- Tenant messaging and the property-management assistant (docs/WHATSAPP_AI_AUDIT.md §7-§9, brief 2026-11-22).
--
-- What this adds, all additive:
--   * tenant_messaging_settings -- per organisation: assistant mode (off / rules / ai), the manager copilot mode,
--     which automated tenant notifications run and when, and which assistant actions need a manager's approval.
--     No row = today's behaviour (reminders on with the existing 3 / 30 day offsets, assistant off).
--   * whatsapp_channel_blocks -- numbers that sent STOP to the shared platform number (WA-09). Nothing but replies to
--     a message the person sends is delivered to them until they send START. Service role only.
--   * tenant_conversations / tenant_conversation_messages -- one WhatsApp thread per tenant per organisation, with
--     state assistant / handover / closed, the last inbound time (Meta's 24-hour customer-service window) and the
--     complete message history in both directions, including which intent the assistant chose.
--   * assistant_actions -- every action the assistant or copilot takes or proposes (maintenance ticket, photo,
--     inspection request, document link, reminder batch, handover), with approval state and outcome. This is the
--     action history; nothing the assistant does is invisible.
--
-- Security model:
--   * Identity: a conversation exists only for a sender that resolve_whatsapp_sender() matched to exactly ONE tenant
--     through verified_phone_numbers (OTP-verified, migration 106). Identity is never taken from message text.
--   * Reads: staff see a conversation, its messages and actions only with an org role AND property access to that
--     tenant (has_tenant_property_access, 101) -- the same rule as the tenants table. Tenants have no access to
--     these tables (their WhatsApp is their copy).
--   * Writes: the service role (webhook, assistant, daily job) or the SECURITY DEFINER functions below, which check
--     the caller's org role and property access themselves. No client insert/update/delete policies exist.
--   * Every new function has EXECUTE revoked from public/anon (024's default privileges grant it otherwise -- the
--     SEC-01 lesson); staff functions are granted to authenticated and check permissions inside.
--
-- Rollback: supabase/rollback/20260101000219_down.sql.

create table public.tenant_messaging_settings (
  org_id uuid primary key references public.organizations(id) on delete cascade,
  assistant_mode text not null default 'off' check (assistant_mode in ('off', 'rules', 'ai')),
  copilot_mode text not null default 'rules' check (copilot_mode in ('off', 'rules', 'ai')),
  ai_model text not null default 'claude-haiku-5-5' check (ai_model ~ '^[a-z0-9][a-z0-9.-]{1,60}$'),
  rent_due_reminders_enabled boolean not null default true,
  rent_due_days_before integer not null default 3 check (rent_due_days_before between 1 and 14),
  overdue_notices_enabled boolean not null default true,
  overdue_notice_max_days integer not null default 14 check (overdue_notice_max_days between 1 and 90),
  lease_expiry_reminders_enabled boolean not null default true,
  lease_expiry_days_before integer not null default 30 check (lease_expiry_days_before between 7 and 90),
  maintenance_requires_approval boolean not null default false,
  inspection_requires_approval boolean not null default true,
  document_links_enabled boolean not null default false,
  inbound_messages_per_hour integer not null default 30 check (inbound_messages_per_hour between 5 and 200),
  handover_message text check (handover_message is null or length(handover_message) between 1 and 500),
  updated_by uuid references auth.users(id) on delete set null,
  updated_at timestamptz not null default now()
);

comment on table public.tenant_messaging_settings is
  'Per-organisation tenant messaging and assistant configuration (219). No row means the defaults: reminders on
   (3 days before rent, overdue notices up to 14 days late, lease expiry 30 days ahead), assistant off.';

create table public.whatsapp_channel_blocks (
  phone_e164 text primary key check (phone_e164 ~ '^\+[1-9][0-9]{7,14}$'),
  keyword text not null,
  created_at timestamptz not null default now()
);

comment on table public.whatsapp_channel_blocks is
  'Numbers that sent STOP to the shared platform WhatsApp number (219, WA-09). No template is sent to them until they
   send START. Service role only: the number is shared by every organisation, so the block is platform-wide.';

create table public.tenant_conversations (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete cascade,
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  channel text not null default 'whatsapp' check (channel in ('whatsapp')),
  phone_e164 text not null check (phone_e164 ~ '^\+[1-9][0-9]{7,14}$'),
  state text not null default 'assistant' check (state in ('assistant', 'handover', 'closed')),
  handover_reason text check (handover_reason is null or length(handover_reason) <= 60),
  assigned_to uuid references auth.users(id) on delete set null,
  last_inbound_at timestamptz,
  last_message_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  unique (org_id, tenant_id, channel)
);

create index tenant_conversations_inbox_idx on public.tenant_conversations (org_id, state, last_message_at desc);

create table public.tenant_conversation_messages (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete cascade,
  conversation_id uuid not null references public.tenant_conversations(id) on delete cascade,
  direction text not null check (direction in ('inbound', 'outbound')),
  sender text not null check (sender in ('tenant', 'assistant', 'staff', 'system')),
  body text not null check (length(body) between 1 and 4096),
  intent text check (intent is null or intent ~ '^[a-z_]{2,40}$'),
  media jsonb,
  status text not null check (status in ('received', 'sent', 'failed', 'skipped')),
  error text check (error is null or length(error) <= 300),
  provider_message_id text,
  whatsapp_message_id uuid references public.whatsapp_messages(id) on delete set null,
  sent_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now()
);

create unique index tenant_conversation_messages_provider_idx
  on public.tenant_conversation_messages (provider_message_id) where provider_message_id is not null;
create index tenant_conversation_messages_thread_idx
  on public.tenant_conversation_messages (conversation_id, created_at);

create table public.assistant_actions (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete cascade,
  conversation_id uuid references public.tenant_conversations(id) on delete set null,
  tenant_id uuid references public.tenants(id) on delete set null,
  source text not null check (source in ('tenant_assistant', 'manager_copilot', 'staff')),
  kind text not null check (kind in (
    'create_maintenance_ticket', 'add_maintenance_photo', 'inspection_request', 'send_document',
    'send_overdue_reminders', 'handover'
  )),
  status text not null check (status in ('proposed', 'approved', 'executed', 'rejected', 'failed')),
  payload jsonb not null default '{}',
  result jsonb,
  idempotency_key text check (idempotency_key is null or length(idempotency_key) between 8 and 200),
  requested_by uuid references auth.users(id) on delete set null,
  decided_by uuid references auth.users(id) on delete set null,
  decided_at timestamptz,
  executed_at timestamptz,
  created_at timestamptz not null default now(),
  unique (org_id, idempotency_key)
);

create index assistant_actions_org_idx on public.assistant_actions (org_id, status, created_at desc);

-- ---------------------------------------------------------------------------------------------------------------
-- RLS: staff reads only. All writes go through the service role or the functions below.
-- ---------------------------------------------------------------------------------------------------------------
alter table public.tenant_messaging_settings enable row level security;
alter table public.whatsapp_channel_blocks enable row level security;
alter table public.tenant_conversations enable row level security;
alter table public.tenant_conversation_messages enable row level security;
alter table public.assistant_actions enable row level security;

create policy "tenant_messaging_settings_select_org_member"
  on public.tenant_messaging_settings for select
  using (public.has_org_role(org_id, 'viewer'));

create policy "tenant_conversations_select_staff_with_tenant_access"
  on public.tenant_conversations for select
  using (public.has_org_role(org_id, 'viewer') and public.has_tenant_property_access(tenant_id, 'read_only'));

create policy "tenant_conversation_messages_select_via_conversation"
  on public.tenant_conversation_messages for select
  using (
    exists (
      select 1 from public.tenant_conversations c
      where c.id = tenant_conversation_messages.conversation_id
        and public.has_org_role(c.org_id, 'viewer')
        and public.has_tenant_property_access(c.tenant_id, 'read_only')
    )
  );

create policy "assistant_actions_select_staff"
  on public.assistant_actions for select
  using (
    public.has_org_role(org_id, 'viewer')
    and (tenant_id is null or public.has_tenant_property_access(tenant_id, 'read_only'))
  );

-- whatsapp_channel_blocks: deliberately no policy (service role only).

-- ---------------------------------------------------------------------------------------------------------------
-- Staff functions
-- ---------------------------------------------------------------------------------------------------------------

-- Load a conversation the caller may act on as staff (agent+ in the org and property-manager access to the tenant).
create or replace function public.tenant_conversation_for_staff(p_conversation_id uuid)
returns public.tenant_conversations
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_conv public.tenant_conversations%rowtype;
begin
  select * into v_conv from public.tenant_conversations where id = p_conversation_id;
  if not found
     or not public.has_org_role(v_conv.org_id, 'agent')
     or not public.has_tenant_property_access(v_conv.tenant_id, 'property_manager') then
    raise exception 'conversation_not_found' using errcode = 'P0002';
  end if;
  return v_conv;
end;
$$;

-- Take over, hand back to the assistant, or close. Returns the updated row.
create or replace function public.tenant_conversation_set_state(p_conversation_id uuid, p_state text)
returns public.tenant_conversations
language plpgsql
security definer
set search_path = public
as $$
declare
  v_conv public.tenant_conversations%rowtype;
begin
  if p_state not in ('assistant', 'handover', 'closed') then
    raise exception 'invalid_state' using errcode = '22023';
  end if;
  v_conv := public.tenant_conversation_for_staff(p_conversation_id);
  update public.tenant_conversations
     set state = p_state,
         assigned_to = case when p_state = 'handover' then auth.uid() when p_state = 'assistant' then null else assigned_to end,
         handover_reason = case when p_state = 'handover' then coalesce(handover_reason, 'staff_takeover') when p_state = 'assistant' then null else handover_reason end
   where id = p_conversation_id
   returning * into v_conv;
  insert into public.audit_events (org_id, actor_type, actor_user_id, action, entity_type, entity_id, after)
  values (v_conv.org_id, 'user', auth.uid(), 'tenant_conversation.state_changed', 'tenant_conversations', v_conv.id,
          jsonb_build_object('state', p_state));
  return v_conv;
end;
$$;

-- Record a staff reply before it is sent (record-before-send, as WA-03). Returns the new message id. A staff reply
-- also takes the conversation over, so the assistant stops answering while a person is talking.
create or replace function public.tenant_conversation_record_staff_reply(p_conversation_id uuid, p_body text)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_conv public.tenant_conversations%rowtype;
  v_id uuid;
begin
  if p_body is null or length(btrim(p_body)) = 0 or length(p_body) > 4096 then
    raise exception 'invalid_body' using errcode = '22023';
  end if;
  v_conv := public.tenant_conversation_for_staff(p_conversation_id);
  insert into public.tenant_conversation_messages (org_id, conversation_id, direction, sender, body, status, sent_by)
  values (v_conv.org_id, v_conv.id, 'outbound', 'staff', btrim(p_body), 'skipped', auth.uid())
  returning id into v_id;
  update public.tenant_conversations
     set state = 'handover', assigned_to = coalesce(assigned_to, auth.uid()),
         handover_reason = coalesce(handover_reason, 'staff_reply'), last_message_at = now()
   where id = v_conv.id;
  return v_id;
end;
$$;

-- Approve or reject a proposed action. Manager+ in the org, and property-manager access to the tenant when the action
-- concerns one. Only a 'proposed' action can be decided; the decision is final. Returns the updated row; the app then
-- executes an approved action through its normal service (and marks it executed or failed).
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

-- Save the organisation's settings (manager+). Unknown keys are ignored; values are validated by the table's checks.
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

revoke execute on function public.tenant_conversation_for_staff(uuid) from public, anon;
revoke execute on function public.tenant_conversation_set_state(uuid, text) from public, anon;
revoke execute on function public.tenant_conversation_record_staff_reply(uuid, text) from public, anon;
revoke execute on function public.assistant_action_decide(uuid, boolean) from public, anon;
revoke execute on function public.upsert_tenant_messaging_settings(uuid, jsonb) from public, anon;
grant execute on function public.tenant_conversation_for_staff(uuid) to authenticated, service_role;
grant execute on function public.tenant_conversation_set_state(uuid, text) to authenticated, service_role;
grant execute on function public.tenant_conversation_record_staff_reply(uuid, text) to authenticated, service_role;
grant execute on function public.assistant_action_decide(uuid, boolean) to authenticated, service_role;
grant execute on function public.upsert_tenant_messaging_settings(uuid, jsonb) to authenticated, service_role;
