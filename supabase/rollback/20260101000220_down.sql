-- Rollback for 20260101000220_security_hardening.sql.
-- Restores the pre-220 function bodies, policies and EXECUTE grants exactly (captured from the p0
-- database at head 219 on 2026-11-22). WARNING: rolling back re-opens SEC-02..05.
begin;


drop policy if exists bills_select_org_member on public.bills;

drop policy if exists bills_write_agent_plus on public.bills;

drop policy if exists cash_receipts_update_accountant_plus on public.cash_receipts;

drop policy if exists invoice_payments_insert_issued_accountant_plus on public.invoice_payments;

drop policy if exists invoice_payments_select_org_member on public.invoice_payments;

drop policy if exists invoices_insert_accountant_plus on public.invoices;

drop policy if exists invoices_select_org_member on public.invoices;

drop policy if exists invoices_update_draft_accountant_plus on public.invoices;

drop policy if exists lease_tenants_select_org_member on public.lease_tenants;

drop policy if exists lease_tenants_write_agent_plus on public.lease_tenants;

drop policy if exists payment_reports_update_accountant_plus on public.payment_reports;

drop policy if exists payments_select_org_member on public.payments;

drop policy if exists payments_write_agent_plus on public.payments;

drop policy if exists property_budgets_select_org_member on public.property_budgets;

drop policy if exists property_budgets_write_accountant_plus on public.property_budgets;

drop policy if exists property_owners_select_org_member on public.property_owners;

drop policy if exists property_ownership_history_select_org_member on public.property_ownership_history;

drop policy if exists recurring_property_costs_select_org_member on public.recurring_property_costs;

drop policy if exists recurring_property_costs_write_accountant_plus on public.recurring_property_costs;

drop policy if exists rent_schedules_select_org_member on public.rent_schedules;

drop policy if exists rent_schedules_write_accountant_plus on public.rent_schedules;

drop policy if exists rent_schedules_write_agent_plus on public.rent_schedules;

drop policy if exists trust_ledgers_select_org_member on public.trust_ledgers;

drop policy if exists trust_ledgers_write_accountant_plus on public.trust_ledgers;

create policy bills_select_org_member on public.bills for SELECT using (has_org_role(org_id, 'viewer'::organization_member_role));
create policy bills_write_agent_plus on public.bills for ALL using (has_org_role(org_id, 'agent'::organization_member_role)) with check (has_org_role(org_id, 'agent'::organization_member_role));
create policy cash_receipts_update_accountant_plus on public.cash_receipts for UPDATE using (has_org_role(org_id, 'accountant'::organization_member_role)) with check (has_org_role(org_id, 'accountant'::organization_member_role));
create policy invoice_payments_insert_issued_accountant_plus on public.invoice_payments for INSERT with check ((EXISTS ( SELECT 1
   FROM invoices i
  WHERE ((i.id = invoice_payments.invoice_id) AND (i.org_id = invoice_payments.org_id) AND (i.tenant_id = invoice_payments.tenant_id) AND has_org_role(i.org_id, 'accountant'::organization_member_role) AND (i.status = 'issued'::invoice_status) AND (i.voided_at IS NULL)))));
create policy invoice_payments_select_org_member on public.invoice_payments for SELECT using ((EXISTS ( SELECT 1
   FROM invoices i
  WHERE ((i.id = invoice_payments.invoice_id) AND has_org_role(i.org_id, 'viewer'::organization_member_role)))));
create policy invoices_insert_accountant_plus on public.invoices for INSERT with check (has_org_role(org_id, 'accountant'::organization_member_role));
create policy invoices_select_org_member on public.invoices for SELECT using (has_org_role(org_id, 'viewer'::organization_member_role));
create policy invoices_update_draft_accountant_plus on public.invoices for UPDATE using ((has_org_role(org_id, 'accountant'::organization_member_role) AND (status = 'draft'::invoice_status))) with check ((has_org_role(org_id, 'accountant'::organization_member_role) AND (status = 'draft'::invoice_status)));
create policy lease_tenants_select_org_member on public.lease_tenants for SELECT using ((EXISTS ( SELECT 1
   FROM leases l
  WHERE ((l.id = lease_tenants.lease_id) AND has_org_role(l.org_id, 'viewer'::organization_member_role)))));
create policy lease_tenants_write_agent_plus on public.lease_tenants for ALL using ((EXISTS ( SELECT 1
   FROM leases l
  WHERE ((l.id = lease_tenants.lease_id) AND has_org_role(l.org_id, 'agent'::organization_member_role))))) with check ((EXISTS ( SELECT 1
   FROM leases l
  WHERE ((l.id = lease_tenants.lease_id) AND has_org_role(l.org_id, 'agent'::organization_member_role)))));
create policy payment_reports_update_accountant_plus on public.payment_reports for UPDATE using (has_org_role(org_id, 'accountant'::organization_member_role)) with check (has_org_role(org_id, 'accountant'::organization_member_role));
create policy payments_select_org_member on public.payments for SELECT using (has_org_role(org_id, 'viewer'::organization_member_role));
create policy payments_write_agent_plus on public.payments for ALL using (has_org_role(org_id, 'agent'::organization_member_role)) with check (has_org_role(org_id, 'agent'::organization_member_role));
create policy property_budgets_select_org_member on public.property_budgets for SELECT using (has_org_role(org_id, 'viewer'::organization_member_role));
create policy property_budgets_write_accountant_plus on public.property_budgets for ALL using (has_org_role(org_id, 'accountant'::organization_member_role)) with check (has_org_role(org_id, 'accountant'::organization_member_role));
create policy property_owners_select_org_member on public.property_owners for SELECT using ((EXISTS ( SELECT 1
   FROM owners o
  WHERE ((o.id = property_owners.owner_id) AND has_org_role(o.org_id, 'viewer'::organization_member_role)))));
create policy property_ownership_history_select_org_member on public.property_ownership_history for SELECT using ((EXISTS ( SELECT 1
   FROM owners o
  WHERE ((o.id = property_ownership_history.owner_id) AND has_org_role(o.org_id, 'viewer'::organization_member_role)))));
create policy recurring_property_costs_select_org_member on public.recurring_property_costs for SELECT using (has_org_role(org_id, 'viewer'::organization_member_role));
create policy recurring_property_costs_write_accountant_plus on public.recurring_property_costs for ALL using (has_org_role(org_id, 'accountant'::organization_member_role)) with check (has_org_role(org_id, 'accountant'::organization_member_role));
create policy rent_schedules_select_org_member on public.rent_schedules for SELECT using (has_org_role(org_id, 'viewer'::organization_member_role));
create policy rent_schedules_write_accountant_plus on public.rent_schedules for ALL using (has_org_role(org_id, 'accountant'::organization_member_role)) with check (has_org_role(org_id, 'accountant'::organization_member_role));
create policy rent_schedules_write_agent_plus on public.rent_schedules for ALL using (has_org_role(org_id, 'agent'::organization_member_role)) with check (has_org_role(org_id, 'agent'::organization_member_role));
create policy trust_ledgers_select_org_member on public.trust_ledgers for SELECT using (has_org_role(org_id, 'viewer'::organization_member_role));
create policy trust_ledgers_write_accountant_plus on public.trust_ledgers for ALL using (has_org_role(org_id, 'accountant'::organization_member_role)) with check (has_org_role(org_id, 'accountant'::organization_member_role));

-- original owner_financial_summary
CREATE OR REPLACE FUNCTION public.owner_financial_summary(p_property_id uuid, p_month date)
 RETURNS TABLE(rent_planned numeric, rent_collected numeric, rent_outstanding numeric, utilities_expense numeric, water_expense numeric, electricity_expense numeric, rates_and_levies_expense numeric, rates_taxes_expense numeric, levies_expense numeric, other_expenses numeric, total_expenses numeric, awaiting_confirmation_count integer)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_org_id uuid;
