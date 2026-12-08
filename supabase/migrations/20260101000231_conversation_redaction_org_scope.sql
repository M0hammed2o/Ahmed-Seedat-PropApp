-- 231: conversation redaction (228) is scoped to the organisation that holds the conversation.
--
-- Defect found 2026-11-24 in the 228 audit (red: supabase/tests/conversation_privacy_scope_231.test.sql, checks
-- 2, 3 and 5): redact_tenant_conversations matched whatsapp_messages on phone number ALONE. One organisation's
-- retention period -- or an account deletion linked to one organisation -- therefore also redacted ANOTHER
-- organisation's WhatsApp log rows for the same number (a person renting from two landlords, a family's shared
-- phone, a recycled number). Each organisation's records are its own; only its own setting, or a deletion of a
-- person linked to it, may change them.
--
-- Now: rows are matched on (org_id, number) pairs taken from the given tenants' own conversations. A person
-- linked in several organisations is still redacted in every one of them (anonymise_deleted_account_conversations
-- passes all of their tenant records). Signature, grants (service role only) and return shape are unchanged.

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
begin
  update public.tenant_conversation_messages m
     set body = p_marker, media = null, error = null
    from public.tenant_conversations c
   where c.id = m.conversation_id and c.org_id = m.org_id and c.tenant_id = any(p_tenant_ids)
     and m.created_at < p_before and m.body is distinct from p_marker;
  get diagnostics v_msgs = row_count;
  -- WhatsApp log rows to/from those numbers IN THE SAME ORGANISATION as the conversation, except messages still
  -- being delivered (outbox). Numbers are compared without the leading '+' (either form may be stored).
  with pairs as (
    select distinct c.org_id, ltrim(c.phone_e164, '+') as phone
      from public.tenant_conversations c
     where c.tenant_id = any(p_tenant_ids) and c.phone_e164 is not null and c.phone_e164 <> '+10000000000'
  )
  update public.whatsapp_messages w
     set body = null, payload = null,
         to_number = case when ltrim(w.to_number, '+') = p.phone then 'redacted' else w.to_number end,
         from_number = case when ltrim(w.from_number, '+') = p.phone then 'redacted' else w.from_number end
    from pairs p
   where w.org_id = p.org_id
     and (ltrim(w.to_number, '+') = p.phone or ltrim(w.from_number, '+') = p.phone)
     and w.created_at < p_before
     and w.status <> 'queued';
  get diagnostics v_wa = row_count;
  perform set_config('proplyst.privacy_redaction', 'on', true);
  update public.tenant_consent_events
     set evidence = '[redacted]'
   where tenant_id = any(p_tenant_ids) and created_at < p_before and evidence is not null and evidence is distinct from '[redacted]';
  get diagnostics v_consent = row_count;
  perform set_config('proplyst.privacy_redaction', '', true);
  return jsonb_build_object('messages', v_msgs, 'whatsapp', v_wa, 'consent_evidence', v_consent, 'conversations', v_convs);
end;
$$;

revoke all on function public.redact_tenant_conversations(uuid[], timestamptz, text) from public, anon, authenticated;
