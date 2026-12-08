-- Rollback for 20260101000231_conversation_redaction_org_scope.sql: restores the 228 definition (phone-only match).
begin;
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
revoke all on function public.redact_tenant_conversations(uuid[], timestamptz, text) from public, anon, authenticated;
delete from supabase_migrations.schema_migrations where version = '20260101000231';
commit;
