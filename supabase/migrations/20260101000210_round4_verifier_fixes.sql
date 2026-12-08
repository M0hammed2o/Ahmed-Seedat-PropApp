-- Fixes for the independent verifier's round-4 findings on 209 (2026-11-18, verdict FAIL). Regression tests:
-- cemetery_round4_fixes.test.sql.
--   1 (High) / 2 (Medium) Running a month EARLIER than a customer's latest statement split the balance chain (later
--     statements kept a wrong balance) or failed the whole run. A customer who already has a statement for a later
--     month is now skipped (reported as skipped_later_statement); their late items appear on their next statement.
--   3 (Medium) First statement: the opening balance and the items recorded as counted came from two queries that
--     could see different data. Both now come from ONE query: the opening is the sum of exactly the items recorded.
--   4 (Low) Statements produced before 209 have no counted-items record. 210 refuses to apply if any exist, so they
--     are reviewed by hand rather than double-counted (none exist: 207 was never deployed).
--   5 (Low) A void is marked "earlier month" only when it happened before the statement's period.
--   6 (Low) A request reference longer than 120 characters is refused (it could not be matched when recording).
-- Rollback: supabase/rollback/20260101000210_down.sql.

do $$
begin
  -- A customer whose FIRST statement recorded nothing although it had a balance or lines was produced before 209.
  -- (Later statements in a quiet month legitimately record nothing.) Corrected after round-5 verification.
  if exists (select 1 from public.cemetery_statements s
              where not exists (select 1 from public.cemetery_statements e
                                 where e.purchaser_id = s.purchaser_id and e.period < s.period)
                and not exists (select 1 from public.cemetery_statement_items i where i.statement_id = s.id)
                and (s.opening_balance <> 0 or jsonb_array_length(s.lines) > 0)) then
    raise exception 'Statements without a counted-items record exist (produced before migration 209); review them before applying 210.';
  end if;
end $$;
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
     where i.status = 'void'
       and exists (select 1 from counted c where c.item_kind = i.item_kind and c.item_id = i.item_id and c.counted_as = 'item')
       and not exists (select 1 from counted c where c.item_kind = i.item_kind and c.item_id = i.item_id and c.counted_as = 'void_reversal')
  )
  select coalesce(jsonb_agg(jsonb_build_object('date', d, 'ref', ref, 'label', label, 'amount', amount,
                                               'adjustment', adjustment, 'item_kind', item_kind, 'item_id', item_id,
                                               'counted_as', counted_as)
                            order by adjustment desc, d, created_at), '[]'::jsonb)
    from lines;
$$;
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
  perform pg_advisory_xact_lock(hashtextextended('cemetery_statements:' || p_org_id::text || v_period::text, 0));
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
create or replace function public.ai_reserve_call(p_org_id uuid, p_feature text, p_model text default null,
                                                  p_request_ref text default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_b public.ai_org_budgets%rowtype;
  v_price public.ai_model_prices%rowtype;
  v_rate numeric;
  v_spent numeric;
  v_inflight numeric := 0;
  v_est numeric := 0;
  v_limit numeric;
  v_reason text;
  v_minute integer;
  v_day integer;
  v_ref text := coalesce(nullif(btrim(p_request_ref), ''), 'res-' || gen_random_uuid()::text);
begin
  if length(coalesce(p_request_ref, '')) > 120 then
    raise exception 'ai_invalid_request_ref: a request reference is at most 120 characters' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('ai_reserve:' || p_org_id::text, 0));
  select * into v_b from public.ai_org_budgets where org_id = p_org_id;
  v_spent := public.ai_month_spend(p_org_id);
  if v_b.org_id is null then
    v_reason := 'no_budget';
  elsif not v_b.enabled then
    v_reason := 'disabled';
  else
    v_limit := coalesce(v_b.hard_limit_zar, v_b.monthly_allowance_zar);
    if p_model is not null then
      select * into v_price from public.ai_model_prices where model = p_model and active;
      if not found then
        v_reason := 'unpriced_model';
      else
        select usd_to_zar into v_rate from public.ai_cost_settings;
        v_est := (4000 * v_price.input_usd_per_mtok + v_b.max_output_tokens * v_price.output_usd_per_mtok) / 1000000.0
                 * coalesce(v_rate, 0);
      end if;
    end if;
    delete from public.ai_call_reservations where org_id = p_org_id and created_at < now() - interval '10 minutes';
    select coalesce(sum(est_cost_zar), 0) into v_inflight from public.ai_call_reservations where org_id = p_org_id;
    select (select count(*) from public.ai_usage_ledger
             where org_id = p_org_id and status <> 'blocked' and occurred_at > now() - interval '1 minute')
           + (select count(*) from public.ai_call_reservations
               where org_id = p_org_id and created_at > now() - interval '1 minute'),
           (select count(*) from public.ai_usage_ledger
             where org_id = p_org_id and status <> 'blocked' and occurred_at > now() - interval '1 day')
           + (select count(*) from public.ai_call_reservations where org_id = p_org_id)
      into v_minute, v_day;
    if v_reason is null and (exists (select 1 from public.ai_call_reservations where org_id = p_org_id and request_ref = left(v_ref, 120))
                             or exists (select 1 from public.ai_usage_ledger where org_id = p_org_id and request_ref = left(v_ref, 120))) then
      v_reason := 'duplicate_request';
    end if;
    if v_reason is not null then
      null;
    elsif v_spent >= v_limit or v_spent + v_inflight + v_est > v_limit then
      v_reason := 'hard_limit_reached';
    elsif v_minute >= v_b.requests_per_minute then
      v_reason := 'rate_limited_minute';
    elsif v_day >= v_b.requests_per_day then
      v_reason := 'rate_limited_day';
    end if;
  end if;
  if v_reason is not null then
    insert into public.ai_usage_ledger (org_id, feature, model, status, block_reason)
    values (p_org_id, left(coalesce(p_feature, 'unknown'), 60), p_model, 'blocked', v_reason);
  else
    insert into public.ai_call_reservations (org_id, request_ref, feature, model, est_cost_zar, input_usd_per_mtok,
                                             output_usd_per_mtok, cache_read_usd_per_mtok, cache_write_usd_per_mtok)
    values (p_org_id, left(v_ref, 120), left(coalesce(p_feature, 'unknown'), 60), p_model, round(v_est, 4),
            v_price.input_usd_per_mtok, v_price.output_usd_per_mtok, v_price.cache_read_usd_per_mtok,
            v_price.cache_write_usd_per_mtok);
  end if;
  return jsonb_build_object(
    'allowed', v_reason is null,
    'reason', v_reason,
    'spent_zar', round(v_spent, 2),
    'allowance_zar', v_b.monthly_allowance_zar,
    'limit_zar', v_limit,
    'max_output_tokens', v_b.max_output_tokens,
    'request_ref', case when v_reason is null then left(v_ref, 120) end
  );
end;
$$;
