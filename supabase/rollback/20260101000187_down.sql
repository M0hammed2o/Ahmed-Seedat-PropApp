-- ROLLBACK of migration 187 (invoice void reversal and rent-invoice lock). NOT a migration: run by hand, as one
-- transaction (psql -1 -v ON_ERROR_STOP=1 -f ...). Restores the pre-187 bodies of invoice_rent_schedule() (migration
-- 038) and void_invoice() (migration 158) verbatim, and drops the unique index. Re-opens TD-79's void and duplicate
-- defects.
--
-- Data: reversing journal entries and schedule resets already made by 187-style voids stay (journal rows are
-- append-only and correct); rolling back only changes what FUTURE voids and invoice requests do.

drop index if exists public.invoices_one_active_rent_invoice;

-- invoice_rent_schedule(), verbatim from supabase/migrations/20260101000038_accounting_posting_operations.sql
create or replace function public.invoice_rent_schedule(p_rent_schedule_id uuid)
returns uuid
language plpgsql
as $$
declare
  v_schedule public.rent_schedules%rowtype;
  v_lease public.leases%rowtype;
  v_property_id uuid;
  v_tenant_id uuid;
  v_ar_account_id uuid;
  v_income_account_id uuid;
  v_journal_entry_id uuid;
  v_invoice_id uuid;
begin
  select * into v_schedule from public.rent_schedules where id = p_rent_schedule_id;
  if not found then
    raise exception 'Rent schedule not found';
  end if;
  if not public.has_org_role(v_schedule.org_id, 'accountant') then
    raise exception 'Caller does not have accountant+ rights in this organization';
  end if;
  if v_schedule.status <> 'pending' then
    raise exception 'Rent schedule % is not pending (current status: %)', p_rent_schedule_id, v_schedule.status;
  end if;

  select * into v_lease from public.leases where id = v_schedule.lease_id;
  select property_id into v_property_id from public.units where id = v_lease.unit_id;
  select tenant_id into v_tenant_id from public.lease_tenants where lease_id = v_lease.id and is_primary limit 1;

  select id into v_ar_account_id from public.chart_of_accounts where org_id = v_schedule.org_id and code = '1100';
  select id into v_income_account_id from public.chart_of_accounts where org_id = v_schedule.org_id and code = '4000';

  v_journal_entry_id := public.post_journal_entry(
    v_schedule.org_id,
    v_schedule.due_date,
    'Rent invoice',
    'rent_invoice',
    p_rent_schedule_id,
    jsonb_build_array(
      jsonb_build_object('account_id', v_ar_account_id, 'debit', v_schedule.amount, 'property_id', v_property_id, 'tenant_id', v_tenant_id),
      jsonb_build_object('account_id', v_income_account_id, 'credit', v_schedule.amount, 'property_id', v_property_id, 'tenant_id', v_tenant_id)
    )
  );

  insert into public.invoices (org_id, lease_id, tenant_id, period, amount, status, issued_at)
  values (v_schedule.org_id, v_lease.id, v_tenant_id, v_schedule.due_date, v_schedule.amount, 'issued', now())
  returning id into v_invoice_id;

  update public.rent_schedules set status = 'invoiced' where id = p_rent_schedule_id;

  return v_invoice_id;
end;
$$;

-- 187 added 'set search_path = public' to invoice_rent_schedule(); the pre-187 function had no SET clause.
alter function public.invoice_rent_schedule(uuid) reset search_path;

-- void_invoice(), verbatim from supabase/migrations/20260101000158_unified_invoice_payment_ledger.sql
create or replace function public.void_invoice(p_invoice_id uuid, p_reason text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_invoice public.invoices%rowtype;
  v_has_active_payments boolean;
begin
  if p_reason is null or char_length(trim(p_reason)) = 0 then
    raise exception 'A void reason is required';
  end if;

  select * into v_invoice from public.invoices where id = p_invoice_id for update;
  if not found then
    raise exception 'Invoice not found';
  end if;
  if not public.has_org_role(v_invoice.org_id, 'accountant') then
    raise exception 'Caller does not have accountant+ rights in this organization';
  end if;
  if v_invoice.voided_at is not null then
    raise exception 'Invoice is already void';
  end if;

  select exists(
    select 1 from public.invoice_payments where invoice_id = p_invoice_id and reversed_at is null
  ) into v_has_active_payments;
  if v_has_active_payments then
    raise exception 'Cannot void an invoice with active payments -- reverse them first';
  end if;

  update public.invoices
  set voided_at = now(), voided_by_user_id = auth.uid(), void_reason = p_reason
  where id = p_invoice_id;

  perform public.write_lifecycle_audit_event(
    v_invoice.org_id, 'user', auth.uid(), 'invoice.voided', 'invoices', p_invoice_id,
    jsonb_build_object('reason', p_reason, 'previousStatus', v_invoice.status)
  );
end;
$$;

comment on function public.void_invoice(uuid, text) is null;
