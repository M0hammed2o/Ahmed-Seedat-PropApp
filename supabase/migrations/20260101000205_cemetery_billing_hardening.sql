-- Maintenance billing hardening after independent verification of 202-203 (2026-11-18, verdict FAIL; all findings
-- reproduced on a disposable database and fixed here):
--   F1 (High)   The older cemetery_create_maintenance_plan(.., p_sale_id) made plans with a sale but no site, which
--               skipped every 202 rule: a plot could be billed twice and a cancelled sale billed. Now every new
--               plan is plot-linked (the site is derived from the sale), starts pending and needs confirmation; the
--               billing run bills only plot-linked plans.
--   F2 (High)   An archived payer kept being invoiced. The billing run now skips archived payers, and the register
--               shows the plot as awaiting confirmation.
--   F3 (Medium) A confirmation was not tied to the ownership it was given for. Confirmation now records the sale and
--               the rights holder it applies to; billing requires both to still be current (a resale or a transfer
--               -- even with a nominated payer -- needs a new confirmation), and the invoice carries the current
--               sale.
--   F4 (Medium) A designation and a live charge could coexist through direct writes, and the billing run ignored
--               designations. A trigger now refuses a designation while a pending/active plan exists (and the plan
--               trigger refuses the reverse); both lock the plot row, and the billing run skips designated plots.
--   F5 (Medium) Rollback scripts left functions referencing dropped objects: 202/203 down scripts now restore the
--               previous function bodies (see supabase/rollback/), and 205's restores 202/203's.
--   F6 (Medium) The call list parked a customer whose instalment arrangement was behind, and do-not-call was
--               permanent. An arrangement now parks only while no instalment is overdue; do-not-call applies only
--               while it is the latest outcome.
--   F7 (Low)    Promise status now comes from the latest contact that made a promise (a later "no answer" does not
--               erase it), a promise is kept only when payments since the call reach the promised amount, and a
--               contact cannot be backdated more than 30 days.
-- No existing row is modified. Rollback: supabase/rollback/20260101000205_down.sql.

alter table public.cemetery_maintenance_plans
  add column confirmed_sale_id uuid,
  add column confirmed_holder_id uuid;

