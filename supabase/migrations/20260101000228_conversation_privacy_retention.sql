-- 228: TD-92 -- conversation data on account deletion, and an OPTIONAL retention period.
--
-- No legal retention period is invented here. What is implemented:
--  1. Account deletion (second step, same guard as 174): for every tenant record linked to the deleted
--     identity, the CONTENT of their WhatsApp conversations is redacted -- message bodies and media
--     references, the assistant's working context, the conversation phone number, and the bodies,
--     payloads and numbers of the matching whatsapp_messages. KEPT: that a message existed, its
--     direction, sender type, intent, status and time, and every linked record (maintenance tickets,
--     approvals, invoices, payments, leases, audit events) -- the landlord's business and financial
--     records are not altered. Consent events (STOP/START) are KEPT as proof an opt-out was honoured;
--     only their free-text evidence is redacted.
--  2. Retention: tenant_messaging_settings.conversation_retention_days, NULL by default (= keep, the
--     current behaviour). An organisation that sets a period (30-3650 days) gets message content older
--     than that redacted by the daily job, the same way. Nothing is deleted; metadata stays.
-- The tenants row itself (the lease party's name and contact details) is the landlord's record and is
-- not changed by a portal account deletion.

alter table public.tenant_messaging_settings
  add column conversation_retention_days integer
    check (conversation_retention_days is null or conversation_retention_days between 30 and 3650);

-- Consent events stay append-only, except a privacy redaction of the evidence text by the functions
-- below (session flag set only inside them; no other column may change).
create or replace function public.tenant_consent_events_immutable()
returns trigger
language plpgsql
as $$
begin
  if tg_op = 'DELETE' and pg_trigger_depth() > 1 then
    return old;
  end if;
  if tg_op = 'UPDATE' and current_setting('proplyst.privacy_redaction', true) = 'on'
     and (new.id, new.org_id, new.tenant_id, new.channel, new.event, new.source, new.consent_text_version, new.recorded_by, new.created_at)
         is not distinct from (old.id, old.org_id, old.tenant_id, old.channel, old.event, old.source, old.consent_text_version, old.recorded_by, old.created_at) then
    return new;
  end if;
  raise exception 'tenant_consent_events is append-only' using errcode = '42501';
end;
$$;

-- Redact one set of conversations (internal; service role only).
create or replace function public.redact_tenant_conversations(p_tenant_ids uuid[], p_before timestamptz, p_marker text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_msgs integer := 0;
  v_wa integer := 0;
  v_consent integer := 0;
  v_convs integer := 0;
  v_phones text[];
begin
  -- Numbers without the leading '+' (whatsapp_messages may store either form).
  select coalesce(array_agg(distinct ltrim(phone_e164, '+')), '{}') into v_phones
    from public.tenant_conversations where tenant_id = any(p_tenant_ids) and phone_e164 <> '+10000000000';
  update public.tenant_conversation_messages m
     set body = p_marker, media = null, error = null
    from public.tenant_conversations c
   where c.id = m.conversation_id and c.tenant_id = any(p_tenant_ids)
     and m.created_at < p_before and m.body is distinct from p_marker;
  get diagnostics v_msgs = row_count;
  -- WhatsApp log rows to/from those numbers, except messages still being delivered (outbox).
  update public.whatsapp_messages
     set body = null, payload = null,
         to_number = case when ltrim(to_number, '+') = any(v_phones) then 'redacted' else to_number end,
         from_number = case when ltrim(from_number, '+') = any(v_phones) then 'redacted' else from_number end
   where (ltrim(to_number, '+') = any(v_phones) or ltrim(from_number, '+') = any(v_phones))
     and created_at < p_before
     and status <> 'queued';
  get diagnostics v_wa = row_count;
  perform set_config('proplyst.privacy_redaction', 'on', true);
  update public.tenant_consent_events
     set evidence = case when evidence is null then null else '[redacted]' end
   where tenant_id = any(p_tenant_ids) and created_at < p_before and evidence is distinct from '[redacted]' and evidence is not null;
  get diagnostics v_consent = row_count;
  perform set_config('proplyst.privacy_redaction', '', true);
  return jsonb_build_object('messages', v_msgs, 'whatsapp', v_wa, 'consent_evidence', v_consent, 'conversations', v_convs);
end;
$$;

-- Account deletion, second step (same guard as purge_deleted_account_auth_pii, 174).
create or replace function public.anonymise_deleted_account_conversations(p_user_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, auth, pg_temp
as $$
declare
  v_anonymised boolean;
  v_tenants uuid[];
  v_result jsonb;
begin
  select (u.email like 'deleted-%@deleted.proplyst.invalid' and u.banned_until is not null)
    into v_anonymised from auth.users u where u.id = p_user_id;
  if v_anonymised is null then raise exception 'user_not_found' using errcode = 'P0002'; end if;
  if not v_anonymised then raise exception 'account_not_anonymised' using errcode = 'P0001'; end if;
  -- WhatsApp notifications addressed to the person themselves (staff or tenant).
  update public.whatsapp_messages set body = null, payload = null, to_number = 'redacted'
   where to_user_id = p_user_id and status <> 'queued';
  select coalesce(array_agg(id), '{}') into v_tenants from public.tenants where user_id = p_user_id;
  if cardinality(v_tenants) = 0 then
    return jsonb_build_object('tenants', 0);
  end if;
  v_result := public.redact_tenant_conversations(v_tenants, 'infinity', '[removed: account deleted]');
  update public.tenant_conversations
     set phone_e164 = '+10000000000', context = '{}'::jsonb, context_expires_at = null, state = 'closed'
   where tenant_id = any(v_tenants);
  return v_result || jsonb_build_object('tenants', cardinality(v_tenants));
end;
$$;

-- Optional retention (daily job). Organisations without a configured period are untouched.
create or replace function public.apply_conversation_retention()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  s record;
  v_tenants uuid[];
  v_total jsonb := '[]'::jsonb;
begin
  for s in select org_id, conversation_retention_days from public.tenant_messaging_settings
            where conversation_retention_days is not null loop
    select coalesce(array_agg(distinct tenant_id), '{}') into v_tenants
      from public.tenant_conversations where org_id = s.org_id;
    if cardinality(v_tenants) > 0 then
      v_total := v_total || jsonb_build_array(jsonb_build_object('org_id', s.org_id) ||
        public.redact_tenant_conversations(v_tenants, now() - make_interval(days => s.conversation_retention_days),
                                           '[removed: retention period]'));
    end if;
  end loop;
  return jsonb_build_object('organisations', jsonb_array_length(v_total), 'detail', v_total);
end;
$$;

revoke all on function public.redact_tenant_conversations(uuid[], timestamptz, text) from public, anon, authenticated;
revoke all on function public.anonymise_deleted_account_conversations(uuid) from public, anon, authenticated;
revoke all on function public.apply_conversation_retention() from public, anon, authenticated;
grant execute on function public.anonymise_deleted_account_conversations(uuid) to service_role;
grant execute on function public.apply_conversation_retention() to service_role;
