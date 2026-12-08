-- Rollback for 20260101000223_municipal_reconciliation.sql.
--
-- DESTROYS municipal reconciliation data: accounts, statements (the originals stay in `documents`
-- and storage), payments, findings, decision logs, disputes and inbound-mail records. Export them
-- first if they matter:
--   copy (select * from public.municipal_statements) to ...; -- etc. for each table below.
-- Tenant credits already created from findings stay in utility_credits (only the link column goes).

begin;

drop function if exists public.municipal_dispute_transition(uuid, text, jsonb);
drop function if exists public.municipal_finding_allocate_tenant_credit(uuid, jsonb, text);
drop function if exists public.municipal_finding_decide(uuid, text, text);
drop function if exists public.municipal_statement_reject(uuid, text);
drop function if exists public.municipal_statement_confirm(uuid, text);
drop function if exists public.municipal_can_approve_money(uuid, uuid);
drop function if exists public.municipal_is_property_owner(uuid);

drop index if exists public.utility_credits_source_finding_lease_uidx;
alter table public.utility_credits drop column if exists source_finding_id;

drop table if exists public.municipal_inbound_messages;
drop table if exists public.municipal_dispute_events;
drop table if exists public.municipal_disputes;
drop table if exists public.municipal_finding_events;
drop table if exists public.municipal_findings;
drop table if exists public.municipal_reconciliation_runs;
drop table if exists public.municipal_account_payments;
drop table if exists public.municipal_statement_lines;
drop table if exists public.municipal_statements;
drop table if exists public.municipal_accounts;

drop function if exists public.protect_municipal_dispute();
drop function if exists public.protect_append_only_municipal_log();
drop function if exists public.protect_municipal_statement_lines();
drop function if exists public.protect_municipal_statement();
drop function if exists public.validate_municipal_row_scope();

delete from supabase_migrations.schema_migrations where version = '20260101000223';

commit;
