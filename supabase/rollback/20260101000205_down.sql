-- ROLLBACK of migration 205 (maintenance billing hardening). NOT a migration: run by hand, as one transaction
-- (psql -1 -v ON_ERROR_STOP=1 -f ...), with the pre-205 app code. Restores the 202/203 (and, for the older create
-- function, 193) function bodies verbatim and drops the confirmation snapshot. Plans, designations, contacts and
-- invoices are untouched. NOTE: this re-opens verifier findings F1-F7; plans created while 205 was live remain
-- plot-linked and pending/active as they were.
drop trigger if exists cemetery_designation_guard on public.cemetery_plot_designations;
drop function if exists public.cemetery_designation_guard();

-- Verbatim from 20260101000202_cemetery_plot_maintenance_and_collections.sql:
create or replace function public.cemetery_maintenance_plan_guard()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_sale public.cemetery_sales%rowtype;
begin
  if new.site_id is null then
    return new;
  end if;
  select * into v_sale from public.cemetery_sales
   where site_id = new.site_id and org_id = new.org_id and status = 'active';
  if new.status in ('pending', 'active') then
    if v_sale.id is null then
      raise exception 'cemetery_plot_not_sold: an unsold plot cannot carry a maintenance charge' using errcode = 'P0001';
    end if;
    new.sale_id := v_sale.id;
    if new.responsible_basis = 'rights_holder' and new.purchaser_id <> v_sale.holder_purchaser_id then
      raise exception 'cemetery_not_rights_holder: the payer is not the current rights holder of this plot' using errcode = 'P0001';
    end if;
    if exists (select 1 from public.cemetery_purchasers where id = new.purchaser_id and archived_at is not null) then
      raise exception 'cemetery_payer_archived: the payer record is archived' using errcode = 'P0001';
    end if;
  end if;
  if new.status = 'active' and new.responsible_confirmed_at is null then
    raise exception 'cemetery_responsible_unconfirmed: confirm who pays for this plot before billing it' using errcode = 'P0001';
  end if;
  return new;
end;
$$;

