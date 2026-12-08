-- ROLLBACK of migration 193 (cemetery ledger). NOT a migration: run with psql together with redeploying app code that
-- does not use the ledger. Opens its own transaction and stops at the first error.
--
-- REFUSES once any invoice or payment exists: they are financial records and must be kept. Use the module flag to
-- hide the screens instead.

\set ON_ERROR_STOP on
begin;

do $$
declare
  v_invoices bigint;
  v_payments bigint;
begin
  select count(*) into v_invoices from public.cemetery_invoices;
  select count(*) into v_payments from public.cemetery_ledger_payments;
  if v_invoices > 0 or v_payments > 0 then
    raise exception 'Rollback refused: % invoices and % payments exist (financial records). Keep 193 in place.',
      v_invoices, v_payments;
  end if;
end $$;

drop function if exists public.cemetery_set_credit_fee_clearance(uuid, boolean, text);
drop function if exists public.cemetery_statement(uuid, date, date);
drop function if exists public.cemetery_run_maintenance_billing(uuid, date);
drop function if exists public.cemetery_set_maintenance_plan_status(uuid, text);
drop function if exists public.cemetery_create_maintenance_plan(uuid, text, numeric, text, date, uuid, public.cemetery_tax_treatment, date);
drop function if exists public.cemetery_create_payment_plan(uuid, numeric, integer, text, date, numeric);
drop function if exists public.cemetery_allocate_payment(uuid, uuid, numeric);
drop function if exists public.cemetery_record_ledger_payment(uuid, numeric, date, public.payment_method, text, text, text, jsonb, text, text, uuid);
drop function if exists public.cemetery_allocate_internal(public.cemetery_ledger_payments, uuid, numeric);
drop function if exists public.cemetery_credit_invoice(uuid, numeric, text, text);
drop function if exists public.cemetery_void_invoice(uuid, text);
drop function if exists public.cemetery_invoice_manual(uuid, jsonb, text, date, date, uuid, text);
drop function if exists public.cemetery_invoice_from_quote(uuid, uuid, jsonb, date, date, uuid, text, text);
drop function if exists public.cemetery_price_manual_line(uuid, numeric, text);
drop function if exists public.cemetery_insert_invoice(uuid, text, uuid, uuid, uuid, uuid, uuid, date, text, uuid, date, date, text, text, text, jsonb);

drop view if exists public.cemetery_payment_balances;
drop view if exists public.cemetery_invoice_balances;
drop table if exists public.cemetery_billing_runs;
drop table if exists public.cemetery_plan_schedule;
drop table if exists public.cemetery_payment_plans;
drop table if exists public.cemetery_payment_allocations;
drop table if exists public.cemetery_ledger_payments;
drop table if exists public.cemetery_invoice_lines;
alter table if exists public.cemetery_invoices drop constraint if exists cemetery_invoices_plan_fk;
drop table if exists public.cemetery_invoices;
drop table if exists public.cemetery_maintenance_plans;
drop function if exists public.cemetery_ledger_immutable();
drop table if exists public.cemetery_numbering;
drop function if exists public.cemetery_require_role(uuid, public.organization_member_role);
drop function if exists public.cemetery_next_number(uuid, text);

drop trigger if exists cemetery_pricing_settings_audit_trigger on public.cemetery_pricing_settings;
create trigger cemetery_pricing_settings_audit_trigger after insert or update on public.cemetery_pricing_settings
  for each row execute function public.cemetery_audit_trigger('id', 'org_id', 'vat_registered', 'vat_rate', 'prices_include_vat');
alter table public.cemetery_pricing_settings
  drop constraint if exists cemetery_pricing_credit_fees_recorded,
  drop column if exists default_payment_terms_days,
  drop column if exists credit_fees_cleared_at,
  drop column if exists credit_fees_cleared_by,
  drop column if exists credit_fees_reference,
  drop column if exists credit_fees_cleared;
grant insert, update on public.cemetery_pricing_settings to authenticated;

commit;
