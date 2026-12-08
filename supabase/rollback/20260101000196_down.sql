-- ROLLBACK of migration 196 (bank reconciliation). NOT a migration: run with psql together with redeploying app code
-- that does not use it. Opens its own transaction and stops at the first error.
--
-- REFUSES while any statement has been imported (bank lines are financial records, matched or not).

\set ON_ERROR_STOP on
begin;

do $$
declare
  v_matched bigint;
begin
  select (select count(*) from public.cemetery_bank_transactions) + (select count(*) from public.cemetery_bank_imports)
    into v_matched;
  if v_matched > 0 then
    raise exception 'Rollback refused: % imported statement rows exist. Keep 196 in place.', v_matched;
  end if;
end $$;

drop function if exists public.cemetery_ignore_bank_transaction(uuid, text);
drop function if exists public.cemetery_confirm_bank_match(uuid, uuid, jsonb);
drop function if exists public.cemetery_import_bank_statement(uuid, text, text, text, jsonb, uuid);
drop function if exists public.cemetery_suggest_bank_match(uuid);

drop trigger if exists cemetery_ledger_payment_evidence_guard on public.cemetery_ledger_payments;
drop function if exists public.cemetery_ledger_payment_evidence_guard();
drop index if exists public.cemetery_ledger_payments_one_per_bank_tx;
alter table public.cemetery_ledger_payments drop constraint if exists cemetery_ledger_payments_bank_tx_fk;
drop table if exists public.cemetery_bank_transactions;
drop function if exists public.cemetery_bank_tx_guard();
drop table if exists public.cemetery_bank_imports;
drop table if exists public.cemetery_bank_accounts;

commit;
