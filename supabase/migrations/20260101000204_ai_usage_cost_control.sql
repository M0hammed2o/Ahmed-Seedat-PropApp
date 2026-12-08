-- AI usage metering and cost control (owner review 2026-11-18).
--
-- NextGen Intelligence includes AI processing in each organisation's subscription within a fair-use allowance, so
-- every model call must be metered and capped before any assistant is switched on. Platform-owned (NextGen's
-- controls), separate from the commercial subscription price (nothing here derives from it):
--   * ai_model_prices      per-model token prices (USD per million tokens: input, output, cache read, cache write),
--                          editable; a call to a model without a price is refused (it cannot be accounted for).
--   * ai_cost_settings     the USD->ZAR rate used for budgets (configurable, dated).
--   * ai_org_budgets       per organisation: monthly fair-use allowance (ZAR), an optional higher hard limit,
--                          per-minute and per-day request limits, a per-request output cap, an on/off switch.
--                          No budget row = no AI for that organisation (deny by default).
--   * ai_usage_ledger      one row per call (or refused attempt): real token counts incl. cache, cost in USD and
--                          ZAR at the prices in force; append-only.
--   * ai_budget_alerts     80% and 100% of the allowance, once per organisation per SAST month.
-- ai_reserve_call() is checked before every call (switch, hard limit, rate limits); ai_record_usage() after it.
-- Only the service role (server code, Platform Admin) writes; an organisation's managers may read their own usage.
-- Rollback: supabase/rollback/20260101000204_down.sql.

create table public.ai_model_prices (
  model text primary key check (length(model) between 1 and 100),
  provider text not null default 'anthropic',
  input_usd_per_mtok numeric(10, 4) not null check (input_usd_per_mtok >= 0),
  output_usd_per_mtok numeric(10, 4) not null check (output_usd_per_mtok >= 0),
  cache_read_usd_per_mtok numeric(10, 4) not null check (cache_read_usd_per_mtok >= 0),
  cache_write_usd_per_mtok numeric(10, 4) not null check (cache_write_usd_per_mtok >= 0),
  source text not null,
  active boolean not null default true,
  updated_at timestamptz not null default now()
);

-- Anthropic first-party list prices as cached in the Claude API reference on 2026-11-03. Cache reads: published
-- figure where given (Opus 5.5 $0.20, Sonnet 5.5 $0.10), otherwise 0.1x input; cache writes: 1.25x input (5-minute
-- cache). Edit these rows when prices change; a mock row (zero cost) supports local development.
insert into public.ai_model_prices (model, input_usd_per_mtok, output_usd_per_mtok, cache_read_usd_per_mtok,
                                    cache_write_usd_per_mtok, source) values
  ('claude-opus-5-5', 4.00, 20.00, 0.20, 5.00, 'Anthropic list price, cached 2026-11-03'),
  ('claude-sonnet-5-5', 2.00, 10.00, 0.10, 2.50, 'Anthropic list price, cached 2026-11-03'),
  ('claude-haiku-5-5', 0.10, 0.50, 0.01, 0.125, 'Anthropic list price (prompts up to 100K tokens), cached 2026-11-03; cache read 0.1x, write 1.25x input'),
  ('mock', 0, 0, 0, 0, 'Local development mock provider: no cost');
update public.ai_model_prices set provider = 'mock' where model = 'mock';

create table public.ai_cost_settings (
  id boolean primary key default true check (id),
  usd_to_zar numeric(10, 4) not null check (usd_to_zar > 0),
  rate_source text not null,
  updated_at timestamptz not null default now()
);
insert into public.ai_cost_settings (usd_to_zar, rate_source)
values (16.69, 'ECB reference rate 2026-10-30 (as used in the Cemetery V2 cost estimate); update before production');

create table public.ai_org_budgets (
  org_id uuid primary key references public.organizations(id) on delete cascade,
  enabled boolean not null default true,
  monthly_allowance_zar numeric(12, 2) not null check (monthly_allowance_zar >= 0),
  hard_limit_zar numeric(12, 2) check (hard_limit_zar is null or hard_limit_zar >= 0),
  requests_per_minute integer not null default 20 check (requests_per_minute between 1 and 10000),
  requests_per_day integer not null default 1000 check (requests_per_day between 1 and 1000000),
  max_output_tokens integer not null default 2000 check (max_output_tokens between 64 and 128000),
  notes text check (notes is null or length(notes) <= 500),
  updated_by uuid references auth.users(id) on delete set null,
  updated_at timestamptz not null default now(),
  check (hard_limit_zar is null or hard_limit_zar >= monthly_allowance_zar)
);
comment on table public.ai_org_budgets is
  'AI fair-use allowance per organisation (ZAR/month), separate from the subscription price. The hard limit (or the '
  'allowance when unset) stops further calls for the month. Migration 204.';

