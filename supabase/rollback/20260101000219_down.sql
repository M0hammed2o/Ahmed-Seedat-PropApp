-- Rollback for 20260101000219_tenant_messaging_assistant.sql. Drops the assistant tables, which DELETES the tenant
-- conversation history, action history, STOP list and settings: export them first if they must be kept.
drop function if exists public.upsert_tenant_messaging_settings(uuid, jsonb);
drop function if exists public.assistant_action_decide(uuid, boolean);
drop function if exists public.tenant_conversation_record_staff_reply(uuid, text);
drop function if exists public.tenant_conversation_set_state(uuid, text);
drop function if exists public.tenant_conversation_for_staff(uuid);
drop table if exists public.assistant_actions;
drop table if exists public.tenant_conversation_messages;
drop table if exists public.tenant_conversations;
drop table if exists public.whatsapp_channel_blocks;
drop table if exists public.tenant_messaging_settings;
