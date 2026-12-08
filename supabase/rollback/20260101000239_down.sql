-- Rollback for 20260101000239_accounting_cutover.sql.
-- Refuses while any cutover was posted (even if later reversed: its voided opening invoices and
-- reversal journals are permanent history that references these tables) or any opening-balance
-- invoice exists. The two trust_ledger_entry_type values ('opening_balance', 'opening_reversal')
-- cannot be removed from the enum; they stay unused and harmless. Accounts 2200/2300/3900, if a
-- posting created them, stay in the chart of accounts.
begin;
do $$
begin
  if exists (select 1 from public.accounting_cutovers where status in ('posted', 'reversed'))
     or exists (select 1 from public.invoices where source = 'opening_balance') then
    raise exception 'rollback refused: posted cutovers or opening-balance invoices exist';
  end if;
end $$;

drop function if exists public.reverse_opening_credit_application(uuid, text);
drop function if exists public.apply_opening_credit(uuid, uuid, numeric, date);
drop function if exists public.reverse_accounting_cutover(uuid, text);
drop function if exists public.post_accounting_cutover(uuid);
drop function if exists public.cancel_accounting_cutover(uuid);
drop function if exists public.reopen_accounting_cutover(uuid);
drop function if exists public.approve_accounting_cutover(uuid, text);
drop function if exists public.accounting_cutover_preview(uuid);
drop function if exists public.set_accounting_cutover_lines(uuid, jsonb);
drop function if exists public.create_accounting_cutover(uuid, date, text, text, text, uuid);
drop function if exists public.cutover_lines_hash(uuid);
drop function if exists public.ensure_cutover_accounts(uuid);
drop trigger if exists guard_opening_credit_payments_trigger on public.invoice_payments;
drop trigger if exists guard_opening_balance_invoices_trigger on public.invoices;
drop function if exists public.guard_opening_credit_payments();
drop function if exists public.guard_opening_balance_invoices();
drop index if exists public.invoice_payments_cutover_line_idx;
alter table public.invoice_payments drop column if exists cutover_line_id;
drop table if exists public.accounting_cutover_lines;
drop table if exists public.accounting_cutovers;
drop function if exists public.caller_can_manage_accounting_cutover(uuid);
alter table public.invoices drop constraint invoices_source_check;
alter table public.invoices add constraint invoices_source_check check (source in ('rent_schedule', 'manual'));
delete from supabase_migrations.schema_migrations where version = '20260101000239';
commit;
