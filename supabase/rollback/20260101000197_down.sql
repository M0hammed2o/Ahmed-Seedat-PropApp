-- ROLLBACK of migration 197 (cemetery messaging). NOT a migration: run with psql together with redeploying app code
-- that does not use it. Opens its own transaction and stops at the first error.
--
-- REFUSES once any message exists (communication history) or any STOP block is recorded (opt-outs must be kept).

\set ON_ERROR_STOP on
begin;

do $$
declare
  v_messages bigint;
  v_blocks bigint;
begin
  select count(*) into v_messages from public.cemetery_messages;
  select count(*) into v_blocks from public.cemetery_channel_blocks;
  if v_messages > 0 or v_blocks > 0 then
    raise exception 'Rollback refused: % messages and % STOP blocks exist. Keep 197 in place.', v_messages, v_blocks;
  end if;
end $$;

drop function if exists public.cemetery_set_conversation(uuid, text, uuid, text);
drop function if exists public.cemetery_record_inbound(uuid, text, text, text, text);
drop function if exists public.cemetery_record_send_result(uuid, boolean, text, text, text);
drop function if exists public.cemetery_claim_outbox(integer);
drop function if exists public.cemetery_enqueue_message(uuid, text, text, text, text, uuid, uuid, text, timestamptz, uuid, text, text);
drop function if exists public.cemetery_after_quiet_hours(uuid, timestamptz);

drop table if exists public.cemetery_messages;
drop function if exists public.cemetery_messages_guard();
drop table if exists public.cemetery_conversations;
drop table if exists public.cemetery_channel_blocks;
drop table if exists public.cemetery_message_templates;
drop table if exists public.cemetery_messaging_settings;

commit;
