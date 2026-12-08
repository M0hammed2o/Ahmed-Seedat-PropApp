-- ROLLBACK of migration 202 (plot-level maintenance and collections). NOT a migration: run by hand, as one transaction
-- (psql -1 -v ON_ERROR_STOP=1 -f ...), with the pre-202 app code. Refuses while site-linked plans or contact-log rows
-- exist (they would lose their meaning); end or review them first. Invoices already raised are untouched.

do $$
begin
  if exists (select 1 from public.cemetery_maintenance_plans where site_id is not null)
     or exists (select 1 from public.cemetery_collection_contacts) then
    raise exception 'Rollback refused: plot-linked maintenance plans or collection contacts exist.';
  end if;
end $$;

drop function if exists public.cemetery_arrears(date);
drop function if exists public.cemetery_maintenance_reconciliation(uuid);
drop function if exists public.cemetery_set_maintenance_payer(uuid, uuid, text);
drop function if exists public.cemetery_confirm_maintenance_plans(uuid[], text);
drop function if exists public.cemetery_enrol_maintenance(uuid, numeric, date, text, boolean, public.cemetery_tax_treatment);
drop table if exists public.cemetery_collection_contacts;
drop function if exists public.cemetery_collection_contacts_stamp();

drop trigger if exists cemetery_maintenance_plan_guard on public.cemetery_maintenance_plans;
drop function if exists public.cemetery_maintenance_plan_guard();
drop index if exists public.cemetery_maintenance_plans_one_per_site;
alter table public.cemetery_maintenance_plans drop constraint if exists cemetery_maintenance_plans_status_check;
alter table public.cemetery_maintenance_plans add constraint cemetery_maintenance_plans_status_check
  check (status in ('active', 'suspended', 'ended'));
alter table public.cemetery_maintenance_plans
  drop constraint if exists cemetery_maintenance_plans_site_basis,
  drop constraint if exists cemetery_maintenance_plans_site_fk,
  drop column if exists responsible_note,
  drop column if exists responsible_confirmed_by,
  drop column if exists responsible_confirmed_at,
  drop column if exists responsible_basis,
  drop column if exists site_id;
-- Restore the pre-202 billing run (202's version reads the dropped site_id column). Verbatim from 20260101000193_cemetery_ledger.sql:
create or replace function public.cemetery_run_maintenance_billing(p_org_id uuid, p_period date)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_period date := date_trunc('month', p_period)::date;
  v_plan public.cemetery_maintenance_plans%rowtype;
  v_created integer := 0;
  v_months integer;
  v_line jsonb;
  v_terms integer;
begin
  -- The service role passes for module-enabled organisations only (checked in cemetery_require_role).
  perform public.cemetery_require_role(p_org_id, 'manager');
  if v_period > date_trunc('month', public.cemetery_today())::date then
    raise exception 'cemetery_future_period: a future month cannot be billed yet' using errcode = '22023';
  end if;
  select coalesce(default_payment_terms_days, 30) into v_terms from public.cemetery_pricing_settings where org_id = p_org_id;
  for v_plan in
    select * from public.cemetery_maintenance_plans
     where org_id = p_org_id and status = 'active' and start_date <= v_period
       and (end_date is null or end_date >= v_period)
  loop
    v_months := (extract(year from v_period) - extract(year from v_plan.start_date))::int * 12
                + (extract(month from v_period) - extract(month from v_plan.start_date))::int;
    continue when (v_plan.frequency = 'quarterly' and v_months % 3 <> 0)
               or (v_plan.frequency = 'annually' and v_months % 12 <> 0);
    continue when exists (select 1 from public.cemetery_invoices where maintenance_plan_id = v_plan.id and billing_period = v_period);
    v_line := jsonb_build_object('description', v_plan.description || ' — ' || to_char(v_period, 'FMMonth YYYY'),
                                 'quantity', 1, 'unit_amount', v_plan.amount, 'tax_treatment', v_plan.tax_treatment,
                                 'category', 'maintenance')
              || public.cemetery_price_manual_line(p_org_id, v_plan.amount, v_plan.tax_treatment::text);
    perform public.cemetery_insert_invoice(p_org_id, 'invoice', v_plan.purchaser_id, null, v_plan.sale_id, null, v_plan.id,
                                           v_period, 'maintenance', null, greatest(v_period, v_plan.start_date),
                                           greatest(v_period, v_plan.start_date) + coalesce(v_terms, 30), null, null, null,
                                           jsonb_build_array(v_line));
    v_created := v_created + 1;
  end loop;
  insert into public.cemetery_billing_runs (org_id, kind, period, invoices_created, started_by)
  values (p_org_id, 'maintenance', v_period, v_created, auth.uid());
  return v_created;
end;
$$;
