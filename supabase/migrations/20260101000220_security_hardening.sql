-- SECURITY HARDENING: SEC-02, SEC-03, SEC-04, SEC-05 (docs/WHATSAPP_AI_AUDIT.md, 2026-11-22).
--
-- SEC-02 (High) -- property-level isolation for financial data.
--   Migration 101 applied has_property_access() to tenants, inspections, compliance and levies, and
--   064-070 to properties/units/leases/documents/expenses. The core money tables were never cut
--   over: invoices, invoice_payments, rent_schedules, property_budgets, payments, bills,
--   recurring_property_costs and trust_ledgers were readable (and writable) by any org member with
--   the org role, whatever their property_access_mode. The financial-summary functions and the
--   invoice/budget definer functions checked only the org role too. A staff member restricted to
--   Property A could therefore read Property B's rent, payments and expenses totals, and record or
--   reverse payments on Property B's invoices.
--   Additionally set_monthly_budget() never checked that p_property_id belongs to p_org_id; its
--   upsert is keyed on (property_id, month), so an accountant of ANY org could overwrite another
--   org's budget row for a known property id (cross-organisation write).
--
--   Fix: the same has_property_access() primitive, applied to those tables and functions.
--   * Reads need any property_access row on the property (read_only), exactly like expenses.
--   * Money writes need the 'accountant' (administrator passes) or 'owner' property role, exactly
--     like the expenses write policy. Agent-level writes (rent schedules, bills, payments, lease
--     tenants) need 'property_manager' or 'owner'.
--   * Members in property_access_mode 'all' are auto-granted 'administrator' on every property of
--     the org (084), so their behaviour is unchanged; only 'selected' members are narrowed.
--   * Tenant self-service policies are untouched.
--
-- SEC-03 (Medium) -- check_rate_limit() was EXECUTE-able by anon with any bucket key, so anyone
--   holding the public anon key could exhaust another user's bucket. The application limiter now
--   always uses the service-role client (apps/admin/lib/rateLimit.ts). The REVOKE itself is in
--   migration 222, applied AFTER the new application code is live: the code running today calls
--   the limiter with the caller's own client, and revoking first would make public rate-limited
--   routes fail (503) until the deploy. This file therefore leaves check_rate_limit untouched.
--
-- SEC-04 (Medium) -- tenants_update_self (056) let a tenant rewrite ANY column of their own row
--   through PostgREST (full_name, status, id_number_ref, org_id, user_id). A guard trigger now
--   allows a tenant editing their own row to change only email and phone -- the columns the
--   tenant-portal profile route writes. Any column added later is denied by default.
--
-- SEC-05 (Medium) -- see the section at the end of this file.
--
-- Rollback: supabase/rollback/20260101000220_down.sql restores the previous policies, function
-- bodies and grants.

-- ============================================================
-- SEC-02 helpers
-- ============================================================

create or replace function public.lease_property_id(p_lease_id uuid)
returns uuid
language sql
stable
security definer
set search_path = public
as $$
  select u.property_id
  from public.leases l
  join public.units u on u.id = l.unit_id
  where l.id = p_lease_id;
$$;

create or replace function public.has_lease_property_access(
  p_lease_id uuid,
  p_min_role public.property_role default 'read_only'
)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  -- has_property_access(null, ...) is false, so an unknown lease fails closed.
  select coalesce(public.has_property_access(public.lease_property_id(p_lease_id), p_min_role), false);
$$;

