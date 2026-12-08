-- Rent-invoice integrity (TD-79 in part, Cemetery V2 audit findings 5 and 6; Phase 0 approved 2026-11-01).
--
-- 1. Voiding left the books wrong. void_invoice() (migration 158) only stamped voided_at: the invoice's income
--    journal (Dr 1100 Accounts receivable / Cr 4000 Rent income) stayed posted, so the tax pack, owner statements and
--    every journal-based report still counted the voided income; and the rent schedule stayed 'invoiced', so the
--    obligation could never be re-invoiced correctly. Now the void, the reversing journal entry and the schedule reset
--    are one transaction: the void posts the mirror-image entry through the existing reverse_journal_entry() (so the
--    original is marked reversed_by_entry_id, exactly like a manual reversal), and a rent-schedule invoice's schedule
--    goes back to 'pending'.
--
-- 2. Two concurrent "Issue invoice" requests could both invoice the same rent schedule. invoice_rent_schedule() read
--    the schedule without a lock, so both saw 'pending' and both posted an invoice and an income journal. Now the
--    schedule row is locked (FOR UPDATE) before the status check, so the second request waits, re-reads 'invoiced'
--    and is refused; and a partial unique index makes a second active rent-schedule invoice for the same lease and
--    due date impossible from ANY path (service role and seeders included). Production had zero such duplicates on
--    2026-11-01, so the index builds without touching data.
--
-- Existing data: nothing is rewritten. Production had no voided invoices on 2026-11-01, so there is no historical void
-- without a reversal to correct. Journal rows stay append-only (reversals are new rows).
--
-- Rollback: supabase/rollback/20260101000187_down.sql (restores the 158/038 function bodies and drops the index).

create unique index invoices_one_active_rent_invoice
  on public.invoices (lease_id, period)
  where source = 'rent_schedule' and voided_at is null;

comment on index public.invoices_one_active_rent_invoice is
  'A rent schedule (lease_id, due_date) has at most one active (not voided) invoice. Migration 187.';

create or replace function public.invoice_rent_schedule(p_rent_schedule_id uuid)
returns uuid
language plpgsql
set search_path = public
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

  -- Lock, then re-read: a concurrent request for the same schedule waits here and then sees the status the first
  -- request committed ('invoiced'), instead of both seeing 'pending'.
  select * into v_schedule from public.rent_schedules where id = p_rent_schedule_id for update;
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

create or replace function public.void_invoice(p_invoice_id uuid, p_reason text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_invoice public.invoices%rowtype;
  v_has_active_payments boolean;
  v_schedule_id uuid;
  v_entry_id uuid;
  v_reversal_id uuid;
  v_schedule_reset boolean := false;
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

  if v_invoice.source = 'rent_schedule' then
    -- rent_schedules is unique on (lease_id, due_date); invoice_rent_schedule() copies due_date into period.
    select id into v_schedule_id from public.rent_schedules
     where lease_id = v_invoice.lease_id and due_date = v_invoice.period
     for update;
  end if;

  -- The invoice's open income journal: a rent-schedule invoice's entry is keyed by its schedule
  -- (invoice_rent_schedule), a manual invoice's by the invoice itself (issue_manual_invoice). An invoice may have none
  -- (a draft manual invoice is never posted; some imported rows were never posted) -- then there is nothing to reverse.
  select je.id into v_entry_id
    from public.journal_entries je
   where je.org_id = v_invoice.org_id
     and je.source_type = 'rent_invoice'
     and not je.is_reversal
     and je.reversed_by_entry_id is null
     and je.source_id = coalesce(v_schedule_id, p_invoice_id)
   order by je.posted_at desc
   limit 1;

  update public.invoices
  set voided_at = now(), voided_by_user_id = auth.uid(), void_reason = p_reason
  where id = p_invoice_id;

  if v_entry_id is not null then
    v_reversal_id := public.reverse_journal_entry(
      v_entry_id,
      (now() at time zone 'Africa/Johannesburg')::date,
      'Void of invoice ' || v_invoice.invoice_number || ': ' || p_reason
    );
  end if;

  if v_schedule_id is not null then
    update public.rent_schedules set status = 'pending'
     where id = v_schedule_id and status in ('invoiced', 'overdue');
    v_schedule_reset := found;
  end if;

  perform public.write_lifecycle_audit_event(
    v_invoice.org_id, 'user', auth.uid(), 'invoice.voided', 'invoices', p_invoice_id,
    jsonb_build_object(
      'reason', p_reason,
      'previousStatus', v_invoice.status,
      'journalReversalEntryId', v_reversal_id,
      'rentScheduleReopened', v_schedule_reset
    )
  );
end;
$$;

comment on function public.void_invoice(uuid, text) is
  'Voids an invoice with no active payments: stamps voided_at, posts the reversing journal entry for its open income '
  'journal (if any) and returns a rent-schedule invoice''s schedule to pending, in one transaction. Migration 187.';
