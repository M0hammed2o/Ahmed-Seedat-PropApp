-- 230: serialise cemetery maintenance billing per organisation and month.
--
-- Found 2026-11-24 by lib/cemetery/__tests__/jobs.concurrency.integration.test.ts: two overlapping daily runs
-- never produced a duplicate invoice (unique (maintenance_plan_id, billing_period), migration 193), but the
-- second run's insert failed with 23505, which rolled back that organisation's billing run and reported the
-- daily job as failed. The function body is unchanged from 205 apart from the advisory lock. Each statement in
-- the function takes a fresh snapshot, so after the lock is granted the existing "already invoiced" check sees
-- the first run's committed invoices. Grants are unchanged (CREATE OR REPLACE keeps them).

create or replace function public.cemetery_run_maintenance_billing(p_org_id uuid, p_period date)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_period date := date_trunc('month', p_period)::date;
  v_plan public.cemetery_maintenance_plans%rowtype;
  v_sale_id uuid;
  v_created integer := 0;
  v_months integer;
  v_line jsonb;
  v_terms integer;
begin
  perform public.cemetery_require_role(p_org_id, 'manager');
  -- 230: one billing run per organisation and month at a time. An overlapping run (a retried cron, a manual
  -- run during the scheduled one) now waits, then sees the committed invoices and skips them, instead of
  -- failing on unique (maintenance_plan_id, billing_period) and rolling back its whole run.
  perform pg_advisory_xact_lock(hashtextextended('cemetery_maintenance_billing:' || p_org_id::text || ':' || v_period::text, 0));
  if v_period > date_trunc('month', public.cemetery_today())::date then
    raise exception 'cemetery_future_period: a future month cannot be billed yet' using errcode = '22023';
  end if;
  select coalesce(default_payment_terms_days, 30) into v_terms from public.cemetery_pricing_settings where org_id = p_org_id;
  for v_plan in
    select * from public.cemetery_maintenance_plans
     where org_id = p_org_id and status = 'active' and site_id is not null and start_date <= v_period
       and (end_date is null or end_date >= v_period)
  loop
    v_months := (extract(year from v_period) - extract(year from v_plan.start_date))::int * 12
                + (extract(month from v_period) - extract(month from v_plan.start_date))::int;
    continue when (v_plan.frequency = 'quarterly' and v_months % 3 <> 0)
               or (v_plan.frequency = 'annually' and v_months % 12 <> 0);
    select s.id into v_sale_id from public.cemetery_sales s
     where s.site_id = v_plan.site_id and s.status = 'active'
       and s.id = v_plan.confirmed_sale_id and s.holder_purchaser_id = v_plan.confirmed_holder_id
       and (v_plan.responsible_basis <> 'rights_holder' or s.holder_purchaser_id = v_plan.purchaser_id);
    continue when v_sale_id is null;
    continue when exists (select 1 from public.cemetery_purchasers p where p.id = v_plan.purchaser_id and p.archived_at is not null);
    continue when exists (select 1 from public.cemetery_plot_designations d where d.site_id = v_plan.site_id and d.ended_at is null);
    continue when exists (select 1 from public.cemetery_invoices where maintenance_plan_id = v_plan.id and billing_period = v_period);
    v_line := jsonb_build_object('description', v_plan.description || ' — ' || to_char(v_period, 'FMMonth YYYY'),
                                 'quantity', 1, 'unit_amount', v_plan.amount, 'tax_treatment', v_plan.tax_treatment,
                                 'category', 'maintenance')
              || public.cemetery_price_manual_line(p_org_id, v_plan.amount, v_plan.tax_treatment::text);
    perform public.cemetery_insert_invoice(p_org_id, 'invoice', v_plan.purchaser_id, null, v_sale_id, null, v_plan.id,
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
