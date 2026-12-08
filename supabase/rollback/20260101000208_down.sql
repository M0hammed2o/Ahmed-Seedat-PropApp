-- ROLLBACK of migration 208. NOT a migration: run by hand, as one transaction (psql -1 -v ON_ERROR_STOP=1 -f ...),
-- with the pre-208 app code (costControl.ts calling ai_reserve_call(org, feature)). Restores the 204/205/206 bodies
-- verbatim. This re-opens the round-2 verifier findings.
drop function if exists public.cemetery_arrears_for_org(uuid, date);
drop function if exists public.ai_reserve_call(uuid, text, text, text);
drop table if exists public.ai_call_reservations;

-- Verbatim from 20260101000204_ai_usage_cost_control.sql:
create or replace function public.ai_month_spend(p_org_id uuid)
returns numeric
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(sum(cost_zar), 0) from public.ai_usage_ledger
   where org_id = p_org_id
     and occurred_at >= (public.ai_period_start() at time zone 'Africa/Johannesburg');
$$;

-- Verbatim from 20260101000204_ai_usage_cost_control.sql:
create or replace function public.ai_usage_overview(p_period date default null)
returns table (org_id uuid, org_name text, enabled boolean, monthly_allowance_zar numeric, hard_limit_zar numeric,
               spent_zar numeric, percent numeric, calls integer, blocked integer, input_tokens bigint,
               output_tokens bigint, cache_read_tokens bigint, top_feature text)
language sql
stable
security definer
set search_path = public
as $$
  with p as (select coalesce(p_period, public.ai_period_start()) as start),
  u as (
    select l.org_id,
           sum(l.cost_zar) as spent, count(*) filter (where l.status <> 'blocked')::int as calls,
           count(*) filter (where l.status = 'blocked')::int as blocked,
           sum(l.input_tokens)::bigint as inp, sum(l.output_tokens)::bigint as outp,
           sum(l.cache_read_tokens)::bigint as cr,
           mode() within group (order by l.feature) as top_feature
      from public.ai_usage_ledger l, p
     where l.occurred_at >= (p.start at time zone 'Africa/Johannesburg')
       and l.occurred_at < ((p.start + interval '1 month') at time zone 'Africa/Johannesburg')
     group by l.org_id
  )
  select o.id, coalesce(o.trading_name, o.legal_name), b.enabled, b.monthly_allowance_zar, b.hard_limit_zar,
         round(coalesce(u.spent, 0), 2),
         case when coalesce(b.monthly_allowance_zar, 0) > 0 then round(coalesce(u.spent, 0) * 100 / b.monthly_allowance_zar, 1) end,
         coalesce(u.calls, 0), coalesce(u.blocked, 0), coalesce(u.inp, 0), coalesce(u.outp, 0), coalesce(u.cr, 0),
         u.top_feature
    from public.organizations o
    left join public.ai_org_budgets b on b.org_id = o.id
    left join u on u.org_id = o.id
   where b.org_id is not null or u.org_id is not null
   order by 6 desc;
$$;

