-- Rollback for 20260101000218_overdue_coowner_whatsapp_dedupe.sql.
-- Schedules already marked overdue stay overdue (that status is correct by recompute_rent_schedule_status()'s own
-- formula). Stale owner grants removed by the clean-up are not recreated: they were access the owner no longer had a
-- share to justify; each removal is recorded in audit_events as 'property_access.owner_revoked'.
drop index if exists public.whatsapp_messages_outbound_once_idx;
drop trigger if exists revoke_owner_access_on_unlink_trigger on public.owners;
drop trigger if exists revoke_owner_access_on_share_change_trigger on public.property_owners;
drop function if exists public.revoke_owner_access_on_unlink();
drop function if exists public.revoke_owner_access_on_share_change();
drop function if exists public.revoke_owner_property_access_if_unlinked(uuid, uuid);
drop function if exists public.mark_overdue_rent_schedules();