create or replace function public.has_property_finance_write(p_property_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select public.has_property_access(p_property_id, 'accountant')
      or public.has_property_access(p_property_id, 'owner');
$$;

create or replace function public.has_lease_finance_write(p_lease_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(public.has_property_finance_write(public.lease_property_id(p_lease_id)), false);
$$;

create or replace function public.has_property_operations_write(p_property_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select public.has_property_access(p_property_id, 'property_manager')
      or public.has_property_access(p_property_id, 'owner');
$$;

-- Set-based variants for READ policies (performance). A per-row call of has_lease_property_access()
-- costs ~10 ms per row on p0 (two security-definer calls and three joins each): listing a
-- 444-invoice organisation took 4.7 s and the API hit the 8 s statement timeout. These return the
-- caller's accessible property / lease ids ONCE per statement; policies use
-- `x in (select public.caller_accessible_…())`, which the planner runs as a single hashed subplan.
-- Same rules as has_property_access(): any property_access row for read_only, the role mapping for
-- the others, and an open support session for read_only.
create or replace function public.caller_accessible_property_ids(p_min_role public.property_role default 'read_only')
returns setof uuid
language sql
stable
security definer
set search_path = public
as $$
  select pa.property_id
  from public.property_access pa
  where pa.user_id = auth.uid()
    and (
      case p_min_role
        when 'read_only' then true
        when 'owner' then pa.property_role in ('owner', 'administrator')
        when 'property_manager' then pa.property_role in ('property_manager', 'administrator')
        when 'accountant' then pa.property_role in ('accountant', 'administrator')
        when 'maintenance_manager' then pa.property_role in ('maintenance_manager', 'administrator')
        when 'administrator' then pa.property_role = 'administrator'
      end
    )
  union
  select p.id
  from public.properties p
  join public.support_access_sessions sas on sas.org_id = p.org_id
  where p_min_role = 'read_only'
    and sas.ended_at is null
    and sas.platform_admin_id = public.caller_platform_admin_id();
$$;

create or replace function public.caller_accessible_lease_ids(p_min_role public.property_role default 'read_only')
returns setof uuid
language sql
stable
security definer
set search_path = public
as $$
  select l.id
  from public.leases l
  join public.units u on u.id = l.unit_id
  where u.property_id in (select public.caller_accessible_property_ids(p_min_role));
$$;

-- These are RLS predicates (used in the policies below). Like has_org_role(), they key on
-- auth.uid() and return false for anon, so they keep the default grants: revoking anon would turn
-- an anonymous table read into a permission error instead of an empty result (see SEC-05 below).
-- lease_property_id() maps a lease id to its property id; it reveals nothing without the lease id.

-- ============================================================
-- SEC-02 policies
-- ============================================================

-- invoices
drop policy if exists invoices_select_org_member on public.invoices;
create policy invoices_select_org_member on public.invoices for select
  using (public.has_org_role(org_id, 'viewer') and lease_id in (select public.caller_accessible_lease_ids('read_only')));
drop policy if exists invoices_insert_accountant_plus on public.invoices;
create policy invoices_insert_accountant_plus on public.invoices for insert
  with check (public.has_org_role(org_id, 'accountant') and public.has_lease_finance_write(lease_id));
drop policy if exists invoices_update_draft_accountant_plus on public.invoices;
create policy invoices_update_draft_accountant_plus on public.invoices for update
  using (public.has_org_role(org_id, 'accountant') and status = 'draft' and public.has_lease_finance_write(lease_id))
  with check (public.has_org_role(org_id, 'accountant') and status = 'draft' and public.has_lease_finance_write(lease_id));

-- invoice_payments
drop policy if exists invoice_payments_select_org_member on public.invoice_payments;
create policy invoice_payments_select_org_member on public.invoice_payments for select
  using (exists (
    select 1 from public.invoices i
    where i.id = invoice_payments.invoice_id
      and public.has_org_role(i.org_id, 'viewer')
      and i.lease_id in (select public.caller_accessible_lease_ids('read_only'))
  ));
drop policy if exists invoice_payments_insert_issued_accountant_plus on public.invoice_payments;
create policy invoice_payments_insert_issued_accountant_plus on public.invoice_payments for insert
  with check (exists (
    select 1 from public.invoices i
    where i.id = invoice_payments.invoice_id
      and i.org_id = invoice_payments.org_id
      and i.tenant_id = invoice_payments.tenant_id
      and public.has_org_role(i.org_id, 'accountant')
      and public.has_lease_finance_write(i.lease_id)
      and i.status = 'issued'
      and i.voided_at is null
  ));

-- rent_schedules
drop policy if exists rent_schedules_select_org_member on public.rent_schedules;
create policy rent_schedules_select_org_member on public.rent_schedules for select
  using (public.has_org_role(org_id, 'viewer') and lease_id in (select public.caller_accessible_lease_ids('read_only')));
drop policy if exists rent_schedules_write_agent_plus on public.rent_schedules;
create policy rent_schedules_write_agent_plus on public.rent_schedules for all
  using (public.has_org_role(org_id, 'agent')
         and public.has_property_operations_write(public.lease_property_id(lease_id)))
  with check (public.has_org_role(org_id, 'agent')
         and public.has_property_operations_write(public.lease_property_id(lease_id)));
drop policy if exists rent_schedules_write_accountant_plus on public.rent_schedules;
create policy rent_schedules_write_accountant_plus on public.rent_schedules for all
  using (public.has_org_role(org_id, 'accountant') and public.has_lease_finance_write(lease_id))
  with check (public.has_org_role(org_id, 'accountant') and public.has_lease_finance_write(lease_id));

-- property_budgets
drop policy if exists property_budgets_select_org_member on public.property_budgets;
create policy property_budgets_select_org_member on public.property_budgets for select
  using (public.has_org_role(org_id, 'viewer') and property_id in (select public.caller_accessible_property_ids('read_only')));
drop policy if exists property_budgets_write_accountant_plus on public.property_budgets;
create policy property_budgets_write_accountant_plus on public.property_budgets for all
  using (public.has_org_role(org_id, 'accountant') and public.has_property_finance_write(property_id))
  with check (public.has_org_role(org_id, 'accountant') and public.has_property_finance_write(property_id));

-- payments (legacy; property_id is nullable -- org-level rows carry no property to protect)
drop policy if exists payments_select_org_member on public.payments;
create policy payments_select_org_member on public.payments for select
  using (public.has_org_role(org_id, 'viewer')
         and (property_id is null or property_id in (select public.caller_accessible_property_ids('read_only'))));
drop policy if exists payments_write_agent_plus on public.payments;
create policy payments_write_agent_plus on public.payments for all
  using (public.has_org_role(org_id, 'agent')
         and (property_id is null or public.has_property_operations_write(property_id)))
  with check (public.has_org_role(org_id, 'agent')
         and (property_id is null or public.has_property_operations_write(property_id)));

-- bills
drop policy if exists bills_select_org_member on public.bills;
create policy bills_select_org_member on public.bills for select
  using (public.has_org_role(org_id, 'viewer') and property_id in (select public.caller_accessible_property_ids('read_only')));
drop policy if exists bills_write_agent_plus on public.bills;
create policy bills_write_agent_plus on public.bills for all
  using (public.has_org_role(org_id, 'agent') and public.has_property_operations_write(property_id))
  with check (public.has_org_role(org_id, 'agent') and public.has_property_operations_write(property_id));

-- recurring_property_costs
drop policy if exists recurring_property_costs_select_org_member on public.recurring_property_costs;
create policy recurring_property_costs_select_org_member on public.recurring_property_costs for select
  using (public.has_org_role(org_id, 'viewer') and property_id in (select public.caller_accessible_property_ids('read_only')));
drop policy if exists recurring_property_costs_write_accountant_plus on public.recurring_property_costs;
create policy recurring_property_costs_write_accountant_plus on public.recurring_property_costs for all
  using (public.has_org_role(org_id, 'accountant') and public.has_property_finance_write(property_id))
  with check (public.has_org_role(org_id, 'accountant') and public.has_property_finance_write(property_id));

-- trust_ledgers
drop policy if exists trust_ledgers_select_org_member on public.trust_ledgers;
create policy trust_ledgers_select_org_member on public.trust_ledgers for select
  using (public.has_org_role(org_id, 'viewer') and lease_id in (select public.caller_accessible_lease_ids('read_only')));
drop policy if exists trust_ledgers_write_accountant_plus on public.trust_ledgers;
create policy trust_ledgers_write_accountant_plus on public.trust_ledgers for all
  using (public.has_org_role(org_id, 'accountant') and public.has_lease_finance_write(lease_id))
  with check (public.has_org_role(org_id, 'accountant') and public.has_lease_finance_write(lease_id));

-- payment_reports / cash_receipts: SELECT and INSERT were already property-scoped; UPDATE was not.
drop policy if exists payment_reports_update_accountant_plus on public.payment_reports;
create policy payment_reports_update_accountant_plus on public.payment_reports for update
  using (public.has_org_role(org_id, 'accountant') and public.has_property_finance_write(property_id))
  with check (public.has_org_role(org_id, 'accountant') and public.has_property_finance_write(property_id));
drop policy if exists cash_receipts_update_accountant_plus on public.cash_receipts;
create policy cash_receipts_update_accountant_plus on public.cash_receipts for update
  using (public.has_org_role(org_id, 'accountant') and public.has_property_finance_write(property_id))
  with check (public.has_org_role(org_id, 'accountant') and public.has_property_finance_write(property_id));

-- lease_tenants (who rents which unit)
drop policy if exists lease_tenants_select_org_member on public.lease_tenants;
create policy lease_tenants_select_org_member on public.lease_tenants for select
  using (exists (
    select 1 from public.leases l
    where l.id = lease_tenants.lease_id
      and public.has_org_role(l.org_id, 'viewer')
      and l.id in (select public.caller_accessible_lease_ids('read_only'))
  ));
drop policy if exists lease_tenants_write_agent_plus on public.lease_tenants;
create policy lease_tenants_write_agent_plus on public.lease_tenants for all
  using (exists (
    select 1 from public.leases l
    where l.id = lease_tenants.lease_id
      and public.has_org_role(l.org_id, 'agent')
      and public.has_property_operations_write(public.lease_property_id(l.id))
  ))
  with check (exists (
    select 1 from public.leases l
    where l.id = lease_tenants.lease_id
      and public.has_org_role(l.org_id, 'agent')
      and public.has_property_operations_write(public.lease_property_id(l.id))
  ));

-- property ownership (shares are financial data)
drop policy if exists property_owners_select_org_member on public.property_owners;
create policy property_owners_select_org_member on public.property_owners for select
  using (exists (
    select 1 from public.owners o
    where o.id = property_owners.owner_id
      and public.has_org_role(o.org_id, 'viewer')
      and property_owners.property_id in (select public.caller_accessible_property_ids('read_only'))
  ));
drop policy if exists property_ownership_history_select_org_member on public.property_ownership_history;
create policy property_ownership_history_select_org_member on public.property_ownership_history for select
  using (exists (
    select 1 from public.owners o
    where o.id = property_ownership_history.owner_id
      and public.has_org_role(o.org_id, 'viewer')
      and property_ownership_history.property_id in (select public.caller_accessible_property_ids('read_only'))
  ));

-- ============================================================
-- SEC-02 functions
-- ============================================================
-- owner_financial_summary: property-level check (SEC-02).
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
  if not public.has_property_access(p_property_id, 'read_only') then
    raise exception 'Caller does not have access to this property''s financial summary' using errcode = '42501';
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

-- owner_portfolio_financial_summary: totals cover only properties the caller can access (SEC-02).
-- Members in 'all' mode hold administrator access to every property, so their totals are unchanged.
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
    select id from public.properties
    where org_id = p_org_id and public.has_property_access(id, 'read_only')
  ),
  -- Archived properties keep contributing to the MONEY figures below (rent and expenses that
  -- really happened before archival must not vanish from a month's totals), but they must not
  -- inflate the portfolio COUNT -- see property_count at the end of this query.
  active_org_properties as (
    select id from public.properties
    where org_id = p_org_id and status <> 'archived' and public.has_property_access(id, 'read_only')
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
-- issue_manual_invoice: property-access check added after the existing org-role check (SEC-02).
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
  if not public.has_lease_finance_write(v_invoice.lease_id) then
    raise exception 'Caller does not have access to this property''s finances' using errcode = '42501';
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

-- mark_invoice_emailed: property-access check added after the existing org-role check (SEC-02).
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
  if not public.has_lease_finance_write(v_invoice.lease_id) then
    raise exception 'Caller does not have access to this property''s finances' using errcode = '42501';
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

-- record_invoice_payment: property-access check added after the existing org-role check (SEC-02).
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
  if not public.has_lease_finance_write(v_invoice.lease_id) then
    raise exception 'Caller does not have access to this property''s finances' using errcode = '42501';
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

-- reverse_invoice_payment: property-access check added after the existing org-role check (SEC-02).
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
  if not public.has_lease_finance_write(v_invoice.lease_id) then
    raise exception 'Caller does not have access to this property''s finances' using errcode = '42501';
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

-- void_invoice: property-access check added after the existing org-role check (SEC-02).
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
  if not public.has_lease_finance_write(v_invoice.lease_id) then
    raise exception 'Caller does not have access to this property''s finances' using errcode = '42501';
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

-- link_bank_transaction_to_invoice_payment: property-access check added after the existing org-role check (SEC-02).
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
  if not public.has_lease_finance_write((select i.lease_id from public.invoices i where i.id = v_payment.invoice_id)) then
    raise exception 'Caller does not have access to this property''s finances' using errcode = '42501';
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

-- create_tenant_invitation: property-access check added after the existing org-role check (SEC-02).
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
  if not public.has_tenant_property_access(p_tenant_id, 'property_manager') then
    raise exception 'Caller does not have access to this tenant''s property' using errcode = '42501';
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

-- budget_vs_actual: property-access check added after the existing org-role check (SEC-02).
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
  if not public.has_property_access(p_property_id, 'read_only') then
    raise exception 'Caller does not have access to this property''s budget' using errcode = '42501';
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

-- set_monthly_budget: property-access check added after the existing org-role check (SEC-02).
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
  -- The property must belong to p_org_id: the upsert below is keyed on (property_id, month), so
  -- without this an accountant of one org could overwrite another org's budget row.
  if not exists (select 1 from public.properties p where p.id = p_property_id and p.org_id = p_org_id) then
    raise exception 'Property not found in this organization' using errcode = '42501';
  end if;
  if not public.has_property_finance_write(p_property_id) then
    raise exception 'Caller does not have access to this property''s finances' using errcode = '42501';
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
  -- SEC-05: counts of another org's units/applications/leases must not be readable by id.
  if auth.role() is distinct from 'service_role'
     and not public.has_property_access(p_property_id, 'read_only') then
    raise exception 'Caller does not have access to this property' using errcode = '42501';
  end if;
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
  -- SEC-05: same guard as get_property_deletion_blockers.
  if auth.role() is distinct from 'service_role'
     and not public.has_property_access((select u.property_id from public.units u where u.id = p_unit_id), 'read_only') then
    raise exception 'Caller does not have access to this unit' using errcode = '42501';
  end if;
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
  -- SEC-02: the property must belong to p_org_id (the retire step below updates rows by
  -- property_id only), and the caller needs finance access to it.
  if not exists (select 1 from public.properties p where p.id = p_property_id and p.org_id = p_org_id) then
    raise exception 'Property not found in this organization' using errcode = '42501';
  end if;
  if not public.has_property_finance_write(p_property_id) then
    raise exception 'Caller does not have access to this property''s finances' using errcode = '42501';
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

-- ============================================================
-- SEC-04: tenants may change only their own contact columns
-- ============================================================

create or replace function public.guard_tenant_self_update()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  -- Service role, jobs and staff are not restricted here (their writes are governed by RLS and the
  -- application). The guard applies only when the caller is the tenant on this row and is not also
  -- staff with write access to the tenant.
  if auth.uid() is null or old.user_id is distinct from auth.uid() then
    return new;
  end if;
  if public.has_org_role(old.org_id, 'agent')
     and public.has_tenant_property_access(old.id, 'property_manager') then
    return new;
  end if;
  if (to_jsonb(new) - 'email' - 'phone' - 'updated_at')
     is distinct from (to_jsonb(old) - 'email' - 'phone' - 'updated_at') then
    raise exception 'tenant_self_update_forbidden: tenants may only change email and phone'
      using errcode = '42501';
  end if;
  return new;
end;
$$;

revoke execute on function public.guard_tenant_self_update() from public, anon, authenticated;

drop trigger if exists guard_tenant_self_update on public.tenants;
create trigger guard_tenant_self_update
  before update on public.tenants
  for each row execute function public.guard_tenant_self_update();

-- ============================================================
-- SEC-05: least-privilege EXECUTE for the public (anon) role
-- ============================================================
--
-- Before this migration 195 functions in public (95 security-definer, 63 trigger, 37 invoker; p0
-- catalog, 2026-11-22) were EXECUTE-able with the public anon key, because migration 024 / the Supabase default ACL
-- grant EXECUTE on every new function to anon, and PostgreSQL grants it to PUBLIC by default.
-- Triage (docs/SECURITY_HARDENING_2026-11-22.md) found, besides the ones fixed above:
--   * compliance_requirements_due_soon / compliance_requirements_overdue_unreminded: no guard --
--     anyone could read every organisation's compliance requirements (cross-org read, SEC-01 class).
--   * expire_stale_subscription_checkouts: no guard -- anyone could expire pending checkouts.
--   * write_lifecycle_audit_event: no guard -- anyone could insert forged audit_events rows into any
--     organisation's audit log (now: callers must belong to the org and may only name themselves).
--   * get_property_deletion_blockers / get_unit_deletion_blockers: counts readable for any id.
-- The rest check auth.uid()/has_org_role internally and fail for anon, but none needs anon.
--
-- Rule applied here (fail closed):
--   1. anon (and PUBLIC) lose EXECUTE on every function in public, EXCEPT
--      a. functions owned by an extension (citext operators etc.),
--      b. functions referenced by an RLS policy (they are evaluated while anon queries a table and
--         all key on auth.uid(), so they return false/empty for anon), and
--      c. the token-based public endpoints the unauthenticated apply / invitation pages call.
--   2. Where authenticated or service_role had EXECUTE only through PUBLIC, it is granted
--      explicitly first, so signed-in behaviour is unchanged.
--   3. Internal functions lose EXECUTE for authenticated too (public sign-up makes
--      "authenticated" effectively public): the job functions above and every trigger function
--      (triggers fire regardless of EXECUTE). The audit writer keeps authenticated but checks its
--      caller (below).
--   4. Default privileges: new functions created by postgres are no longer EXECUTE-able by PUBLIC
--      or anon. A new public endpoint must be granted to anon explicitly, and
--      supabase/tests/function_privileges_allowlist.test.sql fails until it is on the allow-list.

do $$
declare
  r record;
  v_public_endpoints text[] := array[
    'get_application_by_token',
    'get_application_document_requirements_by_token',
    'record_application_document_upload',
    'submit_application_by_token',
    'get_tenant_invitation_context',
    -- SEC-03: revoked by migration 222 after the application deploy (see the header).
    'check_rate_limit'
  ];
begin
  for r in
    select p.oid, p.oid::regprocedure as sig, p.proname
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.prokind = 'f'
      and has_function_privilege('anon', p.oid, 'execute')
      and not exists (select 1 from pg_depend d where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')
      and p.proname <> all (v_public_endpoints)
      and not exists (
        select 1 from pg_policies pol
        where (coalesce(pol.qual, '') || ' ' || coalesce(pol.with_check, '')) ~ ('\m' || p.proname || '\(')
      )
  loop
    if has_function_privilege('authenticated', r.oid, 'execute') then
      execute format('grant execute on function %s to authenticated', r.sig);
    end if;
    execute format('grant execute on function %s to service_role', r.sig);
    execute format('revoke execute on function %s from public, anon', r.sig);
  end loop;
end $$;

-- Internal-only functions: service role (and the definer functions that call them) only.
revoke execute on function public.compliance_requirements_due_soon(integer) from public, anon, authenticated;
revoke execute on function public.compliance_requirements_overdue_unreminded() from public, anon, authenticated;
revoke execute on function public.expire_stale_subscription_checkouts(integer) from public, anon, authenticated;
grant execute on function public.compliance_requirements_due_soon(integer) to service_role;
grant execute on function public.compliance_requirements_overdue_unreminded() to service_role;
grant execute on function public.expire_stale_subscription_checkouts(integer) to service_role;

-- write_lifecycle_audit_event() is called by INVOKER business functions (approve_application,
-- record_cash_receipt, end_lease, generate_owner_statements, ...) that run as the signed-in user,
-- so authenticated must keep EXECUTE. Instead of trusting its arguments it now checks them: the
-- service role and direct database sessions may write anything; any other API caller must belong to the organisation (member, tenant or
-- owner) and may only record THEMSELVES as the actor. Every existing caller passes auth.uid().
create or replace function public.write_lifecycle_audit_event(
  p_org_id uuid,
  p_actor_type public.audit_actor_type,
  p_actor_user_id uuid,
  p_action text,
  p_entity_type text,
  p_entity_id uuid,
  p_after jsonb default null,
  p_before jsonb default null
)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  -- Client roles are checked (PostgREST sets role anon/authenticated per request; the setting is
  -- not changed by SECURITY DEFINER). The service role and a direct database session
  -- (migrations, pg_cron, an operator's psql: role 'none') are already fully trusted.
  if coalesce(current_setting('role', true), 'none') in ('anon', 'authenticated') then
    if auth.uid() is null
       or p_actor_user_id is distinct from auth.uid()
       or not (
         public.has_org_role(p_org_id, 'viewer')
         or exists (select 1 from public.tenants t where t.org_id = p_org_id and t.user_id = auth.uid())
         or exists (select 1 from public.owners o where o.org_id = p_org_id and o.user_id = auth.uid())
       ) then
      raise exception 'audit_write_forbidden' using errcode = '42501';
    end if;
  end if;
  insert into public.audit_events (org_id, actor_type, actor_user_id, action, entity_type, entity_id, before, after)
  values (p_org_id, p_actor_type, p_actor_user_id, p_action, p_entity_type, p_entity_id, p_before, p_after);
end;
$$;
revoke execute on function public.write_lifecycle_audit_event(uuid, public.audit_actor_type, uuid, text, text, uuid, jsonb, jsonb) from public, anon;
grant execute on function public.write_lifecycle_audit_event(uuid, public.audit_actor_type, uuid, text, text, uuid, jsonb, jsonb) to authenticated, service_role;

do $$
declare
  r record;
begin
  for r in
    select p.oid::regprocedure as sig
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.prorettype = 'trigger'::regtype
      and not exists (select 1 from pg_depend d where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')
  loop
    execute format('revoke execute on function %s from public, anon, authenticated', r.sig);
  end loop;
end $$;

-- Future functions: closed by default.
alter default privileges for role postgres revoke execute on functions from public;
alter default privileges for role postgres in schema public revoke execute on functions from anon;
