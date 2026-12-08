-- Fixes for the independent verifier's round-5 findings on 210 (2026-11-18, verdict FAIL). Regression tests:
-- cemetery_round5_fixes.test.sql.
--   F1 (Medium) Runs for DIFFERENT months of one organisation did not block each other, so a concurrent earlier-month
--      run could pass the "later statement exists" check before the later run committed. Statement runs (and
--      fallback runs) are now serialised per organisation.
--   F3 (Low) A void reversal could carry a date after the statement's period. A void is now stated on the first
--      statement whose period includes its date.
--   F4 (Low) ai_record_usage matched request references untrimmed; it now trims them as ai_reserve_call does.
--   (F2, the 210 pre-apply guard, was corrected in that file: it is a one-time check with no schema effect.)
-- Rollback: supabase/rollback/20260101000211_down.sql.
create or replace function public.cemetery_run_statements(p_org_id uuid, p_period date, p_dry_run boolean default true)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_period date := date_trunc('month', p_period)::date;
  v_end date := (date_trunc('month', p_period) + interval '1 month - 1 day')::date;
  v_org_name text;
  v_run uuid;
  p record;
  v_stmt jsonb;
  v_row public.cemetery_statements;
  v_channel text;
  v_address text;
  v_counts jsonb := '{}'::jsonb;
  v_total integer := 0;
  v_existing integer := 0;
  v_msg jsonb;
  v_prev public.cemetery_statements%rowtype;
  v_opening numeric;
  v_lines jsonb;
  v_opening_items jsonb;
  v_skipped_later integer := 0;
begin
  perform public.cemetery_require_role(p_org_id, 'manager');
  if v_end >= public.cemetery_today() then
    raise exception 'cemetery_period_open: a month can be stated once it has ended' using errcode = '22023';
  end if;
  select coalesce(nullif(btrim(trading_name), ''), legal_name) into v_org_name from public.organizations where id = p_org_id;
  perform pg_advisory_xact_lock(hashtextextended('cemetery_statements:' || p_org_id::text, 0));
  if not p_dry_run then
    insert into public.cemetery_statement_runs (org_id, period, started_by) values (p_org_id, v_period, auth.uid())
    returning id into v_run;
  end if;
  for p in
    select h.* from public.cemetery_purchasers h
     where h.org_id = p_org_id and h.archived_at is null
     order by h.full_name, h.id
  loop
    if exists (select 1 from public.cemetery_statements where org_id = p_org_id and purchaser_id = p.id and period = v_period) then
      v_existing := v_existing + 1;
      continue;
    end if;
    -- (210) never state a month earlier than the customer's latest statement: it would split the balance chain.
    if exists (select 1 from public.cemetery_statements where org_id = p_org_id and purchaser_id = p.id and period > v_period) then
      v_skipped_later := v_skipped_later + 1;
      continue;
    end if;
    -- (209) open at the previous statement's closing; carry forward late and voided items.
    select * into v_prev from public.cemetery_statements
     where org_id = p_org_id and purchaser_id = p.id and period < v_period order by period desc limit 1;
    if v_prev.id is null then
      -- (210) one query: the opening is the sum of exactly the items recorded as counted by it.
      select coalesce(jsonb_agg(jsonb_build_object('item_kind', k, 'item_id', iid, 'amount', amt)), '[]'::jsonb),
             coalesce(sum(amt), 0)
        into v_opening_items, v_opening
        from (select 'invoice' as k, i.id as iid, case when i.kind = 'invoice' then i.gross_total else -i.gross_total end as amt
                from public.cemetery_invoices i
               where i.purchaser_id = p.id and i.status = 'issued' and i.issue_date < v_period
              union all
              select 'payment', lp.id, -lp.amount from public.cemetery_ledger_payments lp
               where lp.purchaser_id = p.id and lp.received_on < v_period) o;
      v_lines := public.cemetery_statement_lines(p.id, v_period, v_end, true);
    else
      v_opening := v_prev.closing_balance;
      v_lines := public.cemetery_statement_lines(p.id, v_period, v_end, false);
    end if;
    v_stmt := jsonb_build_object('opening_balance', v_opening, 'lines', v_lines,
                                 'closing_balance', v_opening + coalesce((select sum((l ->> 'amount')::numeric)
                                                                         from jsonb_array_elements(v_lines) l), 0));
    continue when (v_stmt ->> 'closing_balance')::numeric = 0 and jsonb_array_length(v_lines) = 0;
    v_channel := case
      when p.preferred_channel = 'email' and p.email is not null then 'email'
      when p.preferred_channel = 'whatsapp' and p.phone_e164 is not null then 'whatsapp'
      when p.preferred_channel = 'sms' and p.phone_e164 is not null then 'sms'
      when p.phone_e164 is not null then 'sms'
      when p.email is not null then 'email'
      else 'print' end;
    v_address := case v_channel when 'email' then p.email when 'print' then null else p.phone_e164 end;
    v_counts := jsonb_set(v_counts, array[v_channel], to_jsonb(coalesce((v_counts ->> v_channel)::int, 0) + 1));
    v_total := v_total + 1;
    continue when p_dry_run;
    insert into public.cemetery_statements (org_id, run_id, purchaser_id, period, opening_balance, charges, credits, payments,
                                            closing_balance, lines, language, channel, address)
    select p_org_id, v_run, p.id, v_period, (v_stmt ->> 'opening_balance')::numeric,
           coalesce(sum((l ->> 'amount')::numeric) filter (where l ->> 'label' in ('Invoice', 'Credit note voided')), 0),
           coalesce(-sum((l ->> 'amount')::numeric) filter (where l ->> 'label' in ('Credit note', 'Invoice voided')), 0),
           coalesce(-sum((l ->> 'amount')::numeric) filter (where l ->> 'label' = 'Payment'), 0),
           (v_stmt ->> 'closing_balance')::numeric, v_stmt -> 'lines', p.preferred_language, v_channel, v_address
      from (select 1) one left join jsonb_array_elements(v_stmt -> 'lines') l on true
    returning * into v_row;
    -- (209) record exactly what this statement counted.
    insert into public.cemetery_statement_items (org_id, statement_id, purchaser_id, item_kind, item_id, counted_as)
    select p_org_id, v_row.id, p.id, l ->> 'item_kind', (l ->> 'item_id')::uuid, l ->> 'counted_as'
      from jsonb_array_elements(v_lines) l;
    if v_prev.id is null then
      insert into public.cemetery_statement_items (org_id, statement_id, purchaser_id, item_kind, item_id, counted_as)
      select p_org_id, v_row.id, p.id, o ->> 'item_kind', (o ->> 'item_id')::uuid, 'item'
        from jsonb_array_elements(v_opening_items) o;
    end if;
    if v_channel <> 'print' then
      v_msg := public.cemetery_enqueue_message(p_org_id, v_channel, v_address,
                 public.cemetery_statement_text(v_row, v_org_name, v_channel), 'transactional', p.id, null,
                 'monthly_statement', null, null, 'system', 'stmt-' || v_row.id::text);
      update public.cemetery_statements set message_id = (v_msg ->> 'message_id')::uuid where id = v_row.id;
    end if;
  end loop;
  if not p_dry_run then
    update public.cemetery_statement_runs set statements = v_total, by_channel = v_counts where id = v_run;
  end if;
  return jsonb_build_object('dry_run', p_dry_run, 'period', v_period, 'statements', v_total, 'by_channel', v_counts,
                            'already_produced', v_existing, 'skipped_later_statement', v_skipped_later, 'run_id', v_run);
