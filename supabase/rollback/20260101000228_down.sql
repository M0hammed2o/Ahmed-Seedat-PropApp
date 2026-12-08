-- Rollback for 20260101000228_conversation_privacy_retention.sql. Drops the functions and the
-- retention setting and restores the strict consent-event immutability. Redactions already applied
-- are NOT undone (the content no longer exists) -- that is intended.

begin;

drop function if exists public.apply_conversation_retention();
drop function if exists public.anonymise_deleted_account_conversations(uuid);
drop function if exists public.redact_tenant_conversations(uuid[], timestamptz, text);
alter table public.tenant_messaging_settings drop column if exists conversation_retention_days;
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

delete from supabase_migrations.schema_migrations where version = '20260101000228';

commit;
