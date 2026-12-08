-- PayFast webhook reliability (TD-80, Cemetery V2 audit finding 4; Phase 0 approved 2026-11-01).
--
-- The defect: processBillingWebhookEvent() inserted the billing_events row FIRST and used its unique key as the
-- "already processed" signal. If anything after the insert failed (a database error, an amount mismatch, a crash),
-- the gateway's retry hit the unique key and was answered "already processed" -- the payment, renewal or failure
-- notice was lost for good, with nothing recording that it had never been applied.
--
-- The fix separates RECEIVED from PROCESSED:
--   * processed_at is now null until processing succeeds (existing rows keep their value: they are processed);
--   * claim_billing_event() records the delivery and claims it for processing in one statement. A redelivery of an
--     event that never finished is claimed again (and reprocessed); one that finished is 'already_processed'; one
--     being processed right now by another request is 'in_progress' (the caller answers with a retryable error, so
--     two concurrent deliveries can never both apply it). A claim older than 5 minutes is treated as abandoned;
--   * complete_billing_event() marks success; fail_billing_event() releases the claim and records a short error code
--     (billing_events is readable by the organisation's members, so no internal detail is stored here -- the full
--     error goes to app_error_events, service-role only);
--   * subscription_payments.provider_event_id (unique when set) ties a payment row to the gateway event that created
--     or settled it, so reprocessing an event reuses that row instead of recording the same charge twice.
--
-- Existing data: no row is rewritten. New nullable columns read null on existing rows (processing_attempts reads 0).
-- Rollback: supabase/rollback/20260101000188_down.sql.

alter table public.billing_events
  alter column processed_at drop not null,
  alter column processed_at drop default;

alter table public.billing_events
  add column received_at timestamptz,
  add column processing_started_at timestamptz,
  add column processing_attempts integer not null default 0 check (processing_attempts >= 0),
  add column last_error_code text check (last_error_code is null or length(last_error_code) <= 100);

alter table public.billing_events alter column received_at set default now();

comment on column public.billing_events.processed_at is
  'When processing SUCCEEDED. Null = received but not (yet) applied: a redelivery reprocesses it. Migration 188.';
comment on column public.billing_events.last_error_code is
  'Short code of the most recent failed processing attempt (no internal detail; readable by org members).';

alter table public.subscription_payments add column provider_event_id text;
create unique index subscription_payments_provider_event_id_key
  on public.subscription_payments (provider_event_id)
  where provider_event_id is not null;
comment on column public.subscription_payments.provider_event_id is
  'Gateway event that created or settled this payment row; makes reprocessing a redelivered event idempotent. Migration 188.';

create or replace function public.claim_billing_event(
  p_org_id uuid,
  p_provider_name text,
  p_provider_event_id text,
  p_event_type public.billing_event_type,
  p_payload jsonb
)
returns text
language plpgsql
set search_path = public
as $$
declare
  v_id uuid;
  v_processed_at timestamptz;
begin
  insert into public.billing_events (org_id, provider_name, provider_event_id, event_type, payload,
                                     processing_started_at, processing_attempts)
  values (p_org_id, p_provider_name, p_provider_event_id, p_event_type, coalesce(p_payload, '{}'::jsonb), now(), 1)
  on conflict (provider_name, provider_event_id) do nothing
  returning id into v_id;
  if v_id is not null then
    return 'claimed';
  end if;

  update public.billing_events
     set processing_started_at = now(), processing_attempts = processing_attempts + 1
   where provider_name = p_provider_name
     and provider_event_id = p_provider_event_id
     and processed_at is null
     and (processing_started_at is null or processing_started_at < now() - interval '5 minutes')
  returning id into v_id;
  if v_id is not null then
    return 'claimed';
  end if;

  select processed_at into v_processed_at
    from public.billing_events
   where provider_name = p_provider_name and provider_event_id = p_provider_event_id;
  return case when v_processed_at is not null then 'already_processed' else 'in_progress' end;
end;
$$;

create or replace function public.complete_billing_event(p_provider_name text, p_provider_event_id text)
returns boolean
language sql
set search_path = public
as $$
  update public.billing_events
     set processed_at = now(), processing_started_at = null, last_error_code = null
   where provider_name = p_provider_name and provider_event_id = p_provider_event_id and processed_at is null
  returning true;
$$;

create or replace function public.fail_billing_event(p_provider_name text, p_provider_event_id text, p_error_code text)
returns boolean
language sql
set search_path = public
as $$
  update public.billing_events
     set processing_started_at = null, last_error_code = left(coalesce(p_error_code, 'processing_error'), 100)
   where provider_name = p_provider_name and provider_event_id = p_provider_event_id and processed_at is null
  returning true;
$$;

revoke all on function public.claim_billing_event(uuid, text, text, public.billing_event_type, jsonb) from public, anon, authenticated;
revoke all on function public.complete_billing_event(text, text) from public, anon, authenticated;
revoke all on function public.fail_billing_event(text, text, text) from public, anon, authenticated;
grant execute on function public.claim_billing_event(uuid, text, text, public.billing_event_type, jsonb) to service_role;
grant execute on function public.complete_billing_event(text, text) to service_role;
grant execute on function public.fail_billing_event(text, text, text) to service_role;