end;
$$;
create or replace function public.cemetery_queue_statement_fallbacks(p_org_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  r record;
  v_channel text;
  v_address text;
  v_msg jsonb;
  v_org_name text;
  v_queued integer := 0;
  v_print integer := 0;
begin
  perform public.cemetery_require_role(p_org_id, 'manager');
  perform pg_advisory_xact_lock(hashtextextended('cemetery_statements:' || p_org_id::text, 0));
  select coalesce(nullif(btrim(trading_name), ''), legal_name) into v_org_name from public.organizations where id = p_org_id;
  for r in
    select s.*, h.phone_e164, h.email
      from public.cemetery_statements s
      join public.cemetery_messages m on m.id = s.message_id
      join public.cemetery_purchasers h on h.id = s.purchaser_id
     where s.org_id = p_org_id and s.fallback_channel is null and m.status in ('failed', 'blocked')
     order by s.created_at
     for update of s
  loop
    v_channel := case
      when r.channel in ('whatsapp', 'email') and r.phone_e164 is not null
           and not exists (select 1 from public.cemetery_channel_blocks b where b.org_id = p_org_id and b.channel = 'sms' and b.address = r.phone_e164)
        then 'sms'
      when r.channel = 'sms' and r.email is not null
           and not exists (select 1 from public.cemetery_channel_blocks b where b.org_id = p_org_id and b.channel = 'email' and lower(b.address) = lower(r.email))
        then 'email'
      else 'print' end;
    v_address := case v_channel when 'sms' then r.phone_e164 when 'email' then r.email end;
    if v_channel = 'print' then
      update public.cemetery_statements set fallback_channel = 'print', fallback_at = now() where id = r.id;
      v_print := v_print + 1;
    else
      v_msg := public.cemetery_enqueue_message(p_org_id, v_channel, v_address,
                 public.cemetery_statement_text((select s from public.cemetery_statements s where s.id = r.id), v_org_name, v_channel),
                 'transactional', r.purchaser_id, null, 'monthly_statement', null, null, 'system', 'stmt-fb-' || r.id::text);
      update public.cemetery_statements
         set fallback_channel = v_channel, fallback_message_id = (v_msg ->> 'message_id')::uuid, fallback_at = now()
       where id = r.id;
      v_queued := v_queued + 1;
    end if;
  end loop;
  return jsonb_build_object('queued', v_queued, 'to_print', v_print);
end;
$$;
create or replace function public.cemetery_statement_lines(p_purchaser_id uuid, p_from date, p_to date, p_first boolean)
returns jsonb
language sql
stable
security invoker
set search_path = public
as $$
  with items as (
    select 'invoice'::text as item_kind, id as item_id, issue_date as d, number as ref,
           case when kind = 'invoice' then 'Invoice' else 'Credit note' end as label,
           case when kind = 'invoice' then gross_total else -gross_total end as amount, created_at, status, voided_at
      from public.cemetery_invoices where purchaser_id = p_purchaser_id
    union all
    select 'payment', id, received_on, receipt_number, 'Payment', -amount, created_at, 'issued', null
      from public.cemetery_ledger_payments where purchaser_id = p_purchaser_id
  ),
  counted as (select item_kind, item_id, counted_as from public.cemetery_statement_items where purchaser_id = p_purchaser_id),
  lines as (
    select i.d, i.ref, i.label, i.amount, i.created_at, i.d < p_from as adjustment, i.item_kind, i.item_id,
           'item'::text as counted_as
      from items i
     where i.status = 'issued' and i.d <= p_to and (not p_first or i.d >= p_from)
       and not exists (select 1 from counted c where c.item_kind = i.item_kind and c.item_id = i.item_id and c.counted_as = 'item')
    union all
    select (i.voided_at at time zone 'Africa/Johannesburg')::date, i.ref, i.label || ' voided', -i.amount, i.voided_at,
           (i.voided_at at time zone 'Africa/Johannesburg')::date < p_from,
           i.item_kind, i.item_id, 'void_reversal'
      from items i
     where i.status = 'void' and (i.voided_at at time zone 'Africa/Johannesburg')::date <= p_to
       and exists (select 1 from counted c where c.item_kind = i.item_kind and c.item_id = i.item_id and c.counted_as = 'item')
       and not exists (select 1 from counted c where c.item_kind = i.item_kind and c.item_id = i.item_id and c.counted_as = 'void_reversal')
  )
  select coalesce(jsonb_agg(jsonb_build_object('date', d, 'ref', ref, 'label', label, 'amount', amount,
                                               'adjustment', adjustment, 'item_kind', item_kind, 'item_id', item_id,
                                               'counted_as', counted_as)
                            order by adjustment desc, d, created_at), '[]'::jsonb)
    from lines;
$$;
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
  v_res public.ai_call_reservations%rowtype;
  v_existing public.ai_usage_ledger%rowtype;
begin
  p_request_ref := nullif(btrim(p_request_ref), '');
  if p_status not in ('ok', 'error', 'refused') then
    raise exception 'ai_invalid_status' using errcode = '22023';
  end if;
  -- (209) idempotent: a reference already recorded returns what was recorded.
  if p_request_ref is not null then
    select * into v_existing from public.ai_usage_ledger where org_id = p_org_id and request_ref = p_request_ref;
    if found then
      v_spent := public.ai_month_spend(p_org_id);
      select monthly_allowance_zar into v_allowance from public.ai_org_budgets where org_id = p_org_id;
      return jsonb_build_object('cost_zar', v_existing.cost_zar, 'spent_zar', round(v_spent, 2),
        'percent', case when coalesce(v_allowance, 0) > 0 then round(v_spent * 100 / v_allowance, 1) end,
        'new_alerts', '[]'::jsonb, 'replayed', true);
    end if;
    select * into v_res from public.ai_call_reservations where org_id = p_org_id and request_ref = p_request_ref;
  end if;
  select * into v_price from public.ai_model_prices where model = p_model and active;
  -- (209) a price switched off while the call was in flight: charge at the price reserved with it.
  if not found and v_res.id is not null and v_res.model = p_model and v_res.output_usd_per_mtok is not null then
    v_price.input_usd_per_mtok := v_res.input_usd_per_mtok;
    v_price.output_usd_per_mtok := v_res.output_usd_per_mtok;
    v_price.cache_read_usd_per_mtok := v_res.cache_read_usd_per_mtok;
    v_price.cache_write_usd_per_mtok := v_res.cache_write_usd_per_mtok;
  elsif not found then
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
  -- Settle the reservation made for this call (migration 208).
  delete from public.ai_call_reservations where org_id = p_org_id and request_ref = p_request_ref;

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
