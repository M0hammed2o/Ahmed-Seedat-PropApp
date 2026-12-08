-- Cemetery messaging: per-organisation channel settings (SMS / WhatsApp providers by reference only), templates in
-- English and isiZulu, a channel-neutral outbox with consent, STOP and quiet-hour enforcement, two-way conversations
-- with human handover, and inbound handling (docs/cemetery-v2/MESSAGING.md).
--
-- Design rules:
--   * NO CREDENTIALS IN THE DATABASE. Settings hold a provider name, a sender id / phone-number id and the NAME of a
--     server-side secret; the app reads the secret from its environment / Vault. Provider 'mock' (the default) never
--     contacts anyone. Sending through a real provider additionally requires the app's live switch (not here).
--   * Consent: 'transactional' messages (about the customer's own booking, account or document, or a reply in a
--     conversation the customer started) need no marketing consent but never go to an address that sent STOP.
--     Every other purpose needs the latest consent decision for that channel and purpose to be a grant
--     (cemetery_has_consent, migration 192).
--   * Quiet hours (organisation setting): non-reply messages due inside them are scheduled for the end of the window.
--   * Idempotency: every enqueue may carry a key, unique per organisation; inbound messages are unique per provider
--     message id; the dispatcher claims due messages with SKIP LOCKED and a lease, and retries with backoff.
--   * Writes go through SECURITY DEFINER functions: staff (manager+) and the service role (dispatcher, webhooks, jobs).
--
-- Additive only. Rollback: supabase/rollback/20260101000197_down.sql.

create table public.cemetery_messaging_settings (
  org_id uuid primary key references public.organizations(id) on delete restrict,
  id uuid not null default gen_random_uuid() unique,
  sms_provider text not null default 'mock' check (sms_provider in ('mock', 'smsportal', 'clickatell', 'bulksms')),
  sms_sender_id text check (sms_sender_id is null or length(sms_sender_id) <= 20),
  sms_secret_ref text check (sms_secret_ref is null or sms_secret_ref ~ '^CEMETERY_MSG_[A-Z0-9_]{1,60}$'),
  whatsapp_provider text not null default 'mock' check (whatsapp_provider in ('mock', 'meta_cloud')),
  whatsapp_phone_number_id text check (whatsapp_phone_number_id is null or whatsapp_phone_number_id ~ '^[0-9]{5,30}$'),
  whatsapp_display_number text check (whatsapp_display_number is null or whatsapp_display_number ~ '^\+[1-9][0-9]{7,14}$'),
  whatsapp_secret_ref text check (whatsapp_secret_ref is null or whatsapp_secret_ref ~ '^CEMETERY_MSG_[A-Z0-9_]{1,60}$'),
  quiet_hours_start time not null default '20:00',
  quiet_hours_end time not null default '07:00',
  assistant_enabled boolean not null default false,
  assistant_languages text[] not null default '{en,zu}' check (assistant_languages <@ array['en', 'zu']::text[]),
  handover_message text check (handover_message is null or length(handover_message) <= 500),
  updated_by uuid references auth.users(id) on delete set null,
  updated_at timestamptz not null default now()
);

create unique index cemetery_messaging_whatsapp_number_idx
  on public.cemetery_messaging_settings (whatsapp_phone_number_id) where whatsapp_phone_number_id is not null;

create table public.cemetery_message_templates (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete restrict,
  key text not null check (key ~ '^[a-z][a-z0-9_]{2,40}$'),
  channel text not null check (channel in ('sms', 'whatsapp', 'email')),
  language text not null check (language in ('en', 'zu')),
  purpose text not null check (purpose in ('transactional', 'reminders', 'remembrance', 'birthday', 'marketing', 'surveys')),
  body text not null check (length(body) between 1 and 1600),
  whatsapp_template_name text check (whatsapp_template_name is null or whatsapp_template_name ~ '^[a-z0-9_]{1,512}$'),
  active boolean not null default true,
  updated_by uuid references auth.users(id) on delete set null,
  updated_at timestamptz not null default now(),
  unique (org_id, key, channel, language)
);

