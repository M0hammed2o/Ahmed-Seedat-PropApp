-- ROLLBACK of migration 201 (holder portal + mock payments). NOT a migration: run with psql together with redeploying
-- app code that does not use it. Opens its own transaction and stops at the first error. REFUSES once a holder has
-- signed in or a test payment exists (the audit trail would point at deleted rows).

\set ON_ERROR_STOP on
begin;

do $$
begin
  if exists (select 1 from public.cemetery_portal_sessions) or exists (select 1 from public.cemetery_portal_mock_payments) then
    raise exception 'Rollback refused: portal sessions or test payments exist. Switch the portal off instead (portal_enabled = false).';
  end if;
end $$;

drop function if exists public.cemetery_portal_revoke_sessions(uuid);
drop function if exists public.cemetery_portal_mock_pay(text, text, uuid, text);
drop function if exists public.cemetery_portal_overview(text, text);
drop function if exists public.cemetery_portal_logout(text, text);
drop function if exists public.cemetery_portal_session(text, text);
drop function if exists public.cemetery_portal_verify(text, uuid, text);
drop function if exists public.cemetery_portal_start(text, text, text, text);
drop function if exists public.cemetery_portal_settings(text);
drop table if exists public.cemetery_portal_mock_payments;
drop table if exists public.cemetery_portal_sessions;
drop table if exists public.cemetery_portal_challenges;

commit;
