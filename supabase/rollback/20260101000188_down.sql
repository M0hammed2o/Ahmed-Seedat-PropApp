-- ROLLBACK of migration 188 (billing event processing state). NOT a migration: run by hand, as one transaction
-- (psql -1 -v ON_ERROR_STOP=1 -f ...), together with redeploying the pre-188 lib/billing.ts (the 188 code calls the
-- functions dropped here). Re-opens TD-80 (a failed webhook is answered "already processed" on retry).
--
-- Data: rows received but never processed (processed_at null) must be dealt with first -- the pre-188 schema cannot
-- represent them. This script refuses while any exist; reprocess or review them, then re-run.

do $$
declare
  v_unprocessed bigint;
begin
  select count(*) into v_unprocessed from public.billing_events where processed_at is null;
  if v_unprocessed > 0 then
    raise exception 'Rollback refused: % billing_events rows were received but never processed. Review them first.', v_unprocessed;
  end if;
end $$;

drop function if exists public.claim_billing_event(uuid, text, text, public.billing_event_type, jsonb);
drop function if exists public.complete_billing_event(text, text);
drop function if exists public.fail_billing_event(text, text, text);

drop index if exists public.subscription_payments_provider_event_id_key;
alter table public.subscription_payments drop column if exists provider_event_id;

alter table public.billing_events
  drop column if exists received_at,
  drop column if exists processing_started_at,
  drop column if exists processing_attempts,
  drop column if exists last_error_code;

alter table public.billing_events alter column processed_at set default now();
alter table public.billing_events alter column processed_at set not null;