-- Verbatim from 20260101000204_ai_usage_cost_control.sql:
create or replace function public.ai_reserve_call(p_org_id uuid, p_feature text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_b public.ai_org_budgets%rowtype;
  v_spent numeric;
  v_limit numeric;
  v_reason text;
  v_minute integer;
  v_day integer;
begin
  select * into v_b from public.ai_org_budgets where org_id = p_org_id for share;
  v_spent := public.ai_month_spend(p_org_id);
  if v_b.org_id is null then
    v_reason := 'no_budget';
  elsif not v_b.enabled then
    v_reason := 'disabled';
  else
    v_limit := coalesce(v_b.hard_limit_zar, v_b.monthly_allowance_zar);
    select count(*) filter (where occurred_at > now() - interval '1 minute'),
           count(*) filter (where occurred_at > now() - interval '1 day')
      into v_minute, v_day
      from public.ai_usage_ledger
     where org_id = p_org_id and status <> 'blocked' and occurred_at > now() - interval '1 day';
    if v_spent >= v_limit then
      v_reason := 'hard_limit_reached';
    elsif v_minute >= v_b.requests_per_minute then
      v_reason := 'rate_limited_minute';
    elsif v_day >= v_b.requests_per_day then
      v_reason := 'rate_limited_day';
    end if;
  end if;
  if v_reason is not null then
    insert into public.ai_usage_ledger (org_id, feature, status, block_reason)
    values (p_org_id, left(coalesce(p_feature, 'unknown'), 60), 'blocked', v_reason);
  end if;
  return jsonb_build_object(
    'allowed', v_reason is null,
    'reason', v_reason,
    'spent_zar', round(v_spent, 2),
    'allowance_zar', v_b.monthly_allowance_zar,
    'limit_zar', v_limit,
    'max_output_tokens', v_b.max_output_tokens
  );
end;
$$;

-- Verbatim from 20260101000204_ai_usage_cost_control.sql:
create or replace function public.ai_record_usage(
  p_org_id uuid,
  p_feature text,
  p_model text,
  p_status text,
  p_input_tokens integer,
  p_output_tokens integer,
  p_cache_read_tokens integer default 0,
  p_cache_write_tokens integer default 0,
  p_request_ref text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_price public.ai_model_prices%rowtype;
  v_rate numeric;
  v_usd numeric;
  v_spent numeric;
  v_allowance numeric;
  v_period date := public.ai_period_start();
  v_new integer[] := '{}';
  v_t integer;
begin
  if p_status not in ('ok', 'error', 'refused') then
    raise exception 'ai_invalid_status' using errcode = '22023';
  end if;
  select * into v_price from public.ai_model_prices where model = p_model and active;
  if not found then
    raise exception 'ai_unpriced_model: % has no active price; it cannot be used', p_model using errcode = 'P0001';
  end if;
  select usd_to_zar into v_rate from public.ai_cost_settings;
  v_usd := (coalesce(p_input_tokens, 0) * v_price.input_usd_per_mtok
            + coalesce(p_output_tokens, 0) * v_price.output_usd_per_mtok
            + coalesce(p_cache_read_tokens, 0) * v_price.cache_read_usd_per_mtok
            + coalesce(p_cache_write_tokens, 0) * v_price.cache_write_usd_per_mtok) / 1000000.0;
  insert into public.ai_usage_ledger (org_id, feature, model, status, input_tokens, output_tokens, cache_read_tokens,
                                      cache_write_tokens, cost_usd, cost_zar, request_ref)
  values (p_org_id, left(p_feature, 60), p_model, p_status, coalesce(p_input_tokens, 0), coalesce(p_output_tokens, 0),
          coalesce(p_cache_read_tokens, 0), coalesce(p_cache_write_tokens, 0), round(v_usd, 6), round(v_usd * v_rate, 4),
          p_request_ref)
  on conflict (org_id, request_ref) do nothing;

  v_spent := public.ai_month_spend(p_org_id);
  select monthly_allowance_zar into v_allowance from public.ai_org_budgets where org_id = p_org_id;
  if v_allowance is not null and v_allowance > 0 then
    foreach v_t in array array[80, 100] loop
      if v_spent >= v_allowance * v_t / 100.0 then
        insert into public.ai_budget_alerts (org_id, period, threshold, spent_zar, allowance_zar)
        values (p_org_id, v_period, v_t, round(v_spent, 2), v_allowance)
        on conflict (org_id, period, threshold) do nothing;
        if found then
          v_new := v_new || v_t;
        end if;
      end if;
    end loop;
  end if;
  return jsonb_build_object(
    'cost_zar', round(v_usd * v_rate, 4),
    'spent_zar', round(v_spent, 2),
    'percent', case when coalesce(v_allowance, 0) > 0 then round(v_spent * 100 / v_allowance, 1) end,
    'new_alerts', to_jsonb(v_new)
  );
end;
$$;

-- Verbatim from 20260101000206_cemetery_assistant.sql:
create or replace function public.cemetery_messaging_settings_guard()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if exists (select 1 from unnest(new.assistant_languages) l where l not in (select code from public.cemetery_languages)) then
    raise exception 'cemetery_invalid_language: the assistant can only use registered languages' using errcode = '22023';
  end if;
  if new.assistant_mode = 'ai' and (new.assistant_model is null
       or not exists (select 1 from public.ai_model_prices where model = new.assistant_model)) then
    raise exception 'cemetery_assistant_model_unpriced: choose a model with a recorded price before switching AI on'
      using errcode = '22023';
  end if;
  return new;
end;
$$;

-- Verbatim from 20260101000206_cemetery_assistant.sql:
create or replace function public.cemetery_assistant_verify(p_conversation_id uuid, p_site_reference text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_c public.cemetery_conversations%rowtype;
  v_ok boolean;
begin
  perform public.cemetery_assistant_require_service();
  select * into v_c from public.cemetery_conversations where id = p_conversation_id for update;
  if not found then
    raise exception 'cemetery_conversation_not_found' using errcode = 'P0002';
  end if;
  if v_c.verify_locked_until is not null and v_c.verify_locked_until > now() then
    return jsonb_build_object('verified', false, 'reason', 'locked');
  end if;
  if v_c.purchaser_id is null or exists (select 1 from public.cemetery_purchasers where id = v_c.purchaser_id and archived_at is not null) then
    return jsonb_build_object('verified', false, 'reason', 'no_customer_record');
  end if;
  select exists (
    select 1 from public.cemetery_sales s join public.cemetery_sites t on t.id = s.site_id
     where s.org_id = v_c.org_id and s.status = 'active' and s.holder_purchaser_id = v_c.purchaser_id
       and upper(t.reference) = upper(btrim(coalesce(p_site_reference, '')))
  ) into v_ok;
  if v_ok then
    update public.cemetery_conversations
       set verified_holder_id = v_c.purchaser_id, verified_at = now(), verify_failures = 0, verify_locked_until = null
     where id = v_c.id;
    return jsonb_build_object('verified', true, 'reason', 'verified');
  end if;
  update public.cemetery_conversations
     set verify_failures = verify_failures + 1,
         verify_locked_until = case when verify_failures + 1 >= 5 then now() + interval '24 hours' end,
         verified_holder_id = null, verified_at = null
   where id = v_c.id;
  return jsonb_build_object('verified', false, 'reason', 'not_a_grave_you_hold');
end;
$$;

-- Verbatim from 20260101000206_cemetery_assistant.sql:
create or replace function public.cemetery_assistant_verified_holder(p_conversation_id uuid)
returns uuid
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_c public.cemetery_conversations%rowtype;
begin
  perform public.cemetery_assistant_require_service();
  select * into v_c from public.cemetery_conversations where id = p_conversation_id;
  if not found or v_c.verified_holder_id is null or v_c.verified_at < now() - interval '30 minutes'
     or v_c.verified_holder_id is distinct from v_c.purchaser_id
     or exists (select 1 from public.cemetery_purchasers where id = v_c.verified_holder_id and archived_at is not null) then
    return null;
  end if;
  return v_c.verified_holder_id;
end;
$$;

-- Verbatim from 20260101000205_cemetery_billing_hardening.sql:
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

-- Verbatim from 20260101000205_cemetery_billing_hardening.sql:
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

-- Verbatim from 20260101000205_cemetery_billing_hardening.sql:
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

-- Verbatim from 20260101000205_cemetery_billing_hardening.sql:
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

-- Verbatim from 20260101000205_cemetery_billing_hardening.sql:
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

-- Verbatim from 20260101000205_cemetery_billing_hardening.sql:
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

revoke all on function public.ai_reserve_call(uuid, text) from public, anon, authenticated;
grant execute on function public.ai_reserve_call(uuid, text) to service_role;
