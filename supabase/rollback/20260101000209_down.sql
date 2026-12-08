-- ROLLBACK of migration 209. NOT a migration: run by hand, as one transaction (psql -1 -v ON_ERROR_STOP=1 -f ...).
-- Restores the 207 / 208 bodies verbatim (re-opening the round-3 findings). Statements produced with 209 keep their
-- adjustment lines (they are frozen records).
drop table if exists public.cemetery_statement_items;
drop trigger if exists cemetery_statements_no_truncate on public.cemetery_statements;
drop trigger if exists cemetery_statement_runs_no_truncate on public.cemetery_statement_runs;
drop function if exists public.cemetery_statements_no_truncate();
grant truncate on public.cemetery_statements, public.cemetery_statement_runs to service_role;

-- Verbatim from 20260101000207_cemetery_monthly_statements.sql:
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
    v_stmt := public.cemetery_statement(p.id, v_period, v_end);
    continue when (v_stmt ->> 'closing_balance')::numeric = 0 and jsonb_array_length(v_stmt -> 'lines') = 0;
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
           coalesce(sum((l ->> 'amount')::numeric) filter (where l ->> 'label' = 'Invoice'), 0),
           coalesce(-sum((l ->> 'amount')::numeric) filter (where l ->> 'label' = 'Credit note'), 0),
           coalesce(-sum((l ->> 'amount')::numeric) filter (where l ->> 'label' = 'Payment'), 0),
           (v_stmt ->> 'closing_balance')::numeric, v_stmt -> 'lines', p.preferred_language, v_channel, v_address
      from (select 1) one left join jsonb_array_elements(v_stmt -> 'lines') l on true
    returning * into v_row;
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
                            'already_produced', v_existing, 'run_id', v_run);
end;
$$;

-- Verbatim from 20260101000207_cemetery_monthly_statements.sql:
create or replace function public.cemetery_statement_text(p_statement public.cemetery_statements, p_org_name text, p_channel text)
returns text
language plpgsql
stable
set search_path = public
as $$
declare
  s public.cemetery_statements := p_statement;
  v_month text := public.cemetery_month_name(s.period, s.language);
  v_balance text;
  v_lines text;
begin
  if s.language = 'zu' then
    v_balance := case when s.closing_balance > 0 then 'imali okufanele uyikhokhe ' || public.cemetery_fmt_money(s.closing_balance)
                      when s.closing_balance < 0 then 'unemali eyeqile engu-' || public.cemetery_fmt_money(-s.closing_balance)
                      else 'awukweleti lutho' end;
  else
    v_balance := case when s.closing_balance > 0 then 'amount due ' || public.cemetery_fmt_money(s.closing_balance)
                      when s.closing_balance < 0 then 'in credit ' || public.cemetery_fmt_money(-s.closing_balance)
                      else 'nothing owing' end;
  end if;
  if p_channel = 'sms' then
    return left(case when s.language = 'zu'
      then p_org_name || ' isitatimende ' || v_month || ': ekuqaleni ' || public.cemetery_fmt_money(s.opening_balance)
           || ', izindleko ' || public.cemetery_fmt_money(s.charges - s.credits) || ', ukukhokha '
           || public.cemetery_fmt_money(s.payments) || ', ' || v_balance || '. Imibuzo: phendula STAFF.'
      else p_org_name || ' statement ' || v_month || ': opening ' || public.cemetery_fmt_money(s.opening_balance)
           || ', charges ' || public.cemetery_fmt_money(s.charges - s.credits) || ', paid '
           || public.cemetery_fmt_money(s.payments) || ', ' || v_balance || '. Queries: reply STAFF.'
      end, 306);
  end if;
  select string_agg(to_char((l ->> 'date')::date, 'DD Mon') || ' ' || (l ->> 'label') || ' ' || (l ->> 'ref') || ' '
                    || public.cemetery_fmt_money((l ->> 'amount')::numeric), E'\n' order by ord)
    into v_lines
    from jsonb_array_elements(s.lines) with ordinality as x(l, ord)
   where ord <= 15;
  return case when s.language = 'zu'
    then p_org_name || E' - isitatimende sika-' || v_month || E'\n'
         || 'Ibhalansi ekuqaleni: ' || public.cemetery_fmt_money(s.opening_balance) || E'\n'
         || coalesce(v_lines || E'\n', 'Akukho okwenzekile kule nyanga.' || E'\n')
         || case when jsonb_array_length(s.lines) > 15 then '(nokunye okungu-' || (jsonb_array_length(s.lines) - 15) || E')\n' else '' end
         || 'Ibhalansi ekugcineni: ' || v_balance || '.' || E'\n' || 'Imibuzo: phendula STAFF.'
    else p_org_name || ' - statement for ' || v_month || E'\n'
         || 'Opening balance: ' || public.cemetery_fmt_money(s.opening_balance) || E'\n'
         || coalesce(v_lines || E'\n', 'No transactions this month.' || E'\n')
         || case when jsonb_array_length(s.lines) > 15 then '(and ' || (jsonb_array_length(s.lines) - 15) || E' more)\n' else '' end
         || 'Closing balance: ' || v_balance || '.' || E'\n' || 'Queries: reply STAFF.'
    end;
end;
$$;

-- Verbatim from 20260101000207_cemetery_monthly_statements.sql:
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
      when r.channel = 'sms' and r.email is not null then 'email'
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

-- Verbatim from 20260101000207_cemetery_monthly_statements.sql:
create or replace function public.cemetery_statement_delivery(p_org_id uuid, p_period date)
returns table (statement_id uuid, purchaser_id uuid, full_name text, closing_balance numeric, channel text, delivery text,
               fallback_channel text, fallback_delivery text, needs_print boolean)
language sql
stable
security invoker
set search_path = public
as $$
  select s.id, s.purchaser_id, h.full_name, s.closing_balance, s.channel, m.status, s.fallback_channel, fm.status,
         s.channel = 'print' or coalesce(s.fallback_channel = 'print', false)
    from public.cemetery_statements s
    join public.cemetery_purchasers h on h.id = s.purchaser_id
    left join public.cemetery_messages m on m.id = s.message_id
    left join public.cemetery_messages fm on fm.id = s.fallback_message_id
   where s.org_id = p_org_id and s.period = date_trunc('month', p_period)::date
   order by h.full_name;
$$;

-- Verbatim from 20260101000208_round2_verifier_fixes.sql:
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
    insert into public.ai_call_reservations (org_id, request_ref, feature, model, est_cost_zar)
    values (p_org_id, left(v_ref, 120), left(coalesce(p_feature, 'unknown'), 60), p_model, round(v_est, 4))
    on conflict (org_id, request_ref) do nothing;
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

-- Verbatim from 20260101000208_round2_verifier_fixes.sql:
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

drop function if exists public.cemetery_statement_lines(uuid, date, date, boolean);
drop table if exists public.cemetery_statement_items;
drop function if exists public.cemetery_statement_items_immutable();
alter table public.ai_call_reservations drop column if exists cache_write_usd_per_mtok,
  drop column if exists cache_read_usd_per_mtok, drop column if exists output_usd_per_mtok,
  drop column if exists input_usd_per_mtok;