-- Addresses that sent STOP on a channel. Nothing is sent to them on that channel until they send START.
create table public.cemetery_channel_blocks (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete restrict,
  channel text not null check (channel in ('sms', 'whatsapp', 'email')),
  address text not null check (length(address) between 3 and 254),
  reason text not null default 'stop',
  created_at timestamptz not null default now(),
  unique (org_id, channel, address)
);

create table public.cemetery_conversations (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete restrict,
  channel text not null check (channel in ('sms', 'whatsapp', 'web')),
  address text not null check (length(address) between 3 and 254),
  purchaser_id uuid,
  language text not null default 'en' check (language in ('en', 'zu')),
  state text not null default 'assistant' check (state in ('assistant', 'handover', 'closed')),
  assigned_to uuid references auth.users(id) on delete set null,
  verified_holder_id uuid,
  last_inbound_at timestamptz,
  last_message_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  unique (id, org_id),
  unique (org_id, channel, address),
  foreign key (purchaser_id, org_id) references public.cemetery_purchasers(id, org_id) on delete restrict,
  foreign key (verified_holder_id, org_id) references public.cemetery_purchasers(id, org_id) on delete restrict
);

create table public.cemetery_messages (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete restrict,
  conversation_id uuid,
  direction text not null check (direction in ('inbound', 'outbound')),
  channel text not null check (channel in ('sms', 'whatsapp', 'email', 'web')),
  address text not null check (length(address) between 3 and 254),
  purpose text not null default 'transactional'
    check (purpose in ('transactional', 'reminders', 'remembrance', 'birthday', 'marketing', 'surveys')),
  template_key text,
  body text not null check (length(body) between 1 and 4096),
  status text not null check (status in ('queued', 'sending', 'sent', 'delivered', 'failed', 'blocked', 'received')),
  block_reason text,
  purchaser_id uuid,
  person_id uuid,
  sent_by uuid references auth.users(id) on delete set null,
  sender text not null default 'system' check (sender in ('system', 'staff', 'assistant', 'customer')),
  scheduled_for timestamptz not null default now(),
  attempts integer not null default 0,
  lease_until timestamptz,
  provider text,
  provider_message_id text,
  error text,
  idempotency_key text check (idempotency_key is null or length(idempotency_key) between 8 and 160),
  sent_at timestamptz,
  created_at timestamptz not null default now(),
  unique (id, org_id),
  unique (org_id, idempotency_key),
  unique (channel, provider_message_id),
  foreign key (conversation_id, org_id) references public.cemetery_conversations(id, org_id) on delete restrict,
  foreign key (purchaser_id, org_id) references public.cemetery_purchasers(id, org_id) on delete restrict,
  foreign key (person_id, org_id) references public.cemetery_people(id, org_id) on delete restrict
);

create index cemetery_messages_due_idx on public.cemetery_messages (scheduled_for) where status = 'queued';
create index cemetery_messages_conversation_idx on public.cemetery_messages (conversation_id, created_at);

-- ---------------------------------------------------------------------------------------------------------------
-- Functions
-- ---------------------------------------------------------------------------------------------------------------

-- The first moment at or after p_at that is outside the organisation's quiet hours (SAST).
create or replace function public.cemetery_after_quiet_hours(p_org_id uuid, p_at timestamptz)
returns timestamptz
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_start time := '20:00';
  v_end time := '07:00';
  v_local timestamp := p_at at time zone 'Africa/Johannesburg';
  v_t time := v_local::time;
begin
  select quiet_hours_start, quiet_hours_end into v_start, v_end from public.cemetery_messaging_settings where org_id = p_org_id;
  v_start := coalesce(v_start, '20:00');
  v_end := coalesce(v_end, '07:00');
  if v_start = v_end then
    return p_at;
  end if;
  if v_start > v_end then
    -- Window crosses midnight (e.g. 20:00-07:00).
    if v_t >= v_start then
      return ((v_local::date + 1) + v_end) at time zone 'Africa/Johannesburg';
    elsif v_t < v_end then
      return (v_local::date + v_end) at time zone 'Africa/Johannesburg';
    end if;
  elsif v_t >= v_start and v_t < v_end then
    return (v_local::date + v_end) at time zone 'Africa/Johannesburg';
  end if;
  return p_at;