-- Verbatim from 20260101000193_cemetery_ledger.sql:
create or replace function public.cemetery_create_maintenance_plan(
  p_purchaser_id uuid, p_description text, p_amount numeric, p_frequency text, p_start_date date,
  p_sale_id uuid default null, p_tax_treatment public.cemetery_tax_treatment default 'standard', p_end_date date default null
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_org uuid;
  v_id uuid;
begin
  select org_id into v_org from public.cemetery_purchasers where id = p_purchaser_id;
  if v_org is null then
    raise exception 'cemetery_purchaser_not_found' using errcode = 'P0002';
  end if;
  perform public.cemetery_require_role(v_org, 'manager');
  if p_sale_id is not null and not exists (select 1 from public.cemetery_sales where id = p_sale_id and org_id = v_org) then
    raise exception 'cemetery_sale_not_found' using errcode = 'P0002';
  end if;
  insert into public.cemetery_maintenance_plans (org_id, purchaser_id, sale_id, description, amount, tax_treatment, frequency,
                                                 start_date, end_date, created_by)
  values (v_org, p_purchaser_id, p_sale_id, p_description, p_amount, p_tax_treatment, p_frequency,
          date_trunc('month', p_start_date)::date, p_end_date, auth.uid())
  returning id into v_id;
  return v_id;
end;
$$;

-- Verbatim from 20260101000202_cemetery_plot_maintenance_and_collections.sql:
create or replace function public.cemetery_confirm_maintenance_plans(p_plan_ids uuid[], p_note text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_plan public.cemetery_maintenance_plans%rowtype;
  v_confirmed integer := 0;
  v_skipped integer := 0;
begin
  if p_note is null or length(btrim(p_note)) = 0 then
    raise exception 'cemetery_reason_required' using errcode = '22023';
  end if;
  if p_plan_ids is null or cardinality(p_plan_ids) = 0 or cardinality(p_plan_ids) > 2000 then
    raise exception 'cemetery_invalid_selection' using errcode = '22023';
  end if;
  for v_plan in select * from public.cemetery_maintenance_plans where id = any (p_plan_ids) order by id for update
  loop
    perform public.cemetery_require_role(v_plan.org_id, 'manager');
    if v_plan.status <> 'pending' or v_plan.site_id is null or not exists (
         select 1 from public.cemetery_sales s
          where s.site_id = v_plan.site_id and s.status = 'active'
            and (v_plan.responsible_basis <> 'rights_holder' or s.holder_purchaser_id = v_plan.purchaser_id)) then
      v_skipped := v_skipped + 1;
      continue;
    end if;
    update public.cemetery_maintenance_plans
       set status = 'active', responsible_confirmed_at = now(), responsible_confirmed_by = auth.uid(),
           responsible_note = left(btrim(p_note), 500)
     where id = v_plan.id;
    v_confirmed := v_confirmed + 1;
  end loop;
  return jsonb_build_object('confirmed', v_confirmed, 'skipped', v_skipped);
end;
$$;

-- Verbatim from 20260101000202_cemetery_plot_maintenance_and_collections.sql:
create or replace function public.cemetery_set_maintenance_payer(p_plan_id uuid, p_purchaser_id uuid, p_note text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_plan public.cemetery_maintenance_plans%rowtype;
begin
  if p_note is null or length(btrim(p_note)) = 0 then
    raise exception 'cemetery_reason_required' using errcode = '22023';
  end if;
  select * into v_plan from public.cemetery_maintenance_plans where id = p_plan_id for update;
  if not found or v_plan.site_id is null then
    raise exception 'cemetery_plan_not_found' using errcode = 'P0002';
  end if;
  perform public.cemetery_require_role(v_plan.org_id, 'manager');
  if v_plan.status = 'ended' then
    raise exception 'cemetery_invalid_plan_status: an ended plan cannot change' using errcode = '22023';
  end if;
  if not exists (select 1 from public.cemetery_purchasers where id = p_purchaser_id and org_id = v_plan.org_id) then
    raise exception 'cemetery_purchaser_not_found' using errcode = 'P0002';
  end if;
  update public.cemetery_maintenance_plans
     set purchaser_id = p_purchaser_id,
         responsible_basis = case when exists (select 1 from public.cemetery_sales s where s.site_id = v_plan.site_id
                                                  and s.status = 'active' and s.holder_purchaser_id = p_purchaser_id)
                                  then 'rights_holder' else 'nominated_payer' end,
         status = case when status = 'suspended' then status else 'active' end,
         responsible_confirmed_at = now(), responsible_confirmed_by = auth.uid(), responsible_note = left(btrim(p_note), 500)
   where id = v_plan.id;
end;
$$;

-- Verbatim from 20260101000202_cemetery_plot_maintenance_and_collections.sql:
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
    continue when v_plan.site_id is not null and v_plan.responsible_basis = 'rights_holder' and not exists (
      select 1 from public.cemetery_sales s
       where s.site_id = v_plan.site_id and s.status = 'active' and s.holder_purchaser_id = v_plan.purchaser_id);
    continue when v_plan.site_id is not null and not exists (
      select 1 from public.cemetery_sales s where s.site_id = v_plan.site_id and s.status = 'active');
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

-- Verbatim from 20260101000203_cemetery_maintenance_register.sql:
create or replace function public.cemetery_maintenance_register(p_cemetery_id uuid)
returns table (site_id uuid, reference text, section_code text, sale_status text, burial_status text,
               holder_id uuid, holder_name text, plan_id uuid, plan_status text, plan_amount numeric,
               payer_id uuid, payer_name text, responsible_basis text, designation text, designation_reason text,
               category text)
language sql
stable
security invoker
set search_path = public
as $$
  select st.id, st.reference, sec.code, st.sale_status::text, st.burial_status::text,
         s.holder_purchaser_id, h.full_name, m.id, m.status, m.amount, m.purchaser_id, pp.full_name,
         m.responsible_basis, d.kind, d.reason,
         case
           when d.kind = 'exempt' then 'exempt'
           when d.kind = 'internal' then 'internal'
           when s.id is null then 'internal'
           when m.id is null then 'unassigned'
           when m.status = 'suspended' then 'suspended'
           when m.status = 'pending' then 'awaiting_confirmation'
           when m.responsible_basis = 'rights_holder' and m.purchaser_id <> s.holder_purchaser_id then 'awaiting_confirmation'
           else 'customer_billable'
         end
    from public.cemetery_sites st
    join public.cemetery_sections sec on sec.id = st.section_id
    left join public.cemetery_sales s on s.site_id = st.id and s.status = 'active'
    left join public.cemetery_purchasers h on h.id = s.holder_purchaser_id
    left join public.cemetery_maintenance_plans m on m.site_id = st.id and m.status <> 'ended'
    left join public.cemetery_purchasers pp on pp.id = m.purchaser_id
    left join public.cemetery_plot_designations d on d.site_id = st.id and d.ended_at is null
   where st.cemetery_id = p_cemetery_id
   order by sec.code, st.site_number;
$$;

-- Verbatim from 20260101000202_cemetery_plot_maintenance_and_collections.sql:
create or replace function public.cemetery_maintenance_reconciliation(p_cemetery_id uuid)
returns table (site_id uuid, reference text, sold boolean, occupied boolean, holder_id uuid, holder_name text,
               plan_id uuid, plan_status text, payer_id uuid, payer_name text, responsible_basis text, issue text)
language sql
stable
security invoker
set search_path = public
as $$
  select st.id, st.reference, (s.id is not null), (st.burial_status = 'occupied'), s.holder_purchaser_id, h.full_name,
         m.id, m.status, m.purchaser_id, pp.full_name, m.responsible_basis,
         case
           when s.id is null and m.id is not null then 'plan_on_unsold_plot'
           when s.id is null then 'unsold'
           when m.id is null then 'not_enrolled'
           when m.responsible_basis = 'rights_holder' and m.purchaser_id <> s.holder_purchaser_id then 'holder_changed'
           when m.status = 'pending' then 'pending_confirmation'
           when m.status = 'suspended' then 'suspended'
           else 'ok'
         end
    from public.cemetery_sites st
    left join public.cemetery_sales s on s.site_id = st.id and s.status = 'active'
    left join public.cemetery_purchasers h on h.id = s.holder_purchaser_id
    left join public.cemetery_maintenance_plans m on m.site_id = st.id and m.status <> 'ended'
    left join public.cemetery_purchasers pp on pp.id = m.purchaser_id
   where st.cemetery_id = p_cemetery_id
   order by st.reference;
$$;

-- Verbatim from 20260101000202_cemetery_plot_maintenance_and_collections.sql:
create or replace function public.cemetery_collection_contacts_stamp()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if TG_OP <> 'INSERT' then
    raise exception 'cemetery_history_immutable: the contact log cannot be edited or deleted' using errcode = 'P0001';
  end if;
  new.recorded_by := auth.uid();
  new.contacted_at := least(coalesce(new.contacted_at, now()), now());
  return new;
end;
$$;

-- Verbatim from 20260101000202_cemetery_plot_maintenance_and_collections.sql:
create or replace function public.cemetery_arrears(p_as_of date default null)
returns table (purchaser_id uuid, full_name text, phone_e164 text, overdue_total numeric, outstanding_total numeric,
               maintenance_overdue numeric, overdue_invoices integer, oldest_due date, days_overdue integer,
               bucket_0_30 numeric, bucket_31_60 numeric, bucket_61_90 numeric, bucket_90_plus numeric,
               has_arrangement boolean, last_contact_at timestamptz, last_outcome text, promise_date date,
               promise_status text, priority numeric)
language sql
stable
security invoker
set search_path = public
as $$
  with today as (select coalesce(p_as_of, public.cemetery_today()) as d),
  inv as (
    select b.purchaser_id, b.invoice_id, b.outstanding, b.due_date, i.source,
           (select d from today) - b.due_date as age,
           exists (select 1 from public.cemetery_payment_plans pl where pl.invoice_id = b.invoice_id and pl.status = 'active') as arranged
      from public.cemetery_invoice_balances b
      join public.cemetery_invoices i on i.id = b.invoice_id
     where b.outstanding > 0
  ),
  agg as (
    select purchaser_id,
           sum(outstanding) filter (where age > 0) as overdue_total,
           sum(outstanding) as outstanding_total,
           coalesce(sum(outstanding) filter (where age > 0 and source = 'maintenance'), 0) as maintenance_overdue,
           count(*) filter (where age > 0)::int as overdue_invoices,
           min(due_date) filter (where age > 0) as oldest_due,
           coalesce(sum(outstanding) filter (where age between 1 and 30), 0) as b1,
           coalesce(sum(outstanding) filter (where age between 31 and 60), 0) as b2,
           coalesce(sum(outstanding) filter (where age between 61 and 90), 0) as b3,
           coalesce(sum(outstanding) filter (where age > 90), 0) as b4,
           bool_and(arranged) filter (where age > 0) as all_arranged
      from inv group by purchaser_id
  ),
  last_contact as (
    select distinct on (c.purchaser_id) c.purchaser_id, c.contacted_at, c.outcome, c.promise_date
      from public.cemetery_collection_contacts c
     order by c.purchaser_id, c.contacted_at desc
  ),
  dnc as (select distinct c.purchaser_id from public.cemetery_collection_contacts c where c.outcome = 'do_not_call')
  select a.purchaser_id, p.full_name, p.phone_e164, a.overdue_total, a.outstanding_total, a.maintenance_overdue,
         a.overdue_invoices, a.oldest_due, ((select d from today) - a.oldest_due)::int, a.b1, a.b2, a.b3, a.b4,
         coalesce(a.all_arranged, false), lc.contacted_at, lc.outcome, lc.promise_date,
         case
           when lc.promise_date is null then null
           when lc.promise_date >= (select d from today) then 'pending'
           when exists (select 1 from public.cemetery_ledger_payments lp
                         where lp.purchaser_id = a.purchaser_id and lp.received_on >= (lc.contacted_at at time zone 'Africa/Johannesburg')::date) then 'kept'
           else 'broken'
         end,
         round(case
           when a.purchaser_id in (select purchaser_id from dnc) then 0
           when coalesce(a.all_arranged, false) then 0
           when lc.promise_date >= (select d from today) then 0
           else a.overdue_total * (1 + ((select d from today) - a.oldest_due) / 30.0)
                * case when lc.promise_date < (select d from today) and not exists (
                         select 1 from public.cemetery_ledger_payments lp
                          where lp.purchaser_id = a.purchaser_id
                            and lp.received_on >= (lc.contacted_at at time zone 'Africa/Johannesburg')::date)
                       then 1.5 else 1 end
         end, 2)
    from agg a
    join public.cemetery_purchasers p on p.id = a.purchaser_id
    left join last_contact lc on lc.purchaser_id = a.purchaser_id
   where a.overdue_total > 0
   order by 19 desc, a.overdue_total desc;
$$;

-- Verbatim from 20260101000203_cemetery_maintenance_register.sql:
create or replace function public.cemetery_plan_blocked_by_designation()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.site_id is not null and new.status in ('pending', 'active')
     and exists (select 1 from public.cemetery_plot_designations d where d.site_id = new.site_id and d.ended_at is null) then
    raise exception 'cemetery_plot_designated: this plot is designated internal or exempt; end the designation first'
      using errcode = 'P0001';
  end if;
  return new;
end;
$$;

create trigger cemetery_plan_blocked_by_designation before insert or update on public.cemetery_maintenance_plans
  for each row execute function public.cemetery_plan_blocked_by_designation();

alter table public.cemetery_maintenance_plans drop column if exists confirmed_holder_id, drop column if exists confirmed_sale_id;
revoke all on function public.cemetery_plan_blocked_by_designation() from public, anon, authenticated;
