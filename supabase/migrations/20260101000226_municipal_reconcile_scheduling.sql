-- 226: fair, resumable scheduling for municipal re-reconciliation (daily job step, 2026-11-23).
--
-- Before: the daily job loaded EVERY account's full inputs to hash them (3.7 s for 11 unchanged
-- accounts locally) and walked a fixed list under a time budget, so accounts at the end of the list
-- could be starved day after day. Now:
--   * triggers stamp `reconcile_input_changed_at` whenever an account's CONFIRMED inputs change
--     (statement confirmed/superseded, payment added/changed/removed, dispute outcome recorded,
--     reconciliation settings changed, a verified reading on a municipal main/check meter of the
--     property -- throttled to once per 10 minutes per account -- or a tariff schedule for the
--     account's municipality becoming verified);
--   * `municipal_due_accounts(limit)` returns only accounts changed since their last successful
--     run, least-recently-attempted first and interleaved across organisations (fairness), skipping
--     accounts in failure backoff and parking accounts after 8 consecutive failures (dead letter);
--   * the runner records each attempt, success and failure (exponential backoff, capped at 24 h).
-- Idempotent and resumable: an interrupted job leaves accounts due; the per-account run lock (224)
-- still prevents concurrent runs. No new infrastructure.

alter table public.municipal_accounts
  add column reconcile_input_changed_at timestamptz not null default now(),
  add column reconcile_last_attempt_at timestamptz,
  add column reconcile_last_success_at timestamptz,
  add column reconcile_failures integer not null default 0 check (reconcile_failures between 0 and 1000),
  add column reconcile_next_attempt_at timestamptz,
  add column reconcile_last_error text check (reconcile_last_error is null or char_length(reconcile_last_error) <= 500);
-- Accounts reconciled before 226: their latest completed run counts as the last success.
update public.municipal_accounts a
   set reconcile_last_success_at = r.last_done,
       reconcile_last_attempt_at = r.last_done
  from (select account_id, max(coalesce(completed_at, created_at)) last_done
          from public.municipal_reconciliation_runs where status = 'completed' group by account_id) r
 where r.account_id = a.id;
-- Statements confirmed after that run still need one.
update public.municipal_accounts a
   set reconcile_input_changed_at = coalesce(
         (select max(s.confirmed_at) from public.municipal_statements s where s.account_id = a.id), a.created_at);
create index municipal_accounts_reconcile_due_idx
  on public.municipal_accounts (reconcile_last_attempt_at nulls first) where active;
grant select (reconcile_input_changed_at, reconcile_last_attempt_at, reconcile_last_success_at,
  reconcile_failures, reconcile_next_attempt_at) on public.municipal_accounts to authenticated;

-- Stamp helper (security definer: called from triggers on tables clients write under RLS).
create or replace function public.municipal_mark_inputs_changed(p_account_ids uuid[])
returns void
language sql
security definer
set search_path = public
as $$
  update public.municipal_accounts
     set reconcile_input_changed_at = now()
   where id = any(p_account_ids);
$$;

create or replace function public.municipal_inputs_changed_trigger()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_acc uuid;
begin
  if tg_table_name = 'municipal_statements' then
    if (tg_op = 'UPDATE' and new.status is distinct from old.status and (new.status in ('confirmed', 'superseded') or old.status = 'confirmed')) then
      perform public.municipal_mark_inputs_changed(array[new.account_id]);
    end if;
  elsif tg_table_name = 'municipal_account_payments' then
    v_acc := coalesce(new.account_id, old.account_id);
    perform public.municipal_mark_inputs_changed(array[v_acc]);
  elsif tg_table_name = 'municipal_disputes' then
    if new.status is distinct from old.status and new.status in ('resolved', 'rejected') then
      perform public.municipal_mark_inputs_changed(array[new.account_id]);
    end if;
  elsif tg_table_name = 'municipal_accounts' then
    if (new.balance_tolerance, new.consumption_tolerance_pct, new.high_usage_ratio, new.payment_lag_days, new.responsibility)
       is distinct from (old.balance_tolerance, old.consumption_tolerance_pct, old.high_usage_ratio, old.payment_lag_days, old.responsibility) then
      new.reconcile_input_changed_at := now();
    end if;
  elsif tg_table_name = 'meter_telemetry_readings' then
    -- Only verified readings on municipal main/check meters matter; at most one stamp per account
    -- per 10 minutes, so frequent telemetry never turns into a write per reading.
    if new.verification_status in ('verified', 'not_required')
       and exists (select 1 from public.utility_meters m
                    where m.id = new.meter_id and m.ownership = 'municipal' and m.meter_role in ('main', 'check')) then
      update public.municipal_accounts
         set reconcile_input_changed_at = now()
       where property_id = new.property_id and active
         and reconcile_input_changed_at < now() - interval '10 minutes';
    end if;
  elsif tg_table_name = 'municipal_tariff_schedules' then
    if new.verified_at is not null and (tg_op = 'INSERT' or old.verified_at is distinct from new.verified_at
        or old.blocks is distinct from new.blocks) then
      update public.municipal_accounts set reconcile_input_changed_at = now()
       where municipality_code = new.municipality_code and active;
    end if;
  end if;
  return coalesce(new, old);
end;
$$;

create trigger municipal_statements_inputs_changed after update of status on public.municipal_statements
  for each row execute function public.municipal_inputs_changed_trigger();
create trigger municipal_payments_inputs_changed after insert or update or delete on public.municipal_account_payments
  for each row execute function public.municipal_inputs_changed_trigger();
create trigger municipal_disputes_inputs_changed after update of status on public.municipal_disputes
  for each row execute function public.municipal_inputs_changed_trigger();
create trigger municipal_accounts_inputs_changed before update on public.municipal_accounts
  for each row execute function public.municipal_inputs_changed_trigger();
create trigger meter_readings_municipal_inputs_changed after insert or update of verification_status on public.meter_telemetry_readings
  for each row execute function public.municipal_inputs_changed_trigger();
create trigger municipal_tariffs_inputs_changed after insert or update on public.municipal_tariff_schedules
  for each row execute function public.municipal_inputs_changed_trigger();

-- Accounts due for re-reconciliation, fair across organisations.
create or replace function public.municipal_due_accounts(p_limit integer default 50)
returns table (account_id uuid, org_id uuid, attempts_rank bigint)
language sql
stable
security definer
set search_path = public
as $$
  with due as (
    select a.id, a.org_id, a.reconcile_last_attempt_at
      from public.municipal_accounts a
      join public.organizations o on o.id = a.org_id and o.utilities_enabled
     where a.active
       and a.reconcile_failures < 8
       and (a.reconcile_next_attempt_at is null or a.reconcile_next_attempt_at <= now())
       and (a.reconcile_last_success_at is null or a.reconcile_input_changed_at > a.reconcile_last_success_at)
       and exists (select 1 from public.municipal_statements s where s.account_id = a.id and s.status = 'confirmed')
  ), ranked as (
    select id, org_id, reconcile_last_attempt_at,
           row_number() over (partition by org_id order by reconcile_last_attempt_at nulls first, id) as rn
      from due
  )
  select id, org_id, rn from ranked
   order by rn, reconcile_last_attempt_at nulls first, id
   limit greatest(1, least(coalesce(p_limit, 50), 500));
$$;

-- Accounts parked after repeated failures (for the daily report).
create or replace function public.municipal_reconcile_dead_letters()
returns table (account_id uuid, org_id uuid, property_id uuid, failures integer, last_error text, last_attempt_at timestamptz)
language sql
stable
security definer
set search_path = public
as $$
  select id, org_id, property_id, reconcile_failures, reconcile_last_error, reconcile_last_attempt_at
    from public.municipal_accounts where active and reconcile_failures >= 8;
$$;

revoke all on function public.municipal_mark_inputs_changed(uuid[]) from public, anon, authenticated;
revoke all on function public.municipal_inputs_changed_trigger() from public, anon, authenticated;
revoke all on function public.municipal_due_accounts(integer) from public, anon, authenticated;
revoke all on function public.municipal_reconcile_dead_letters() from public, anon, authenticated;
grant execute on function public.municipal_due_accounts(integer) to service_role;
grant execute on function public.municipal_reconcile_dead_letters() to service_role;
grant execute on function public.municipal_mark_inputs_changed(uuid[]) to service_role;