end;
$$;

-- Queue an outbound message. Returns {message_id, status, block_reason}. Staff (manager+) or service role.
create or replace function public.cemetery_enqueue_message(
  p_org_id uuid,
  p_channel text,
  p_address text,
  p_body text,
  p_purpose text default 'transactional',
  p_purchaser_id uuid default null,
  p_person_id uuid default null,
  p_template_key text default null,
  p_scheduled_for timestamptz default null,
  p_conversation_id uuid default null,
  p_sender text default 'system',
  p_idempotency_key text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_existing public.cemetery_messages%rowtype;
  v_status text := 'queued';
  v_reason text;
  v_when timestamptz := coalesce(p_scheduled_for, now());
  v_id uuid;
  v_is_reply boolean := false;
begin
  perform public.cemetery_require_role(p_org_id, 'manager');
  if p_idempotency_key is not null then
    select * into v_existing from public.cemetery_messages where org_id = p_org_id and idempotency_key = p_idempotency_key;
    if found then
      return jsonb_build_object('message_id', v_existing.id, 'status', v_existing.status, 'block_reason', v_existing.block_reason,
                                'replayed', true);
    end if;
  end if;
  if p_channel not in ('sms', 'whatsapp', 'email', 'web') or p_body is null or length(btrim(p_body)) = 0 then
    raise exception 'cemetery_invalid_message: give a channel and a message' using errcode = '22023';
  end if;
  if p_conversation_id is not null then
    select (c.last_inbound_at is not null and c.last_inbound_at > now() - interval '24 hours') into v_is_reply
      from public.cemetery_conversations c where c.id = p_conversation_id and c.org_id = p_org_id;
    if not found then
      raise exception 'cemetery_conversation_not_found' using errcode = 'P0002';
    end if;
  end if;

  -- The address must belong to the holder / person the message is for (their consent is what is checked), and a
  -- non-transactional message must name one. Replies in a customer-started conversation go to its own address.
  -- Every message names exactly one recipient: a customer-started conversation (replies go to its own number and
  -- only its own holder may be named), or ONE holder or ONE person whose recorded number / e-mail is the address.
  -- Consent is then checked for that recipient alone (naming a consenting relative cannot unlock the holder's number).
  if p_conversation_id is not null then
    if p_person_id is not null
       or not exists (select 1 from public.cemetery_conversations
                       where id = p_conversation_id and address = p_address
                         and (p_purchaser_id is null or purchaser_id is not distinct from p_purchaser_id)) then
      raise exception 'cemetery_invalid_message: a reply goes to the conversation''s own number and holder' using errcode = '22023';
    end if;
  elsif (p_purchaser_id is null) = (p_person_id is null) then
    raise exception 'cemetery_invalid_message: name exactly one recipient (the holder or the person)' using errcode = '22023';
  elsif p_purchaser_id is not null then
    if not exists (select 1 from public.cemetery_purchasers h where h.id = p_purchaser_id and h.org_id = p_org_id
                     and (h.phone_e164 = p_address or lower(h.email) = lower(p_address))) then
      raise exception 'cemetery_invalid_message: the number is not the recorded number of that holder' using errcode = '22023';
    end if;
  elsif not exists (select 1 from public.cemetery_people x where x.id = p_person_id and x.org_id = p_org_id
                      and (x.phone_e164 = p_address or lower(x.email) = lower(p_address))) then
    raise exception 'cemetery_invalid_message: the number is not the recorded number of that person' using errcode = '22023';
  end if;

  if exists (select 1 from public.cemetery_channel_blocks where org_id = p_org_id and channel = p_channel and address = p_address) then
    v_status := 'blocked';
    v_reason := 'The recipient sent STOP on this channel.';
  elsif p_purpose <> 'transactional'
        and not public.cemetery_has_consent(p_purchaser_id, p_person_id, p_channel, p_purpose) then
    v_status := 'blocked';
    v_reason := 'No recorded consent for ' || p_purpose || ' messages on ' || p_channel || '.';
  end if;
  if v_status = 'queued' and not coalesce(v_is_reply, false) then
    v_when := public.cemetery_after_quiet_hours(p_org_id, v_when);
  end if;
  insert into public.cemetery_messages (org_id, conversation_id, direction, channel, address, purpose, template_key, body, status,
                                        block_reason, purchaser_id, person_id, sent_by, sender, scheduled_for, idempotency_key)
  values (p_org_id, p_conversation_id, 'outbound', p_channel, p_address, p_purpose, p_template_key, p_body, v_status, v_reason,
          p_purchaser_id, p_person_id, auth.uid(), p_sender, v_when, p_idempotency_key)
  returning id into v_id;
  if p_conversation_id is not null then
    update public.cemetery_conversations set last_message_at = now() where id = p_conversation_id;
  end if;
  return jsonb_build_object('message_id', v_id, 'status', v_status, 'block_reason', v_reason, 'replayed', false);
end;
$$;

-- Dispatcher (service role only): claim due queued messages with a 2-minute lease.
create or replace function public.cemetery_claim_outbox(p_limit integer default 50)
returns setof public.cemetery_messages
language plpgsql
security definer
set search_path = public
as $$
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'cemetery_forbidden: the outbox is processed by the server only' using errcode = '42501';
  end if;
  -- Re-check at send time: a STOP or a withdrawn consent after queuing still stops the message.
  update public.cemetery_messages m
     set status = 'blocked', block_reason = 'Recipient opted out after the message was queued.'
   where (m.status = 'queued' or (m.status = 'sending' and coalesce(m.lease_until, '-infinity') < now()))
     and (exists (select 1 from public.cemetery_channel_blocks b
                   where b.org_id = m.org_id and b.channel = m.channel and b.address = m.address)
          or (m.purpose <> 'transactional'
              and not public.cemetery_has_consent(m.purchaser_id, m.person_id, m.channel, m.purpose)));
  return query
  update public.cemetery_messages m
     set status = 'sending', lease_until = now() + interval '2 minutes', attempts = m.attempts + 1
   where m.id in (select id from public.cemetery_messages
                   where (status = 'queued' and scheduled_for <= now())
                      or (status = 'sending' and lease_until < now())
                   order by scheduled_for
                   limit greatest(1, least(p_limit, 500))
                   for update skip locked)
  returning m.*;
end;
$$;

-- Dispatcher result (service role only). Failures retry with backoff up to 5 attempts.
create or replace function public.cemetery_record_send_result(
  p_message_id uuid, p_ok boolean, p_provider text, p_provider_message_id text default null, p_error text default null
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_m public.cemetery_messages%rowtype;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'cemetery_forbidden: the outbox is processed by the server only' using errcode = '42501';
  end if;
  select * into v_m from public.cemetery_messages where id = p_message_id for update;
  if not found or v_m.status <> 'sending' then
    return;
  end if;
  if p_ok then
    update public.cemetery_messages set status = 'sent', provider = p_provider, provider_message_id = p_provider_message_id,
           sent_at = now(), lease_until = null, error = null where id = v_m.id;
  elsif v_m.attempts >= 5 then
    update public.cemetery_messages set status = 'failed', provider = p_provider, error = left(p_error, 500), lease_until = null
     where id = v_m.id;
  else
    update public.cemetery_messages set status = 'queued', provider = p_provider, error = left(p_error, 500), lease_until = null,
           scheduled_for = now() + make_interval(mins => (2 ^ v_m.attempts)::int) where id = v_m.id;
  end if;
end;
$$;

-- Inbound message (service role only, from a verified webhook). Idempotent on the provider message id. Handles STOP /
-- START, links the conversation to a holder whose E.164 number matches, and returns what the app should do next.
create or replace function public.cemetery_record_inbound(
  p_org_id uuid, p_channel text, p_address text, p_body text, p_provider_message_id text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_conv public.cemetery_conversations%rowtype;
  v_word text := upper(btrim(regexp_replace(coalesce(p_body, ''), '[^A-Za-z]', '', 'g')));
  v_holder uuid;
  v_existing uuid;
  v_action text := 'reply';
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'cemetery_forbidden: inbound messages are accepted from verified webhooks only' using errcode = '42501';
  end if;
  if not exists (select 1 from public.organizations where id = p_org_id and cemetery_enabled) then
    raise exception 'cemetery_forbidden: the cemetery module is not enabled for this organisation' using errcode = '42501';
  end if;
  select id into v_existing from public.cemetery_messages where channel = p_channel and provider_message_id = p_provider_message_id;
  if found then
    return jsonb_build_object('message_id', v_existing, 'action', 'duplicate');
  end if;
  select id into v_holder from public.cemetery_purchasers
   where org_id = p_org_id and phone_e164 = p_address and archived_at is null
   order by created_at limit 1;
  insert into public.cemetery_conversations (org_id, channel, address, purchaser_id, last_inbound_at)
  values (p_org_id, p_channel, p_address, v_holder, now())
  on conflict (org_id, channel, address) do update
     set last_inbound_at = now(), last_message_at = now(),
         purchaser_id = coalesce(public.cemetery_conversations.purchaser_id, excluded.purchaser_id),
         state = case when public.cemetery_conversations.state = 'closed' then 'assistant' else public.cemetery_conversations.state end
  returning * into v_conv;
  insert into public.cemetery_messages (org_id, conversation_id, direction, channel, address, body, status, sender,
                                        provider_message_id, purchaser_id)
  values (p_org_id, v_conv.id, 'inbound', p_channel, p_address, left(coalesce(p_body, ''), 4096), 'received', 'customer',
          p_provider_message_id, v_conv.purchaser_id);

  if v_word in ('STOP', 'STOPALL', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT', 'OPTOUT') then
    insert into public.cemetery_channel_blocks (org_id, channel, address) values (p_org_id, p_channel, p_address)
    on conflict do nothing;
    update public.cemetery_messages set status = 'blocked', block_reason = 'Recipient sent STOP.'
     where org_id = p_org_id and channel = p_channel and address = p_address
       and (status = 'queued' or (status = 'sending' and coalesce(lease_until, '-infinity') < now()));
    if v_conv.purchaser_id is not null then
      insert into public.cemetery_consents (org_id, purchaser_id, channel, purpose, granted, source, evidence)
      select p_org_id, v_conv.purchaser_id, p_channel, purpose, false, 'opt_out_keyword', 'Inbound ' || v_word
        from unnest(array['reminders', 'remembrance', 'birthday', 'marketing', 'surveys']) as purpose
       where p_channel in ('sms', 'whatsapp');
    end if;
    v_action := 'stopped';
  elsif v_word in ('START', 'UNSTOP') and exists (
          select 1 from public.cemetery_channel_blocks where org_id = p_org_id and channel = p_channel and address = p_address) then
    delete from public.cemetery_channel_blocks where org_id = p_org_id and channel = p_channel and address = p_address;
    v_action := 'started';
  elsif v_conv.state = 'handover' then
    v_action := 'staff';
  end if;
  return jsonb_build_object('conversation_id', v_conv.id, 'action', v_action, 'state', v_conv.state, 'language', v_conv.language,
                            'purchaser_id', v_conv.purchaser_id);
end;
$$;

-- Hand a conversation to staff, give it back to the assistant, close it, or set its language (manager+ / service).
create or replace function public.cemetery_set_conversation(
  p_conversation_id uuid, p_state text default null, p_assigned_to uuid default null, p_language text default null
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_c public.cemetery_conversations%rowtype;
begin
  select * into v_c from public.cemetery_conversations where id = p_conversation_id for update;
  if not found then
    raise exception 'cemetery_conversation_not_found' using errcode = 'P0002';
  end if;
  perform public.cemetery_require_role(v_c.org_id, 'manager');
  if p_state is not null and p_state not in ('assistant', 'handover', 'closed') then
    raise exception 'cemetery_invalid_conversation_state: unknown state' using errcode = '22023';
  end if;
  if p_language is not null and p_language not in ('en', 'zu') then
    raise exception 'cemetery_invalid_language: English or isiZulu' using errcode = '22023';
  end if;
  if p_assigned_to is not null and not exists (
       select 1 from public.organization_members where org_id = v_c.org_id and user_id = p_assigned_to and status = 'active') then
    raise exception 'cemetery_assignee_not_member: conversations can only be assigned to staff of this organisation' using errcode = '22023';
  end if;
  update public.cemetery_conversations
     set state = coalesce(p_state, state), assigned_to = coalesce(p_assigned_to, assigned_to), language = coalesce(p_language, language)
   where id = v_c.id;
end;
$$;

-- Messages are immutable apart from delivery state (functions above).
create or replace function public.cemetery_messages_guard()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if TG_OP = 'DELETE' then
    raise exception 'cemetery_message_immutable: message history is never deleted' using errcode = '22023';
  end if;
  if (new.body, new.address, new.channel, new.direction, new.org_id, new.purpose, new.conversation_id, new.created_at)
     is distinct from (old.body, old.address, old.channel, old.direction, old.org_id, old.purpose, old.conversation_id, old.created_at) then
    raise exception 'cemetery_message_immutable: message history cannot be edited' using errcode = '22023';
  end if;
  return new;
end;
$$;

create trigger cemetery_messages_guard before update or delete on public.cemetery_messages
  for each row execute function public.cemetery_messages_guard();

-- ---------------------------------------------------------------------------------------------------------------
-- Audit, RLS, privileges
-- ---------------------------------------------------------------------------------------------------------------

create trigger cemetery_messaging_settings_audit_trigger after insert or update on public.cemetery_messaging_settings
  for each row execute function public.cemetery_audit_trigger('id', 'sms_provider', 'whatsapp_provider', 'whatsapp_phone_number_id', 'quiet_hours_start', 'quiet_hours_end', 'assistant_enabled');
create trigger cemetery_message_templates_audit_trigger after insert or update on public.cemetery_message_templates
  for each row execute function public.cemetery_audit_trigger('id', 'key', 'channel', 'language', 'purpose', 'active');
create trigger cemetery_channel_blocks_audit_trigger after insert or delete on public.cemetery_channel_blocks
  for each row execute function public.cemetery_audit_trigger('id', 'channel', 'reason');
create trigger cemetery_conversations_audit_trigger after update on public.cemetery_conversations
  for each row execute function public.cemetery_audit_trigger('id', 'state', 'assigned_to', 'language');

do $$
declare
  t text;
begin
  foreach t in array array['cemetery_messaging_settings', 'cemetery_message_templates', 'cemetery_channel_blocks',
                           'cemetery_conversations', 'cemetery_messages'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('create policy %I on public.%I for select to authenticated using (org_id in (select public.cemetery_org_ids(''accountant'')))',
                   t || '_select_accountant_plus', t);
    execute format('revoke all on public.%I from authenticated, anon', t);
    execute format('grant select on public.%I to authenticated', t);
    execute format('grant all on public.%I to service_role', t);
  end loop;
  foreach t in array array['cemetery_messaging_settings', 'cemetery_message_templates'] loop
    execute format('create policy %I on public.%I for insert to authenticated with check (org_id in (select public.cemetery_org_ids(''manager'')))',
                   t || '_insert_manager_plus', t);
    execute format('create policy %I on public.%I for update to authenticated using (org_id in (select public.cemetery_org_ids(''manager''))) with check (org_id in (select public.cemetery_org_ids(''manager'')))',
                   t || '_update_manager_plus', t);
    execute format('grant insert, update on public.%I to authenticated', t);
  end loop;
end $$;

revoke all on function public.cemetery_after_quiet_hours(uuid, timestamptz) from public, anon, authenticated;
do $$
declare
  f text;
begin
  foreach f in array array[
    'public.cemetery_enqueue_message(uuid, text, text, text, text, uuid, uuid, text, timestamptz, uuid, text, text)',
    'public.cemetery_set_conversation(uuid, text, uuid, text)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated, service_role', f);
  end loop;
  foreach f in array array[
    'public.cemetery_claim_outbox(integer)',
    'public.cemetery_record_send_result(uuid, boolean, text, text, text)',
    'public.cemetery_record_inbound(uuid, text, text, text, text)'] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end $$;
