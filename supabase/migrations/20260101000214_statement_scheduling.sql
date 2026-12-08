-- Automated monthly statement scheduling with approval (owner brief 2026-11-18, phase 4: "configurable automated
-- statement scheduling, while retaining appropriate approval controls").
--   * Per organisation: on/off, the day of the month (1-28, SAST) and whether a person must approve each run.
--   * On that day the daily job PROPOSES last month's run: a dry run is stored (how many statements, by channel).
--     With approval required (the default) nothing is produced or sent until a manager approves the proposal; the
--     approval then produces and queues the statements (cemetery_run_statements). A rejected proposal sends nothing.
--   * Without approval the job produces the run directly; the proposal row still records what was sent and why.
--   * One proposal per organisation per month; decisions are audited and cannot be changed afterwards.
-- Rollback: supabase/rollback/20260101000214_down.sql.

create table public.cemetery_statement_schedules (
  org_id uuid primary key references public.organizations(id) on delete restrict,
  id uuid not null default gen_random_uuid() unique,
  enabled boolean not null default false,
  day_of_month integer not null default 3 check (day_of_month between 1 and 28),
  require_approval boolean not null default true,
  updated_by uuid references auth.users(id) on delete set null,
  updated_at timestamptz not null default now()
);

create table public.cemetery_statement_proposals (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete restrict,
  period date not null check (period = date_trunc('month', period)::date),
  preview jsonb not null,
  status text not null default 'pending' check (status in ('pending', 'approved', 'rejected', 'sent_automatically')),
  run_result jsonb,
  proposed_at timestamptz not null default now(),
  decided_by uuid references auth.users(id) on delete set null,
  decided_at timestamptz,
  decision_note text check (decision_note is null or length(decision_note) <= 500),
  unique (org_id, period)
);

create or replace function public.cemetery_statement_proposals_guard()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if TG_OP = 'DELETE' then
    raise exception 'cemetery_history_immutable: statement proposals are kept' using errcode = 'P0001';
  end if;
  if old.status <> 'pending' then
    raise exception 'cemetery_history_immutable: a decided proposal cannot change' using errcode = 'P0001';
  end if;
  return new;
end;
$$;
create trigger cemetery_statement_proposals_guard before update or delete on public.cemetery_statement_proposals
  for each row execute function public.cemetery_statement_proposals_guard();
create trigger cemetery_statement_proposals_audit_trigger after insert or update on public.cemetery_statement_proposals
  for each row execute function public.cemetery_audit_trigger('id', 'period', 'status', 'decided_by');
create trigger cemetery_statement_schedules_audit_trigger after insert or update on public.cemetery_statement_schedules
  for each row execute function public.cemetery_audit_trigger('id', 'org_id', 'enabled', 'day_of_month', 'require_approval');

alter table public.cemetery_statement_schedules enable row level security;
alter table public.cemetery_statement_proposals enable row level security;
create policy cemetery_statement_schedules_select on public.cemetery_statement_schedules
  for select to authenticated using (org_id in (select public.cemetery_org_ids('accountant')));
create policy cemetery_statement_proposals_select on public.cemetery_statement_proposals
  for select to authenticated using (org_id in (select public.cemetery_org_ids('accountant')));
revoke all on public.cemetery_statement_schedules, public.cemetery_statement_proposals from anon, authenticated;
grant select on public.cemetery_statement_schedules, public.cemetery_statement_proposals to authenticated;
grant all on public.cemetery_statement_schedules, public.cemetery_statement_proposals to service_role;

-- Manager+: the schedule.
create or replace function public.cemetery_save_statement_schedule(p_org_id uuid, p_enabled boolean, p_day integer,
                                                                    p_require_approval boolean)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.cemetery_require_role(p_org_id, 'manager');
  if p_day is null or p_day not between 1 and 28 then
    raise exception 'cemetery_invalid_schedule: choose a day from 1 to 28' using errcode = '22023';
  end if;
  insert into public.cemetery_statement_schedules (org_id, enabled, day_of_month, require_approval, updated_by, updated_at)
  values (p_org_id, coalesce(p_enabled, false), p_day, coalesce(p_require_approval, true), auth.uid(), now())
  on conflict (org_id) do update
     set enabled = excluded.enabled, day_of_month = excluded.day_of_month,
         require_approval = excluded.require_approval, updated_by = excluded.updated_by, updated_at = now();
end;
$$;

-- Daily job (service role) or a manager: propose last month's run when the scheduled day has come. Returns
-- {status: 'not_due'|'disabled'|'exists'|'proposed'|'sent_automatically', proposal_id}.
create or replace function public.cemetery_propose_statements(p_org_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_s public.cemetery_statement_schedules%rowtype;
  v_period date := date_trunc('month', public.cemetery_today() - interval '1 month')::date;
  v_preview jsonb;
  v_run jsonb;
  v_id uuid;
begin
  perform public.cemetery_require_role(p_org_id, 'manager');
  select * into v_s from public.cemetery_statement_schedules where org_id = p_org_id;
  if v_s.org_id is null or not v_s.enabled then
    return jsonb_build_object('status', 'disabled');
  end if;
  if extract(day from public.cemetery_today()) < v_s.day_of_month then
    return jsonb_build_object('status', 'not_due');
  end if;
  select id into v_id from public.cemetery_statement_proposals where org_id = p_org_id and period = v_period;
  if found then
    return jsonb_build_object('status', 'exists', 'proposal_id', v_id);
  end if;
  v_preview := public.cemetery_run_statements(p_org_id, v_period, true);
  if v_s.require_approval then
    insert into public.cemetery_statement_proposals (org_id, period, preview)
    values (p_org_id, v_period, v_preview) returning id into v_id;
    return jsonb_build_object('status', 'proposed', 'proposal_id', v_id);
  end if;
  v_run := public.cemetery_run_statements(p_org_id, v_period, false);
  insert into public.cemetery_statement_proposals (org_id, period, preview, status, run_result, decided_at, decision_note)
  values (p_org_id, v_period, v_preview, 'sent_automatically', v_run, now(), 'Schedule set to send without approval.')
  returning id into v_id;
  return jsonb_build_object('status', 'sent_automatically', 'proposal_id', v_id);
end;
$$;

-- Manager+: approve (produces and queues the statements) or reject (nothing is sent). A reason is required.
create or replace function public.cemetery_decide_statement_proposal(p_proposal_id uuid, p_approve boolean, p_note text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_p public.cemetery_statement_proposals%rowtype;
  v_run jsonb;
begin
  select * into v_p from public.cemetery_statement_proposals where id = p_proposal_id for update;
  if not found then
    raise exception 'cemetery_proposal_not_found' using errcode = 'P0002';
  end if;
  perform public.cemetery_require_role(v_p.org_id, 'manager');
  if auth.uid() is null then
    raise exception 'cemetery_forbidden: a statement run is approved by a signed-in manager' using errcode = '42501';
  end if;
  if v_p.status <> 'pending' then
    raise exception 'cemetery_proposal_decided: this proposal has already been decided' using errcode = '22023';
  end if;
  if p_note is null or length(btrim(p_note)) = 0 then
    raise exception 'cemetery_reason_required' using errcode = '22023';
  end if;
  if p_approve then
    v_run := public.cemetery_run_statements(v_p.org_id, v_p.period, false);
  end if;
  update public.cemetery_statement_proposals
     set status = case when p_approve then 'approved' else 'rejected' end, run_result = v_run,
         decided_by = auth.uid(), decided_at = now(), decision_note = left(btrim(p_note), 500)
   where id = v_p.id;
  return coalesce(v_run, '{}'::jsonb) || jsonb_build_object('status', case when p_approve then 'approved' else 'rejected' end);
end;
$$;

revoke all on function public.cemetery_statement_proposals_guard() from public, anon, authenticated;
revoke all on function public.cemetery_save_statement_schedule(uuid, boolean, integer, boolean) from public, anon;
revoke all on function public.cemetery_propose_statements(uuid) from public, anon;
revoke all on function public.cemetery_decide_statement_proposal(uuid, boolean, text) from public, anon;
grant execute on function public.cemetery_save_statement_schedule(uuid, boolean, integer, boolean) to authenticated, service_role;
grant execute on function public.cemetery_propose_statements(uuid) to authenticated, service_role;
grant execute on function public.cemetery_decide_statement_proposal(uuid, boolean, text) to authenticated, service_role;