begin
  select org_id into v_org_id from public.properties where id = p_property_id;
  if v_org_id is null then
    raise exception 'Property not found';
  end if;
  if not public.has_org_role(v_org_id, 'viewer') then
    raise exception 'Caller does not have access to this organization''s financial summary';
  end if;

  return query
  with month_bounds as (
    select
      date_trunc('month', p_month)::date as month_start,
      (date_trunc('month', p_month) + interval '1 month')::date as month_end
  ),
  schedules as (
    select rs.id, rs.lease_id, rs.due_date, rs.amount
    from public.rent_schedules rs
    join public.leases l on l.id = rs.lease_id
    join public.units u on u.id = l.unit_id
    cross join month_bounds mb
    where u.property_id = p_property_id
      and rs.due_date >= mb.month_start
      and rs.due_date < mb.month_end
  ),
  collected as (
    select coalesce(sum(ip.amount), 0) as total
    from public.invoice_payments ip
    join public.invoices i on i.id = ip.invoice_id
    join schedules rs on rs.lease_id = i.lease_id and rs.due_date = i.period
    where ip.reversed_at is null
  ),
  expenses_scope as (
    select e.category_code, e.amount
    from public.expenses e
    cross join month_bounds mb
    where e.property_id = p_property_id
      and e.status <> 'void'
      and e.invoice_date is not null
      and e.invoice_date >= mb.month_start
      and e.invoice_date < mb.month_end
  ),
  expense_totals as (
    select
      coalesce(sum(amount) filter (where category_code = 'water'), 0) as water,
      coalesce(sum(amount) filter (where category_code = 'electricity'), 0) as electricity,
      coalesce(sum(amount) filter (where category_code = 'rates_taxes'), 0) as rates_taxes,
      coalesce(sum(amount) filter (where category_code = 'levies'), 0) as levies,
      coalesce(sum(amount) filter (
        where category_code not in ('water', 'electricity', 'rates_taxes', 'levies')
      ), 0) as other,
      coalesce(sum(amount), 0) as total
    from expenses_scope
  ),
  awaiting as (
    select count(*) as cnt
    from public.payment_reports pr
    cross join month_bounds mb
    where pr.property_id = p_property_id
      and pr.status = 'reported'
      and pr.payment_date >= mb.month_start
      and pr.payment_date < mb.month_end
  )
  select
    coalesce((select sum(amount) from schedules), 0),
    (select total from collected),
    coalesce((select sum(amount) from schedules), 0) - (select total from collected),
    (select water from expense_totals) + (select electricity from expense_totals),
    (select water from expense_totals),
    (select electricity from expense_totals),
    (select rates_taxes from expense_totals) + (select levies from expense_totals),
    (select rates_taxes from expense_totals),
    (select levies from expense_totals),
    (select other from expense_totals),
    (select total from expense_totals),
    (select cnt from awaiting)::integer;
end;
$function$;

-- original owner_portfolio_financial_summary
CREATE OR REPLACE FUNCTION public.owner_portfolio_financial_summary(p_org_id uuid, p_month date)
 RETURNS TABLE(rent_planned numeric, rent_collected numeric, rent_outstanding numeric, utilities_expense numeric, water_expense numeric, electricity_expense numeric, rates_and_levies_expense numeric, rates_taxes_expense numeric, levies_expense numeric, other_expenses numeric, total_expenses numeric, budget_planned numeric, budget_actual numeric, budget_remaining numeric, budget_used_percent numeric, net_operating_position numeric, awaiting_confirmation_count integer, property_count integer)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_result record;