create table public.ai_usage_ledger (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete cascade,
  occurred_at timestamptz not null default now(),
  feature text not null check (length(feature) between 1 and 60),
  model text,
  status text not null check (status in ('ok', 'error', 'refused', 'blocked')),
  block_reason text check (block_reason is null or length(block_reason) <= 60),
  input_tokens integer not null default 0 check (input_tokens >= 0),
  output_tokens integer not null default 0 check (output_tokens >= 0),
  cache_read_tokens integer not null default 0 check (cache_read_tokens >= 0),
  cache_write_tokens integer not null default 0 check (cache_write_tokens >= 0),
  cost_usd numeric(14, 6) not null default 0 check (cost_usd >= 0),
  cost_zar numeric(14, 4) not null default 0 check (cost_zar >= 0),
  request_ref text check (request_ref is null or length(request_ref) <= 120),
  unique (org_id, request_ref)
);
create index ai_usage_ledger_org_time_idx on public.ai_usage_ledger (org_id, occurred_at desc);

create table public.ai_budget_alerts (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete cascade,
  period date not null,
  threshold integer not null check (threshold in (80, 100)),
  spent_zar numeric(12, 2) not null,
  allowance_zar numeric(12, 2) not null,
  created_at timestamptz not null default now(),
  notified_at timestamptz,
  unique (org_id, period, threshold)
);

create or replace function public.ai_ledger_immutable()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  raise exception 'ai_ledger_immutable: AI usage records cannot be edited or deleted' using errcode = 'P0001';
end;
$$;
create trigger ai_usage_ledger_immutable before update or delete on public.ai_usage_ledger
  for each row execute function public.ai_ledger_immutable();

alter table public.ai_model_prices enable row level security;
alter table public.ai_cost_settings enable row level security;
alter table public.ai_org_budgets enable row level security;
alter table public.ai_usage_ledger enable row level security;
alter table public.ai_budget_alerts enable row level security;
-- An organisation's managers can read their own allowance, usage and alerts; nobody but the service role writes.
create policy ai_org_budgets_select_own on public.ai_org_budgets
  for select to authenticated using (public.has_org_role(org_id, 'manager'));
create policy ai_usage_ledger_select_own on public.ai_usage_ledger
  for select to authenticated using (public.has_org_role(org_id, 'manager'));
create policy ai_budget_alerts_select_own on public.ai_budget_alerts
  for select to authenticated using (public.has_org_role(org_id, 'manager'));
revoke all on public.ai_model_prices, public.ai_cost_settings, public.ai_org_budgets, public.ai_usage_ledger,
              public.ai_budget_alerts from authenticated, anon;
grant select on public.ai_org_budgets, public.ai_usage_ledger, public.ai_budget_alerts to authenticated;
grant all on public.ai_model_prices, public.ai_cost_settings, public.ai_org_budgets, public.ai_usage_ledger,
             public.ai_budget_alerts to service_role;

-- Start of the current South African month.
create or replace function public.ai_period_start(p_at timestamptz default now())
returns date
language sql
stable
as $$
  select date_trunc('month', (p_at at time zone 'Africa/Johannesburg'))::date;
$$;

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

-- Before a call. Returns {allowed, reason, spent_zar, allowance_zar, limit_zar, max_output_tokens}. A refused attempt
-- is recorded as status 'blocked' (zero cost) so abuse is visible.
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

-- After a call: record real token usage at the prices in force, then raise 80% / 100% alerts once per month.
-- Idempotent per (org, request_ref). Returns {cost_zar, spent_zar, percent, new_alerts}.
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

-- Platform view: every organisation with a budget or usage this month.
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

revoke all on function public.ai_ledger_immutable() from public, anon, authenticated;
revoke all on function public.ai_period_start(timestamptz) from public, anon;
revoke all on function public.ai_month_spend(uuid) from public, anon, authenticated;
revoke all on function public.ai_reserve_call(uuid, text) from public, anon, authenticated;
revoke all on function public.ai_record_usage(uuid, text, text, text, integer, integer, integer, integer, text) from public, anon, authenticated;
revoke all on function public.ai_usage_overview(date) from public, anon, authenticated;
grant execute on function public.ai_period_start(timestamptz) to authenticated, service_role;
grant execute on function public.ai_month_spend(uuid) to service_role;
grant execute on function public.ai_reserve_call(uuid, text) to service_role;
grant execute on function public.ai_record_usage(uuid, text, text, text, integer, integer, integer, integer, text) to service_role;
grant execute on function public.ai_usage_overview(date) to service_role;