-- ---------------------------------------------------------------------------------------------------------------
-- Plan guard (replaces 202's): every new plan is plot-linked; active needs a confirmation for the current ownership.
-- ---------------------------------------------------------------------------------------------------------------
create or replace function public.cemetery_maintenance_plan_guard()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_sale public.cemetery_sales%rowtype;
begin
  if TG_OP = 'INSERT' and new.site_id is null then
    if new.sale_id is null then
      raise exception 'cemetery_plot_required: a maintenance charge must name the plot it maintains' using errcode = 'P0001';
    end if;
    select site_id into new.site_id from public.cemetery_sales where id = new.sale_id and org_id = new.org_id;
    if new.site_id is null then
      raise exception 'cemetery_sale_not_found' using errcode = 'P0002';
    end if;
  end if;
  if new.site_id is null then
    return new; -- a pre-202 purchaser-only row being updated; never billed (see the billing run)
  end if;
  -- Serialise with designations and other plan writes on the same plot.
  perform 1 from public.cemetery_sites where id = new.site_id for update;
  select * into v_sale from public.cemetery_sales where site_id = new.site_id and org_id = new.org_id and status = 'active';
  if new.responsible_basis is null then
    new.responsible_basis := case when v_sale.id is not null and new.purchaser_id = v_sale.holder_purchaser_id
                                  then 'rights_holder' else 'nominated_payer' end;
  end if;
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
    if exists (select 1 from public.cemetery_plot_designations d where d.site_id = new.site_id and d.ended_at is null) then
      raise exception 'cemetery_plot_designated: this plot is designated internal or exempt; end the designation first'
        using errcode = 'P0001';
    end if;
  end if;
  if new.status = 'active' and (new.responsible_confirmed_at is null
                                or new.confirmed_sale_id is distinct from v_sale.id
                                or new.confirmed_holder_id is distinct from v_sale.holder_purchaser_id) then
    raise exception 'cemetery_responsible_unconfirmed: confirm who pays for this plot (for its current owner) before billing it'
      using errcode = 'P0001';
  end if;
  return new;
end;
$$;

-- 203's separate designation check is folded into the guard above.
drop trigger if exists cemetery_plan_blocked_by_designation on public.cemetery_maintenance_plans;
drop function if exists public.cemetery_plan_blocked_by_designation();

-- The reverse direction, for every writer.
create or replace function public.cemetery_designation_guard()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.ended_at is null then
    perform 1 from public.cemetery_sites where id = new.site_id for update;
    if exists (select 1 from public.cemetery_maintenance_plans m
                where m.site_id = new.site_id and m.status in ('pending', 'active')) then
      raise exception 'cemetery_plot_has_charge: suspend or end this plot''s maintenance charge first' using errcode = 'P0001';
    end if;
  end if;
  return new;
end;
$$;
create trigger cemetery_designation_guard before insert or update on public.cemetery_plot_designations
  for each row execute function public.cemetery_designation_guard();

-- ---------------------------------------------------------------------------------------------------------------
-- The older create function: now plot-linked (sale required) and pending.
-- ---------------------------------------------------------------------------------------------------------------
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
  if p_sale_id is null then
    raise exception 'cemetery_plot_required: a maintenance charge must name the plot (sale) it maintains' using errcode = 'P0001';
  end if;
  insert into public.cemetery_maintenance_plans (org_id, purchaser_id, sale_id, description, amount, tax_treatment, frequency,
                                                 start_date, end_date, status, created_by)
  values (v_org, p_purchaser_id, p_sale_id, p_description, p_amount, p_tax_treatment, p_frequency,
          date_trunc('month', p_start_date)::date, p_end_date, 'pending', auth.uid())
  returning id into v_id;
  return v_id;
end;
$$;

-- ---------------------------------------------------------------------------------------------------------------
-- Confirmation records the ownership it applies to.
-- ---------------------------------------------------------------------------------------------------------------
create or replace function public.cemetery_confirm_maintenance_plans(p_plan_ids uuid[], p_note text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_plan public.cemetery_maintenance_plans%rowtype;
  v_sale public.cemetery_sales%rowtype;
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
    select * into v_sale from public.cemetery_sales where site_id = v_plan.site_id and status = 'active';
    if v_plan.status <> 'pending' or v_plan.site_id is null or v_sale.id is null
       or (v_plan.responsible_basis = 'rights_holder' and v_sale.holder_purchaser_id <> v_plan.purchaser_id) then
      v_skipped := v_skipped + 1;
      continue;
    end if;
    update public.cemetery_maintenance_plans
       set status = 'active', responsible_confirmed_at = now(), responsible_confirmed_by = auth.uid(),
           responsible_note = left(btrim(p_note), 500), confirmed_sale_id = v_sale.id,
           confirmed_holder_id = v_sale.holder_purchaser_id
     where id = v_plan.id;
    v_confirmed := v_confirmed + 1;
  end loop;
  return jsonb_build_object('confirmed', v_confirmed, 'skipped', v_skipped);
end;
$$;

create or replace function public.cemetery_set_maintenance_payer(p_plan_id uuid, p_purchaser_id uuid, p_note text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_plan public.cemetery_maintenance_plans%rowtype;
  v_sale public.cemetery_sales%rowtype;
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
  select * into v_sale from public.cemetery_sales where site_id = v_plan.site_id and status = 'active';
  if v_sale.id is null then
    raise exception 'cemetery_plot_not_sold: an unsold plot cannot carry a maintenance charge' using errcode = 'P0001';
  end if;
  update public.cemetery_maintenance_plans
     set purchaser_id = p_purchaser_id,
         responsible_basis = case when v_sale.holder_purchaser_id = p_purchaser_id then 'rights_holder' else 'nominated_payer' end,
         status = case when status = 'suspended' then status else 'active' end,
         responsible_confirmed_at = now(), responsible_confirmed_by = auth.uid(), responsible_note = left(btrim(p_note), 500),
         confirmed_sale_id = v_sale.id, confirmed_holder_id = v_sale.holder_purchaser_id
   where id = v_plan.id;
end;
$$;

-- ---------------------------------------------------------------------------------------------------------------
-- Billing run: only plot-linked plans whose confirmation still matches the current ownership.
-- ---------------------------------------------------------------------------------------------------------------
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

-- ---------------------------------------------------------------------------------------------------------------
-- Register and reconciliation: the same eligibility rule as the billing run.
-- ---------------------------------------------------------------------------------------------------------------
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
           when m.confirmed_sale_id is distinct from s.id or m.confirmed_holder_id is distinct from s.holder_purchaser_id
             or (m.responsible_basis = 'rights_holder' and m.purchaser_id <> s.holder_purchaser_id)
             or pp.archived_at is not null then 'awaiting_confirmation'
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

create or replace function public.cemetery_maintenance_reconciliation(p_cemetery_id uuid)
returns table (site_id uuid, reference text, sold boolean, occupied boolean, holder_id uuid, holder_name text,
               plan_id uuid, plan_status text, payer_id uuid, payer_name text, responsible_basis text, issue text)
language sql
stable
security invoker
set search_path = public
as $$
  select r.site_id, r.reference, r.sale_status = 'sold', r.burial_status = 'occupied', r.holder_id, r.holder_name,
         r.plan_id, r.plan_status, r.payer_id, r.payer_name, r.responsible_basis,
         case r.category
           when 'customer_billable' then 'ok'
           when 'unassigned' then 'not_enrolled'
           when 'internal' then case when r.designation is null then 'unsold' else 'internal' end
           when 'awaiting_confirmation' then case when r.plan_status = 'pending' then 'pending_confirmation' else 'holder_changed' end
           else r.category
         end
    from public.cemetery_maintenance_register(p_cemetery_id) r;
$$;

-- ---------------------------------------------------------------------------------------------------------------
-- Collections: contact backdating limit; arrears rules (F6, F7).
-- ---------------------------------------------------------------------------------------------------------------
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
  if new.contacted_at < now() - interval '30 days' then
    raise exception 'cemetery_contact_too_old: a contact can be logged up to 30 days late' using errcode = '22023';
  end if;
  return new;
end;
$$;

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
    select b.purchaser_id, b.invoice_id, b.outstanding, b.due_date, i.source, b.gross_total,
           (select d from today) - b.due_date as age,
           -- An arrangement parks the invoice only while it is up to date: paid so far covers the deposit and every
           -- instalment already due.
           exists (
             select 1 from public.cemetery_payment_plans pl
              where pl.invoice_id = b.invoice_id and pl.status = 'active'
                and (b.gross_total - b.outstanding) + 0.005 >=
                    pl.deposit + coalesce((select sum(sc.amount) from public.cemetery_plan_schedule sc
                                            where sc.plan_id = pl.id and sc.due_date < (select d from today)), 0)
           ) as arranged_current,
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
           bool_or(arranged) filter (where age > 0) as any_arranged,
           bool_and(arranged_current) filter (where age > 0) as all_arranged_current
      from inv group by purchaser_id
  ),
  last_contact as (
    select distinct on (c.purchaser_id) c.purchaser_id, c.contacted_at, c.outcome
      from public.cemetery_collection_contacts c
     order by c.purchaser_id, c.contacted_at desc
  ),
  last_promise as (
    select distinct on (c.purchaser_id) c.purchaser_id, c.contacted_at, c.promise_date, c.promise_amount
      from public.cemetery_collection_contacts c
     where c.outcome = 'promise_to_pay'
     order by c.purchaser_id, c.contacted_at desc
  ),
  scored as (
    select a.*, p.full_name, p.phone_e164, lc.contacted_at as lc_at, lc.outcome as lc_outcome, lp.promise_date,
           case
             when lp.promise_date is null then null
             when lp.promise_date >= (select d from today) then 'pending'
             when coalesce((select sum(lpay.amount) from public.cemetery_ledger_payments lpay
                             where lpay.purchaser_id = a.purchaser_id
                               and lpay.received_on >= (lp.contacted_at at time zone 'Africa/Johannesburg')::date), 0)
                  >= coalesce(lp.promise_amount, 0.01) then 'kept'
             else 'broken'
           end as promise_status
      from agg a
      join public.cemetery_purchasers p on p.id = a.purchaser_id
      left join last_contact lc on lc.purchaser_id = a.purchaser_id
      left join last_promise lp on lp.purchaser_id = a.purchaser_id
     where a.overdue_total > 0
  )
  select s.purchaser_id, s.full_name, s.phone_e164, s.overdue_total, s.outstanding_total, s.maintenance_overdue,
         s.overdue_invoices, s.oldest_due, ((select d from today) - s.oldest_due)::int, s.b1, s.b2, s.b3, s.b4,
         coalesce(s.any_arranged, false), s.lc_at, s.lc_outcome, s.promise_date, s.promise_status,
         round(case
           when s.lc_outcome = 'do_not_call' then 0
           when coalesce(s.all_arranged_current, false) then 0
           when s.promise_status = 'pending' then 0
           else s.overdue_total * (1 + ((select d from today) - s.oldest_due) / 30.0)
                * case when s.promise_status = 'broken' then 1.5 else 1 end
         end, 2)
    from scored s
   order by 19 desc, s.overdue_total desc;
$$;

revoke all on function public.cemetery_designation_guard() from public, anon, authenticated;