begin
  if not public.has_org_role(p_org_id, 'viewer') then
    raise exception 'Caller does not have access to this organization''s financial summary';
  end if;

  with month_bounds as (
    select
      date_trunc('month', p_month)::date as month_start,
      (date_trunc('month', p_month) + interval '1 month')::date as month_end
  ),
  org_properties as (
    select id from public.properties where org_id = p_org_id
  ),
  -- Archived properties keep contributing to the MONEY figures below (rent and expenses that
  -- really happened before archival must not vanish from a month's totals), but they must not
  -- inflate the portfolio COUNT -- see property_count at the end of this query.
  active_org_properties as (
    select id from public.properties where org_id = p_org_id and status <> 'archived'
  ),
  schedules as (
    select rs.id, rs.lease_id, rs.due_date, rs.amount
    from public.rent_schedules rs
    join public.leases l on l.id = rs.lease_id
    join public.units u on u.id = l.unit_id
    cross join month_bounds mb
    where u.property_id in (select id from org_properties)
      and rs.due_date >= mb.month_start
      and rs.due_date < mb.month_end
  ),
  collected as (
    select coalesce(sum(ip.amount), 0) as total
    from public.invoice_payments ip
    join public.invoices i on i.id = ip.invoice_id
    join schedules rs on rs.lease_id = i.lease_id and rs.due_date = i.period
    where ip.reversed_at is null
  ),
  expenses_scope as (
    select e.category_code, e.amount
    from public.expenses e
    cross join month_bounds mb
    where e.property_id in (select id from org_properties)
      and e.status <> 'void'
      and e.invoice_date is not null
      and e.invoice_date >= mb.month_start
      and e.invoice_date < mb.month_end
  ),
  expense_totals as (
    select
      coalesce(sum(amount) filter (where category_code = 'water'), 0) as water,
      coalesce(sum(amount) filter (where category_code = 'electricity'), 0) as electricity,
      coalesce(sum(amount) filter (where category_code = 'rates_taxes'), 0) as rates_taxes,
      coalesce(sum(amount) filter (where category_code = 'levies'), 0) as levies,
      coalesce(sum(amount) filter (
        where category_code not in ('water', 'electricity', 'rates_taxes', 'levies')
      ), 0) as other,
      coalesce(sum(amount), 0) as total
    from expenses_scope
  ),
  budgets as (
    select coalesce(sum(pb.planned_amount), 0) as total
    from public.property_budgets pb
    cross join month_bounds mb
    where pb.property_id in (select id from org_properties)
      and pb.month = mb.month_start
  ),
  awaiting as (
    select count(*) as cnt
    from public.payment_reports pr
    cross join month_bounds mb
    where pr.property_id in (select id from org_properties)
      and pr.status = 'reported'
      and pr.payment_date >= mb.month_start
      and pr.payment_date < mb.month_end
  )
  select
    coalesce((select sum(amount) from schedules), 0) as rent_planned,
    (select total from collected) as rent_collected,
    coalesce((select sum(amount) from schedules), 0) - (select total from collected) as rent_outstanding,
    (select water from expense_totals) + (select electricity from expense_totals) as utilities_expense,
    (select water from expense_totals) as water_expense,
    (select electricity from expense_totals) as electricity_expense,
    (select rates_taxes from expense_totals) + (select levies from expense_totals) as rates_and_levies_expense,
    (select rates_taxes from expense_totals) as rates_taxes_expense,
    (select levies from expense_totals) as levies_expense,
    (select other from expense_totals) as other_expenses,
    (select total from expense_totals) as total_expenses,
    (select total from budgets) as budget_planned,
    (select total from expense_totals) as budget_actual,
    (select total from budgets) - (select total from expense_totals) as budget_remaining,
    case
      when (select total from budgets) = 0 then null
      else round(((select total from expense_totals) / (select total from budgets)) * 100, 1)
    end as budget_used_percent,
    (select total from collected) - (select total from expense_totals) as net_operating_position,
    (select cnt from awaiting)::integer as awaiting_confirmation_count,
    (select count(*) from active_org_properties)::integer as property_count
  into v_result;

  return query select
    v_result.rent_planned, v_result.rent_collected, v_result.rent_outstanding,
    v_result.utilities_expense, v_result.water_expense, v_result.electricity_expense,
    v_result.rates_and_levies_expense, v_result.rates_taxes_expense, v_result.levies_expense,
    v_result.other_expenses, v_result.total_expenses,
    v_result.budget_planned, v_result.budget_actual, v_result.budget_remaining, v_result.budget_used_percent,
    v_result.net_operating_position, v_result.awaiting_confirmation_count, v_result.property_count;
end;
$function$;

-- original issue_manual_invoice
CREATE OR REPLACE FUNCTION public.issue_manual_invoice(p_invoice_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_invoice public.invoices%rowtype;
  v_org public.organizations%rowtype;
  v_property_id uuid;
  v_ar_account_id uuid;
  v_income_account_id uuid;
  v_snapshot jsonb;
begin
  select * into v_invoice from public.invoices where id = p_invoice_id;
  if not found then
    raise exception 'Invoice not found';
  end if;
  if not public.has_org_role(v_invoice.org_id, 'accountant') then
    raise exception 'Caller does not have accountant+ rights in this organization';
  end if;
  if v_invoice.source <> 'manual' then
    raise exception 'Only manually-created invoices can be issued this way';
  end if;
  if v_invoice.status <> 'draft' then
    raise exception 'Invoice has already been issued';
  end if;

  select * into v_org from public.organizations where id = v_invoice.org_id;
  v_snapshot := jsonb_build_object(
    'orgDisplayName', coalesce(v_org.trading_name, v_org.legal_name),
    'orgAddress', v_org.invoice_address,
    'cipcRegNo', v_org.cipc_reg_no,
    'vatNo', v_org.vat_no,
    'contactName', v_org.support_contact_name,
    'contactPhone', v_org.support_phone,
    'contactEmail', v_org.support_email,
    'paymentInstructions', v_org.invoice_payment_instructions,
    'footer', v_org.invoice_footer
  );

  select property_id into v_property_id from public.units
    where id = (select unit_id from public.leases where id = v_invoice.lease_id);

  select id into v_ar_account_id from public.chart_of_accounts where org_id = v_invoice.org_id and code = '1100';
  select id into v_income_account_id from public.chart_of_accounts where org_id = v_invoice.org_id and code = '4000';

  perform public.post_journal_entry(
    v_invoice.org_id,
    current_date,
    coalesce(v_invoice.description, 'Manual invoice'),
    'rent_invoice',
    p_invoice_id,
    jsonb_build_array(
      jsonb_build_object('account_id', v_ar_account_id, 'debit', v_invoice.amount, 'property_id', v_property_id, 'tenant_id', v_invoice.tenant_id),
      jsonb_build_object('account_id', v_income_account_id, 'credit', v_invoice.amount, 'property_id', v_property_id, 'tenant_id', v_invoice.tenant_id)
    )
  );

  update public.invoices
  set status = 'issued', issued_at = now(), presentation_snapshot = v_snapshot
  where id = p_invoice_id;
end;
$function$;

-- original mark_invoice_emailed
CREATE OR REPLACE FUNCTION public.mark_invoice_emailed(p_invoice_id uuid)
 RETURNS invoices
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_invoice public.invoices%rowtype;
begin
  select * into v_invoice from public.invoices where id = p_invoice_id;
  if not found then
    raise exception 'Invoice not found';
  end if;
  if not public.has_org_role(v_invoice.org_id, 'accountant') then
    raise exception 'Caller does not have accountant+ rights in this organization';
  end if;

  update public.invoices
  set emailed_at = now()
  where id = p_invoice_id and emailed_at is null
  returning * into v_invoice;

  if v_invoice.id is null then
    select * into v_invoice from public.invoices where id = p_invoice_id;
  end if;

  return v_invoice;
end;
$function$;

-- original record_invoice_payment
CREATE OR REPLACE FUNCTION public.record_invoice_payment(p_invoice_id uuid, p_amount numeric, p_paid_at date, p_method text, p_reference text, p_notes text, p_bank_transaction_id uuid DEFAULT NULL::uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_invoice public.invoices%rowtype;
  v_unit_id uuid;
  v_property_id uuid;
  v_bank_gl_account_id uuid;
  v_ar_account_id uuid;
  v_payment_id uuid;
  v_journal_entry_id uuid;
  v_already_paid numeric(12, 2);
  v_bank_txn public.bank_transactions%rowtype;
  v_bank_txn_org_id uuid;
  v_rent_schedule_id uuid;
begin
  -- Row lock FIRST -- the mandatory concurrency guard. Every other check below reads
  -- v_invoice/v_already_paid from a state that cannot change under a concurrent call until this
  -- transaction commits or rolls back.
  --
  -- security definer is required here (not just idiomatic): Postgres RLS combines the SELECT
  -- policy with the USING clause of every applicable UPDATE/DELETE policy whenever the query
  -- carries FOR UPDATE. invoices_update_draft_accountant_plus only allows status = 'draft', so a
  -- non-definer FOR UPDATE lock on an already-issued invoice is silently filtered to zero rows.
  -- has_org_role() below remains the real authorization gate, same idiom as issue_manual_invoice().
  select * into v_invoice from public.invoices where id = p_invoice_id for update;
  if not found then
    raise exception 'Invoice not found';
  end if;
  if not public.has_org_role(v_invoice.org_id, 'accountant') then
    raise exception 'Caller does not have accountant+ rights in this organization';
  end if;
  if v_invoice.voided_at is not null then
    raise exception 'Cannot record a payment against a voided invoice';
  end if;
  if v_invoice.status <> 'issued' then
    raise exception 'Only issued invoices can have payments recorded against them';
  end if;
  if p_amount <= 0 then
    raise exception 'Payment amount must be positive';
  end if;
  if p_method not in ('eft', 'cash', 'card', 'debit_order', 'bank_deposit', 'other') then
    raise exception 'Invalid payment method';
  end if;

  select coalesce(sum(amount), 0) into v_already_paid
  from public.invoice_payments where invoice_id = p_invoice_id and reversed_at is null;

  -- V1: overpayment is never permitted through this RPC -- no bypass parameter exists.
  if (v_already_paid + p_amount) > v_invoice.amount then
    raise exception 'This payment (%) would exceed the outstanding balance (%) -- overpayment is not supported',
      p_amount, (v_invoice.amount - v_already_paid);
  end if;

  if p_bank_transaction_id is not null then
    select * into v_bank_txn from public.bank_transactions where id = p_bank_transaction_id;
    if not found then
      raise exception 'Bank transaction not found';
    end if;
    select ba.org_id into v_bank_txn_org_id from public.bank_accounts ba where ba.id = v_bank_txn.bank_account_id;
    if v_bank_txn_org_id <> v_invoice.org_id then
      raise exception 'Bank transaction does not belong to this organization';
    end if;
    if v_bank_txn.match_status = 'matched' then
      raise exception 'This bank transaction has already been matched/allocated elsewhere';
    end if;
  end if;

  select unit_id into v_unit_id from public.leases where id = v_invoice.lease_id;
  select property_id into v_property_id from public.units where id = v_unit_id;
  select id into v_bank_gl_account_id from public.chart_of_accounts where org_id = v_invoice.org_id and code = '1000';
  select id into v_ar_account_id from public.chart_of_accounts where org_id = v_invoice.org_id and code = '1100';

  insert into public.invoice_payments (org_id, tenant_id, invoice_id, amount, paid_at, method, reference, notes, recorded_by, bank_transaction_id)
  values (v_invoice.org_id, v_invoice.tenant_id, p_invoice_id, p_amount, p_paid_at, p_method, p_reference, p_notes, auth.uid(), p_bank_transaction_id)
  returning id into v_payment_id;

  v_journal_entry_id := public.post_journal_entry(
    v_invoice.org_id,
    p_paid_at,
    case when v_invoice.source = 'manual' then 'Manual invoice payment received' else 'Rent payment received' end,
    'payment',
    v_payment_id,
    jsonb_build_array(
      jsonb_build_object('account_id', v_bank_gl_account_id, 'debit', p_amount, 'property_id', v_property_id, 'tenant_id', v_invoice.tenant_id),
      jsonb_build_object('account_id', v_ar_account_id, 'credit', p_amount, 'property_id', v_property_id, 'tenant_id', v_invoice.tenant_id)
    )
  );

  if p_bank_transaction_id is not null then
    update public.bank_transactions
    set match_status = 'matched', matched_journal_entry_id = v_journal_entry_id, matched_invoice_payment_id = v_payment_id
    where id = p_bank_transaction_id;
  end if;

  if v_invoice.source = 'rent_schedule' then
    select rs.id into v_rent_schedule_id
      from public.rent_schedules rs
      where rs.lease_id = v_invoice.lease_id and rs.due_date = v_invoice.period;
    if v_rent_schedule_id is not null then
      perform public.recompute_rent_schedule_status(v_rent_schedule_id);
    end if;
  end if;

  perform public.write_lifecycle_audit_event(
    v_invoice.org_id, 'user', auth.uid(), 'payment.recorded', 'invoice_payments', v_payment_id,
    jsonb_build_object('invoiceId', p_invoice_id, 'amount', p_amount, 'method', p_method, 'reference', p_reference)
  );

  return v_payment_id;
end;
$function$;

-- original reverse_invoice_payment
CREATE OR REPLACE FUNCTION public.reverse_invoice_payment(p_payment_id uuid, p_reason text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_payment public.invoice_payments%rowtype;
  v_invoice public.invoices%rowtype;
  v_unit_id uuid;
  v_property_id uuid;
  v_bank_gl_account_id uuid;
  v_ar_account_id uuid;
  v_rent_schedule_id uuid;
begin
  if p_reason is null or char_length(trim(p_reason)) = 0 then
    raise exception 'A reversal reason is required';
  end if;

  select * into v_payment from public.invoice_payments where id = p_payment_id for update;
  if not found then
    raise exception 'Payment not found';
  end if;
  if v_payment.reversed_at is not null then
    raise exception 'This payment has already been reversed';
  end if;

  select * into v_invoice from public.invoices where id = v_payment.invoice_id for update;
  if not public.has_org_role(v_invoice.org_id, 'accountant') then
    raise exception 'Caller does not have accountant+ rights in this organization';
  end if;

  update public.invoice_payments
  set reversed_at = now(), reversed_by_user_id = auth.uid(), reversal_reason = p_reason
  where id = p_payment_id;

  select unit_id into v_unit_id from public.leases where id = v_invoice.lease_id;
  select property_id into v_property_id from public.units where id = v_unit_id;
  select id into v_bank_gl_account_id from public.chart_of_accounts where org_id = v_invoice.org_id and code = '1000';
  select id into v_ar_account_id from public.chart_of_accounts where org_id = v_invoice.org_id and code = '1100';

  perform public.post_journal_entry(
    v_invoice.org_id,
    current_date,
    'Payment reversed: ' || p_reason,
    'reversal',
    p_payment_id,
    jsonb_build_array(
      jsonb_build_object('account_id', v_ar_account_id, 'debit', v_payment.amount, 'property_id', v_property_id, 'tenant_id', v_invoice.tenant_id),
      jsonb_build_object('account_id', v_bank_gl_account_id, 'credit', v_payment.amount, 'property_id', v_property_id, 'tenant_id', v_invoice.tenant_id)
    )
  );

  -- Release any linked bank transaction back to unmatched -- covers both the manual-then-linked
  -- path (matched_invoice_payment_id) and confirm_bank_transaction_match()'s own path
  -- (matched_rent_schedule_id); clearing whichever one was never set is a harmless no-op.
  if v_payment.bank_transaction_id is not null then
    update public.bank_transactions
    set match_status = 'unmatched', matched_journal_entry_id = null, matched_invoice_payment_id = null, matched_rent_schedule_id = null
    where id = v_payment.bank_transaction_id;
  end if;

  -- Release a linked cash receipt back to un-deposited, symmetric to the bank-transaction release.
  if v_payment.cash_receipt_id is not null then
    update public.cash_receipts
    set deposited_at = null, deposit_bank_transaction_id = null, deposited_amount = null, variance = null, journal_entry_id = null
    where id = v_payment.cash_receipt_id;
  end if;

  if v_invoice.source = 'rent_schedule' then
    select rs.id into v_rent_schedule_id
      from public.rent_schedules rs
      where rs.lease_id = v_invoice.lease_id and rs.due_date = v_invoice.period;
    if v_rent_schedule_id is not null then
      perform public.recompute_rent_schedule_status(v_rent_schedule_id);
    end if;
  end if;

  perform public.write_lifecycle_audit_event(
    v_invoice.org_id, 'user', auth.uid(), 'payment.reversed', 'invoice_payments', p_payment_id,
    jsonb_build_object('invoiceId', v_invoice.id, 'amount', v_payment.amount, 'reason', p_reason)
  );
end;
$function$;

-- original void_invoice
CREATE OR REPLACE FUNCTION public.void_invoice(p_invoice_id uuid, p_reason text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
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
$function$;

-- original link_bank_transaction_to_invoice_payment
CREATE OR REPLACE FUNCTION public.link_bank_transaction_to_invoice_payment(p_invoice_payment_id uuid, p_bank_transaction_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_payment public.invoice_payments%rowtype;
  v_bank_txn public.bank_transactions%rowtype;
  v_bank_txn_org_id uuid;
  v_journal_entry_id uuid;
begin
  select * into v_payment from public.invoice_payments where id = p_invoice_payment_id for update;
  if not found then
    raise exception 'Payment not found';
  end if;
  if not public.has_org_role(v_payment.org_id, 'accountant') then
    raise exception 'Caller does not have accountant+ rights in this organization';
  end if;
  if v_payment.reversed_at is not null then
    raise exception 'Cannot link a bank transaction to a reversed payment';
  end if;
  if v_payment.bank_transaction_id is not null then
    raise exception 'This payment is already linked to a bank transaction';
  end if;

  select * into v_bank_txn from public.bank_transactions where id = p_bank_transaction_id;
  if not found then
    raise exception 'Bank transaction not found';
  end if;
  select ba.org_id into v_bank_txn_org_id from public.bank_accounts ba where ba.id = v_bank_txn.bank_account_id;
  if v_bank_txn_org_id <> v_payment.org_id then
    raise exception 'Bank transaction does not belong to this organization';
  end if;
  if v_bank_txn.match_status = 'matched' then
    raise exception 'This bank transaction has already been matched/allocated elsewhere';
  end if;

  -- bank_transactions_check requires matched_journal_entry_id to be set whenever match_status is
  -- 'matched' -- point it at the GL entry record_invoice_payment() already posted for this payment;
  -- this call never posts a second one.
  select id into v_journal_entry_id from public.journal_entries
    where source_type = 'payment' and source_id = p_invoice_payment_id;

  update public.invoice_payments set bank_transaction_id = p_bank_transaction_id where id = p_invoice_payment_id;
  update public.bank_transactions
  set match_status = 'matched', matched_invoice_payment_id = p_invoice_payment_id, matched_journal_entry_id = v_journal_entry_id
  where id = p_bank_transaction_id;
end;
$function$;

-- original create_tenant_invitation
CREATE OR REPLACE FUNCTION public.create_tenant_invitation(p_tenant_id uuid, p_delivery_channel tenant_invitation_delivery_channel, p_include_short_code boolean DEFAULT false, p_destination_hint text DEFAULT NULL::text)
 RETURNS TABLE(invitation_id uuid, token text, short_code text, expires_at timestamp with time zone)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions'
AS $function$
declare
  v_org_id uuid;
  v_token text;
  v_short_code text;
  v_id uuid;
  v_expires_at timestamptz;
begin
  select org_id into v_org_id from public.tenants where id = p_tenant_id;
  if v_org_id is null then
    raise exception 'Tenant not found';
  end if;

  if not public.has_org_role(v_org_id, 'agent') then
    raise exception 'Only agent-or-above staff can create a tenant invitation';
  end if;

  -- One active invitation per tenant: revoke any prior un-accepted, un-revoked one first (the
  -- partial unique index above backs this at the DB level regardless of this step ever being
  -- skipped by a future code path).
  update public.tenant_invitations
    set revoked_at = now()
    where tenant_id = p_tenant_id and accepted_at is null and revoked_at is null;

  -- 32 random bytes -> 64 hex chars for the link token (256 bits, not brute-forceable). The
  -- short code is a separate, deliberately human-typeable 8-char alphanumeric string excluding
  -- visually ambiguous characters (0/O, 1/I/l) -- low entropy by design (meant to be read off a
  -- screen and typed, not emailed), which is exactly why it's never accepted alone: the RPC
  -- below always cross-checks it against the tenant's on-file email when one exists, and is rate
  -- limited + failed-attempt-locked regardless.
  v_token := encode(gen_random_bytes(32), 'hex');
  v_expires_at := now() + interval '7 days';

  if p_include_short_code then
    v_short_code := (
      select string_agg(substr(chars, (random() * length(chars))::int + 1, 1), '')
      from (select '23456789ABCDEFGHJKMNPQRSTUVWXYZ' as chars) c,
           generate_series(1, 8)
    );
  end if;

  insert into public.tenant_invitations (
    org_id, tenant_id, token_hash, short_code_hash, delivery_channel, destination_hint,
    expires_at, created_by_user_id
  )
  values (
    v_org_id, p_tenant_id,
    encode(digest(v_token, 'sha256'), 'hex'),
    case when v_short_code is not null then encode(digest(v_short_code, 'sha256'), 'hex') else null end,
    p_delivery_channel, p_destination_hint, v_expires_at, auth.uid()
  )
  returning id into v_id;

  return query select v_id, v_token, v_short_code, v_expires_at;
end;
$function$;

-- original budget_vs_actual
CREATE OR REPLACE FUNCTION public.budget_vs_actual(p_property_id uuid, p_month date)
 RETURNS TABLE(budget_id uuid, planned_amount numeric, actual_amount numeric, remaining_amount numeric, variance_amount numeric, percent_used numeric)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_org_id uuid;
begin
  select org_id into v_org_id from public.properties where id = p_property_id;
  if v_org_id is null then
    raise exception 'Property not found';
  end if;
  if not public.has_org_role(v_org_id, 'viewer') then
    raise exception 'Caller does not have access to this organization''s budget';
  end if;

  return query
  with normalized as (
    select date_trunc('month', p_month)::date as month_start
  ),
  budget as (
    select pb.id, pb.planned_amount
    from public.property_budgets pb, normalized n
    where pb.property_id = p_property_id and pb.month = n.month_start
  ),
  actual as (
    select coalesce(sum(e.amount), 0) as total
    from public.expenses e, normalized n
    where e.property_id = p_property_id
      and e.status <> 'void'
      and date_trunc('month', e.invoice_date)::date = n.month_start
  )
  select
    b.id,
    b.planned_amount,
    a.total,
    b.planned_amount - a.total,
    a.total - b.planned_amount,
    case when b.planned_amount = 0 then null else round((a.total / b.planned_amount) * 100, 1) end
  from budget b, actual a;
end;
$function$;

-- original set_monthly_budget
CREATE OR REPLACE FUNCTION public.set_monthly_budget(p_org_id uuid, p_property_id uuid, p_month date, p_planned_amount numeric)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_budget_id uuid;
  v_normalized_month date := date_trunc('month', p_month)::date;
begin
  if not public.has_org_role(p_org_id, 'accountant') then
    raise exception 'Caller does not have accountant+ rights in this organization';
  end if;
  if p_planned_amount < 0 then
    raise exception 'Planned amount cannot be negative';
  end if;

  insert into public.property_budgets (org_id, property_id, month, planned_amount, created_by)
  values (p_org_id, p_property_id, v_normalized_month, p_planned_amount, auth.uid())
  on conflict (property_id, month)
  do update set planned_amount = excluded.planned_amount, updated_at = now()
  returning id into v_budget_id;

  perform public.write_lifecycle_audit_event(
    p_org_id, 'user', auth.uid(), 'property_budget.set', 'property_budgets', v_budget_id,
    jsonb_build_object('propertyId', p_property_id, 'month', v_normalized_month, 'plannedAmount', p_planned_amount)
  );

  return v_budget_id;
end;
$function$;

-- original get_property_deletion_blockers
CREATE OR REPLACE FUNCTION public.get_property_deletion_blockers(p_property_id uuid)
 RETURNS text[]
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_blockers text[] := array[]::text[];
  v_count integer;
begin
  -- Checked FIRST and separately from every table-specific check below: audit_events rows are
  -- permanently immutable (audit_events_immutable trigger) and audit_events.property_id has a
  -- NO ACTION foreign key with no cascade -- so ANY property that has EVER had a unit (or any
  -- other audit-tracked, property-scoped row) created under it remains permanently blocked at the
  -- Postgres level even if every such row is later individually removed (empirically confirmed:
  -- a unit hard-deleted via hard_delete_unit() still leaves its own creation audit_events row
  -- behind, referencing this property_id, which the raw DELETE then fails against). Checking this
  -- explicitly turns that into a clear message instead of a raw FK-violation error.
  select count(*) into v_count from public.audit_events where property_id = p_property_id;
  if v_count > 0 then
    v_blockers := array_append(v_blockers, 'this property has activity/audit history and can never be permanently deleted');
  end if;

  select count(*) into v_count from public.units where property_id = p_property_id;
  if v_count > 0 then
    v_blockers := array_append(v_blockers, format('%s unit(s) still recorded on this property', v_count));
  end if;

  select count(*) into v_count from public.applications where property_id = p_property_id;
  if v_count > 0 then v_blockers := array_append(v_blockers, format('%s application(s)', v_count)); end if;

  select count(*) into v_count from public.maintenance_tickets where property_id = p_property_id;
  if v_count > 0 then v_blockers := array_append(v_blockers, format('%s maintenance ticket(s)', v_count)); end if;

  select count(*) into v_count from public.inspections where property_id = p_property_id;
  if v_count > 0 then v_blockers := array_append(v_blockers, format('%s inspection(s)', v_count)); end if;

  select count(*) into v_count from public.documents where property_id = p_property_id;
  if v_count > 0 then v_blockers := array_append(v_blockers, format('%s document(s) that must be retained', v_count)); end if;

  select count(*) into v_count from public.property_owners where property_id = p_property_id;
  if v_count > 0 then v_blockers := array_append(v_blockers, format('%s owner relationship(s)', v_count)); end if;

  select count(*) into v_count from public.property_ownership_history where property_id = p_property_id;
  if v_count > 0 then v_blockers := array_append(v_blockers, 'ownership history'); end if;

  select count(*) into v_count from public.cash_receipts where property_id = p_property_id;
  if v_count > 0 then v_blockers := array_append(v_blockers, format('%s cash receipt(s)', v_count)); end if;

  select count(*) into v_count from public.payment_reports where property_id = p_property_id;
  if v_count > 0 then v_blockers := array_append(v_blockers, format('%s payment report(s)', v_count)); end if;

  select count(*) into v_count from public.property_rules where property_id = p_property_id;
  if v_count > 0 then v_blockers := array_append(v_blockers, 'property rules'); end if;

  select count(*) into v_count from public.compliance_requirements where property_id = p_property_id;
  if v_count > 0 then v_blockers := array_append(v_blockers, format('%s compliance requirement(s)', v_count)); end if;

  select count(*) into v_count from public.compliance_acknowledgements where property_id = p_property_id;
  if v_count > 0 then v_blockers := array_append(v_blockers, 'compliance acknowledgements'); end if;

  select count(*) into v_count from public.property_management_contacts where property_id = p_property_id;
  if v_count > 0 then v_blockers := array_append(v_blockers, format('%s management contact(s)', v_count)); end if;

  select count(*) into v_count from public.levy_statements where property_id = p_property_id;
  if v_count > 0 then v_blockers := array_append(v_blockers, format('%s levy statement(s)', v_count)); end if;

  select count(*) into v_count from public.expenses where property_id = p_property_id;
  if v_count > 0 then v_blockers := array_append(v_blockers, format('%s expense(s) (financial history)', v_count)); end if;

  select count(*) into v_count from public.journal_lines where property_id = p_property_id;
  if v_count > 0 then v_blockers := array_append(v_blockers, 'accounting/journal history'); end if;

  select count(*) into v_count from public.bank_transactions where property_id = p_property_id;
  if v_count > 0 then v_blockers := array_append(v_blockers, format('%s bank transaction(s) tagged to this property', v_count)); end if;

  select count(*) into v_count from public.payments where property_id = p_property_id;
  if v_count > 0 then v_blockers := array_append(v_blockers, format('%s payment record(s)', v_count)); end if;

  select count(*) into v_count from public.property_photos where property_id = p_property_id;
  if v_count > 0 then v_blockers := array_append(v_blockers, format('%s photo(s)', v_count)); end if;

  select count(*) into v_count from public.announcements where property_id = p_property_id;
  if v_count > 0 then v_blockers := array_append(v_blockers, format('%s announcement(s)', v_count)); end if;

  return v_blockers;
end;
$function$;

-- original get_unit_deletion_blockers
CREATE OR REPLACE FUNCTION public.get_unit_deletion_blockers(p_unit_id uuid)
 RETURNS text[]
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_blockers text[] := array[]::text[];
  v_count integer;
begin
  select count(*) into v_count from public.leases where unit_id = p_unit_id;
  if v_count > 0 then
    v_blockers := array_append(v_blockers, format('%s lease(s) (current or historical)', v_count));
  end if;

  select count(*) into v_count from public.applications where unit_id = p_unit_id;
  if v_count > 0 then v_blockers := array_append(v_blockers, format('%s application(s)', v_count)); end if;

  select count(*) into v_count from public.maintenance_tickets where unit_id = p_unit_id;
  if v_count > 0 then v_blockers := array_append(v_blockers, format('%s maintenance ticket(s)', v_count)); end if;

  select count(*) into v_count from public.inspections where unit_id = p_unit_id;
  if v_count > 0 then v_blockers := array_append(v_blockers, format('%s inspection(s)', v_count)); end if;

  select count(*) into v_count from public.documents where unit_id = p_unit_id;
  if v_count > 0 then v_blockers := array_append(v_blockers, format('%s document(s) that must be retained', v_count)); end if;

  return v_blockers;
end;
$function$;

-- original set_recurring_property_cost
CREATE OR REPLACE FUNCTION public.set_recurring_property_cost(p_org_id uuid, p_property_id uuid, p_unit_id uuid, p_cost_type recurring_cost_type, p_amount numeric, p_effective_from date, p_notes text DEFAULT NULL::text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_new_id uuid;
  v_current_id uuid;
begin
  if not public.has_org_role(p_org_id, 'accountant') then
    raise exception 'Caller does not have accountant+ rights in this organization';
  end if;
  if p_unit_id is not null and not exists (
    select 1 from public.units u where u.id = p_unit_id and u.property_id = p_property_id
  ) then
    raise exception 'unit_id does not belong to property_id';
  end if;

  select id into v_current_id
  from public.recurring_property_costs
  where property_id = p_property_id
    and cost_type = p_cost_type
    and effective_to is null
    and ((p_unit_id is null and unit_id is null) or (unit_id = p_unit_id));

  if v_current_id is not null then
    update public.recurring_property_costs
    set effective_to = p_effective_from - 1
    where id = v_current_id;
  end if;

  if p_amount is null then
    -- Retiring the cost -- no new row, the scope now has no current recurring_property_costs row
    -- for this cost_type, which set_recurring_property_costs_summary() below treats as "not
    -- applicable", not zero.
    return null;
  end if;

  insert into public.recurring_property_costs
    (org_id, property_id, unit_id, cost_type, amount, effective_from, notes, created_by)
  values (p_org_id, p_property_id, p_unit_id, p_cost_type, p_amount, p_effective_from, p_notes, auth.uid())
  returning id into v_new_id;

  perform public.write_lifecycle_audit_event(
    p_org_id, 'user', auth.uid(), 'recurring_property_cost.set', 'recurring_property_costs', v_new_id,
    jsonb_build_object('costType', p_cost_type, 'amount', p_amount, 'effectiveFrom', p_effective_from)
  );

  return v_new_id;
end;
$function$;

-- original write_lifecycle_audit_event (141)
CREATE OR REPLACE FUNCTION public.write_lifecycle_audit_event(p_org_id uuid, p_actor_type audit_actor_type, p_actor_user_id uuid, p_action text, p_entity_type text, p_entity_id uuid, p_after jsonb DEFAULT NULL::jsonb, p_before jsonb DEFAULT NULL::jsonb)
 RETURNS void
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  insert into public.audit_events (org_id, actor_type, actor_user_id, action, entity_type, entity_id, before, after)
  values (p_org_id, p_actor_type, p_actor_user_id, p_action, p_entity_type, p_entity_id, p_before, p_after);
$function$;

drop trigger if exists guard_tenant_self_update on public.tenants;
drop function if exists public.guard_tenant_self_update();

grant execute on function public.set_updated_at() to anon;

grant execute on function public.is_platform_admin(admin_role) to anon;

grant execute on function public.handle_new_user() to anon;

grant execute on function public.calculate_monthly_checklist(uuid,integer,integer) to anon;

grant execute on function public.has_org_role(uuid,organization_member_role) to anon;

grant execute on function public.create_organization(text,organization_type) to anon;

grant execute on function public.accept_organization_invite(uuid) to anon;

grant execute on function public.prevent_journal_entries_mutation() to anon;

grant execute on function public.prevent_journal_lines_mutation() to anon;

grant execute on function public.post_journal_entry(uuid,date,text,journal_source_type,uuid,jsonb) to anon;

grant execute on function public.reverse_journal_entry(uuid,date,text) to anon;

grant execute on function public.close_accounting_period(uuid) to anon;

grant execute on function public.reopen_accounting_period(uuid) to anon;

grant execute on function public.seed_chart_of_accounts(uuid) to anon;

grant execute on function public.prevent_audit_events_mutation() to anon;

grant execute on function public.prevent_trust_ledger_entries_mutation() to anon;

grant execute on function public.record_expense(uuid,boolean) to anon;

grant execute on function public.invoice_rent_schedule(uuid) to anon;

grant execute on function public.confirm_bank_transaction_match(uuid,uuid) to anon;

grant execute on function public.post_lease_deposit(uuid) to anon;

grant execute on function public.tenant_can_view_property_announcement(uuid,uuid) to anon;

grant execute on function public.caller_tenant_ids() to anon;

grant execute on function public.caller_is_tenant_of_lease(uuid) to anon;

grant execute on function public.caller_is_tenant_of_unit(uuid) to anon;

grant execute on function public.caller_is_tenant_of_property(uuid) to anon;

grant execute on function public.release_trust_deposit(uuid,numeric,numeric,text) to anon;

grant execute on function public.accrue_trust_interest(uuid) to anon;

grant execute on function public.accrue_trust_interest_for_org(uuid) to anon;

grant execute on function public.generate_owner_statements(uuid,date,date) to anon;

grant execute on function public.issue_owner_statement(uuid) to anon;

grant execute on function public.compute_tax_pack(uuid,integer) to anon;

grant execute on function public.record_tax_pack_export(uuid,integer) to anon;

grant execute on function public.set_default_lease_template(uuid) to anon;

grant execute on function public.caller_platform_admin_id() to anon;

grant execute on function public.check_rate_limit(text,integer,integer) to anon;

grant execute on function public.check_tenant_invitation_org_match() to anon;

grant execute on function public.create_tenant_invitation(uuid,tenant_invitation_delivery_channel,boolean,text) to anon;

grant execute on function public.regenerate_tenant_invitation(uuid,tenant_invitation_delivery_channel,boolean,text) to anon;

grant execute on function public.accept_tenant_invitation(text,text,citext) to anon;

grant execute on function public.track_property_ownership_history() to anon;

grant execute on function public.has_property_access(uuid,property_role) to anon;

grant execute on function public.grant_property_access(uuid,uuid,property_role) to anon;

grant execute on function public.revoke_property_access(uuid,uuid) to anon;

grant execute on function public.grant_org_members_property_access() to anon;

grant execute on function public.create_property(uuid,text,text,text,text,property_type,text,text,text,text,text,text) to anon;

grant execute on function public.grant_new_member_property_access() to anon;

grant execute on function public.confirm_owner_statement_payout(uuid,uuid,numeric) to anon;

grant execute on function public.record_cash_receipt(uuid,uuid,numeric,uuid,uuid,uuid) to anon;

grant execute on function public.confirm_cash_receipt_deposit(uuid,uuid,numeric) to anon;

grant execute on function public.log_audit_event_trigger() to anon;

grant execute on function public.assign_lease_tenant(uuid,uuid,boolean) to anon;

grant execute on function public.activate_lease(uuid) to anon;

grant execute on function public.end_lease(uuid,lease_status) to anon;

grant execute on function public.sync_unit_status_from_lease() to anon;

grant execute on function public.check_owner_invitation_org_match() to anon;

grant execute on function public.create_owner_invitation(uuid,owner_invitation_delivery_channel,text) to anon;

grant execute on function public.regenerate_owner_invitation(uuid,owner_invitation_delivery_channel,text) to anon;

grant execute on function public.revoke_owner_invitation(uuid) to anon;

grant execute on function public.accept_owner_invitation(text) to anon;

grant execute on function public.sync_owner_property_access() to anon;

grant execute on function public.set_member_property_access_mode(uuid,uuid,property_access_mode) to anon;

grant execute on function public.validate_maintenance_ticket_unit() to anon;

grant execute on function public.link_owner_to_self(uuid) to anon;

grant execute on function public.revoke_organization_invite(uuid) to anon;

grant execute on function public.update_organization_member_role(uuid,uuid,organization_member_role) to anon;

grant execute on function public.revoke_organization_member(uuid,uuid) to anon;

grant execute on function public.may_create_portfolio(uuid) to anon;

grant execute on function public.org_active_billable_staff_count(uuid) to anon;

grant execute on function public.org_staff_seat_limit(uuid) to anon;

grant execute on function public.available_staff_seats(uuid) to anon;

grant execute on function public.get_tenant_invitation_context(text) to anon;

grant execute on function public.create_property_rule(uuid,compliance_document_category,text) to anon;

grant execute on function public.create_property_rule_version(uuid,uuid,date,date,boolean) to anon;

grant execute on function public.activate_property_rule_version(uuid) to anon;

grant execute on function public.mark_compliance_requirement_viewed(uuid) to anon;

grant execute on function public.acknowledge_compliance_requirement(uuid,text,inet,text) to anon;

grant execute on function public.waive_compliance_requirement(uuid,text) to anon;

grant execute on function public.compliance_requirements_due_soon(integer) to anon;

grant execute on function public.compliance_requirements_overdue_unreminded() to anon;

grant execute on function public.has_tenant_property_access(uuid,property_role) to anon;

grant execute on function public.property_rule_property_id(uuid) to anon;

grant execute on function public.org_active_property_count(uuid) to anon;

grant execute on function public.org_property_limit(uuid) to anon;

grant execute on function public.available_property_slots(uuid) to anon;

grant execute on function public.org_feature_enabled(uuid,text) to anon;

grant execute on function public.has_billing_principal_access(uuid) to anon;

grant execute on function public.compute_plan_change_quote(uuid,uuid) to anon;

grant execute on function public.create_plan_change_quote(uuid,uuid) to anon;

grant execute on function public.cancel_pending_plan_change(uuid) to anon;

grant execute on function public.reject_payment_report(uuid,text) to anon;

grant execute on function public.generate_subscription_invoice_number() to anon;

grant execute on function public.org_active_owner_count(uuid) to anon;

grant execute on function public.org_owner_limit(uuid) to anon;

grant execute on function public.available_owner_slots(uuid) to anon;

grant execute on function public.org_commercially_active(uuid) to anon;

grant execute on function public.owner_portal_property_restricted(uuid) to anon;

grant execute on function public.confirm_plan_change(uuid,uuid[],uuid[],uuid[]) to anon;

grant execute on function public.set_scheduled_downgrade_selection(uuid,uuid[],uuid[],uuid[]) to anon;

grant execute on function public.provision_staff_member(uuid,citext,text,organization_member_role,property_access_mode,jsonb) to anon;

grant execute on function public.activate_staff_provision() to anon;

grant execute on function public.approve_application(uuid,uuid) to anon;

grant execute on function public.check_application_access_token_org_match() to anon;

grant execute on function public.seed_default_application_document_requirements(uuid) to anon;

grant execute on function public.create_application_access_token(uuid,text,text) to anon;

grant execute on function public.get_application_by_token(text) to anon;

grant execute on function public.record_application_document_upload(text,text,text,text,text,bigint,text) to anon;

grant execute on function public.check_lease_preparation_org_match() to anon;

grant execute on function public.check_tenant_acknowledgement_only() to anon;

grant execute on function public.check_lease_document_org_match() to anon;

grant execute on function public.acknowledge_lease_review(uuid) to anon;

grant execute on function public.send_lease(uuid) to anon;

grant execute on function public.check_applicant_whatsapp_consent_org_match() to anon;

grant execute on function public.submit_application_by_token(text,text,citext,text,date,text,text,text,numeric,integer,text,boolean,boolean,text) to anon;

grant execute on function public.lease_is_prepared_and_sent(uuid) to anon;

grant execute on function public.get_application_document_requirements_by_token(text) to anon;

grant execute on function public.write_lifecycle_audit_event(uuid,audit_actor_type,uuid,text,text,uuid,jsonb,jsonb) to anon;

grant execute on function public.match_bank_transaction_to_expense(uuid,uuid) to anon;

grant execute on function public.get_property_deletion_blockers(uuid) to anon;

grant execute on function public.hard_delete_property(uuid) to anon;

grant execute on function public.get_unit_deletion_blockers(uuid) to anon;

grant execute on function public.hard_delete_unit(uuid) to anon;

grant execute on function public.archive_unit(uuid) to anon;

grant execute on function public.restore_unit(uuid) to anon;

grant execute on function public.archive_property(uuid) to anon;

grant execute on function public.restore_property(uuid) to anon;

grant execute on function public.create_manual_invoice(uuid,uuid,uuid,date,date,text,text,text,jsonb) to anon;

grant execute on function public.update_manual_invoice(uuid,date,date,text,text,text,jsonb) to anon;

grant execute on function public.issue_manual_invoice(uuid) to anon;

grant execute on function public.mark_invoice_emailed(uuid) to anon;

grant execute on function public.generate_invoice_number(uuid) to anon;

grant execute on function public.set_invoice_number() to anon;

grant execute on function public.expire_stale_subscription_checkouts(integer) to anon;

grant execute on function public.recompute_rent_schedule_status(uuid) to anon;

grant execute on function public.record_invoice_payment(uuid,numeric,date,text,text,text,uuid) to anon;

grant execute on function public.reverse_invoice_payment(uuid,text) to anon;

grant execute on function public.link_bank_transaction_to_invoice_payment(uuid,uuid) to anon;

grant execute on function public.void_invoice(uuid,text) to anon;

grant execute on function public.validate_recurring_cost_unit_property() to anon;

grant execute on function public.set_recurring_property_cost(uuid,uuid,uuid,recurring_cost_type,numeric,date,text) to anon;

grant execute on function public.record_utility_reading(uuid,date,date,numeric,text,utility_reading_source,uuid,text,boolean) to anon;

grant execute on function public.set_monthly_budget(uuid,uuid,date,numeric) to anon;

grant execute on function public.distribute_annual_budget(uuid,uuid,integer,numeric) to anon;

grant execute on function public.budget_vs_actual(uuid,date) to anon;

grant execute on function public.confirm_payment_report(uuid) to anon;

grant execute on function public.infer_expense_category_code(text) to anon;

grant execute on function public.set_expense_category_code_default() to anon;

grant execute on function public.owner_financial_summary(uuid,date) to anon;

grant execute on function public.owner_portfolio_financial_summary(uuid,date) to anon;

grant execute on function public.prevent_upload_malware_scans_update() to anon;

grant execute on function public.storage_path_in_org(uuid,text) to anon;

grant execute on function public.can_read_property_utilities(uuid,uuid) to anon;

grant execute on function public.can_write_property_utilities(uuid,uuid) to anon;

grant execute on function public.validate_building_belongs_to_property() to anon;

grant execute on function public.validate_utility_meter_smart_fields() to anon;

grant execute on function public.validate_utility_scope_links() to anon;

grant execute on function public.validate_meter_supply_source() to anon;

grant execute on function public.protect_used_utility_tariff() to anon;

grant execute on function public.validate_utility_allocation_links() to anon;

grant execute on function public.protect_approved_utility_charge() to anon;

grant execute on function public.protect_approved_utility_statement() to anon;

grant execute on function public.validate_row_property_in_org() to anon;

grant execute on function public.validate_utility_reading_document() to anon;

grant execute on function public.release_utility_charges_from_invoice() to anon;

grant execute on function public.mirror_utility_reading_to_telemetry() to anon;

grant execute on function public.cemetery_today() to anon;

grant execute on function public.cemetery_sites_check_status() to anon;

grant execute on function public.cemetery_sales_before_insert() to anon;

grant execute on function public.cemetery_sales_before_update() to anon;

grant execute on function public.cemetery_payments_before_insert() to anon;

grant execute on function public.cemetery_payments_immutable() to anon;

grant execute on function public.cemetery_burials_before_insert() to anon;

grant execute on function public.cemetery_event_date() to anon;

grant execute on function public.cemetery_site_events_before_insert() to anon;

grant execute on function public.cemetery_site_events_immutable() to anon;

grant execute on function public.cemetery_sites_log_event() to anon;

grant execute on function public.cemetery_sales_log_event() to anon;

grant execute on function public.cemetery_burials_log_event() to anon;

grant execute on function public.cemetery_audit_trigger() to anon;

grant execute on function public.organizations_guard_controlled_columns() to anon;

grant execute on function public.cemetery_price_books_guard() to anon;

grant execute on function public.cemetery_price_contents_guard() to anon;

grant execute on function public.cemetery_people_guard() to anon;

grant execute on function public.cemetery_consents_stamp() to anon;

grant execute on function public.cemetery_consents_immutable() to anon;

grant execute on function public.cemetery_sales_holder_guard() to anon;

grant execute on function public.cemetery_ledger_immutable() to anon;

grant execute on function public.cemetery_documents_guard() to anon;

grant execute on function public.cemetery_templates_guard() to anon;

grant execute on function public.cemetery_rights_documents_guard() to anon;

grant execute on function public.cemetery_ledger_payment_evidence_guard() to anon;

grant execute on function public.cemetery_bank_tx_guard() to anon;

grant execute on function public.cemetery_messages_guard() to anon;

grant execute on function public.cemetery_public_enquiries_guard() to anon;

grant execute on function public.cemetery_fmt_money(numeric) to anon;

grant execute on function public.cemetery_month_name(date,text) to anon;

grant execute on function public.set_updated_at() to authenticated;

grant execute on function public.handle_new_user() to authenticated;

grant execute on function public.prevent_journal_entries_mutation() to authenticated;

grant execute on function public.prevent_journal_lines_mutation() to authenticated;

grant execute on function public.prevent_audit_events_mutation() to authenticated;

grant execute on function public.prevent_trust_ledger_entries_mutation() to authenticated;

grant execute on function public.check_tenant_invitation_org_match() to authenticated;

grant execute on function public.track_property_ownership_history() to authenticated;

grant execute on function public.grant_org_members_property_access() to authenticated;

grant execute on function public.grant_new_member_property_access() to authenticated;

grant execute on function public.log_audit_event_trigger() to authenticated;

grant execute on function public.sync_unit_status_from_lease() to authenticated;

grant execute on function public.check_owner_invitation_org_match() to authenticated;

grant execute on function public.sync_owner_property_access() to authenticated;

grant execute on function public.validate_maintenance_ticket_unit() to authenticated;

grant execute on function public.compliance_requirements_due_soon(integer) to authenticated;

grant execute on function public.compliance_requirements_overdue_unreminded() to authenticated;

grant execute on function public.check_application_access_token_org_match() to authenticated;

grant execute on function public.check_lease_preparation_org_match() to authenticated;

grant execute on function public.check_tenant_acknowledgement_only() to authenticated;

grant execute on function public.check_lease_document_org_match() to authenticated;

grant execute on function public.check_applicant_whatsapp_consent_org_match() to authenticated;

grant execute on function public.write_lifecycle_audit_event(uuid,audit_actor_type,uuid,text,text,uuid,jsonb,jsonb) to authenticated;

grant execute on function public.set_invoice_number() to authenticated;

grant execute on function public.expire_stale_subscription_checkouts(integer) to authenticated;

grant execute on function public.validate_recurring_cost_unit_property() to authenticated;

grant execute on function public.set_expense_category_code_default() to authenticated;

grant execute on function public.prevent_upload_malware_scans_update() to authenticated;

grant execute on function public.validate_building_belongs_to_property() to authenticated;

grant execute on function public.validate_utility_meter_smart_fields() to authenticated;

grant execute on function public.validate_utility_scope_links() to authenticated;

grant execute on function public.validate_meter_supply_source() to authenticated;

grant execute on function public.protect_used_utility_tariff() to authenticated;

grant execute on function public.validate_utility_allocation_links() to authenticated;

grant execute on function public.protect_approved_utility_charge() to authenticated;

grant execute on function public.protect_approved_utility_statement() to authenticated;

grant execute on function public.validate_row_property_in_org() to authenticated;

grant execute on function public.validate_utility_reading_document() to authenticated;

grant execute on function public.release_utility_charges_from_invoice() to authenticated;

grant execute on function public.mirror_utility_reading_to_telemetry() to authenticated;

grant execute on function public.cemetery_sites_check_status() to authenticated;

grant execute on function public.cemetery_sales_before_insert() to authenticated;

grant execute on function public.cemetery_sales_before_update() to authenticated;

grant execute on function public.cemetery_payments_before_insert() to authenticated;

grant execute on function public.cemetery_payments_immutable() to authenticated;

grant execute on function public.cemetery_burials_before_insert() to authenticated;

grant execute on function public.cemetery_site_events_before_insert() to authenticated;

grant execute on function public.cemetery_site_events_immutable() to authenticated;

grant execute on function public.cemetery_sites_log_event() to authenticated;

grant execute on function public.cemetery_sales_log_event() to authenticated;

grant execute on function public.cemetery_burials_log_event() to authenticated;

grant execute on function public.cemetery_audit_trigger() to authenticated;

grant execute on function public.organizations_guard_controlled_columns() to authenticated;

grant execute on function public.cemetery_price_books_guard() to authenticated;

grant execute on function public.cemetery_price_contents_guard() to authenticated;

grant execute on function public.cemetery_people_guard() to authenticated;

grant execute on function public.cemetery_consents_stamp() to authenticated;

grant execute on function public.cemetery_consents_immutable() to authenticated;

grant execute on function public.cemetery_sales_holder_guard() to authenticated;

grant execute on function public.cemetery_ledger_immutable() to authenticated;

grant execute on function public.cemetery_documents_guard() to authenticated;

grant execute on function public.cemetery_templates_guard() to authenticated;

grant execute on function public.cemetery_rights_documents_guard() to authenticated;

grant execute on function public.cemetery_ledger_payment_evidence_guard() to authenticated;

grant execute on function public.cemetery_bank_tx_guard() to authenticated;

grant execute on function public.cemetery_messages_guard() to authenticated;

grant execute on function public.cemetery_public_enquiries_guard() to authenticated;

alter default privileges for role postgres grant execute on functions to public;
alter default privileges for role postgres in schema public grant execute on functions to anon;
-- The helper functions are dropped last (policies restored above no longer reference them).
drop function if exists public.caller_accessible_lease_ids(public.property_role);
drop function if exists public.caller_accessible_property_ids(public.property_role);
drop function if exists public.has_property_operations_write(uuid);
drop function if exists public.has_lease_finance_write(uuid);
drop function if exists public.has_property_finance_write(uuid);
drop function if exists public.has_lease_property_access(uuid, public.property_role);
drop function if exists public.lease_property_id(uuid);
delete from supabase_migrations.schema_migrations where version = '20260101000220';
commit;
