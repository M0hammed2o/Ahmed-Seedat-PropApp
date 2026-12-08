-- Rollback for 20260101000224_municipal_reconciliation_hardening.sql.
--
-- Restores the 223 versions of municipal_statement_confirm and municipal_finding_allocate_tenant_credit
-- (WARNING: the 223 allocation rule lets a merely 'resolved' estimate become tenant credit -- the
-- defect 224 fixes) and drops what 224 added. Loses: tariff schedules, run status/lock, line meter
-- multipliers, inbound attempt counters and sender verification, accounts' verified sender domains.
-- Export municipal_tariff_schedules first if it holds verified data.

begin;

drop table if exists public.municipal_tariff_schedules;
drop function if exists public.municipal_valid_tariff_blocks(jsonb);
alter table public.municipal_accounts drop column if exists statement_sender_domains;
drop function if exists public.municipal_valid_sender_domains(text[]);
drop index if exists public.municipal_inbound_messages_failed_idx;
alter table public.municipal_inbound_messages
  drop column if exists attempts,
  drop column if exists last_attempt_at,
  drop column if exists sender_domain,
  drop column if exists sender_verified;
alter table public.municipal_statement_lines drop column if exists meter_multiplier;
drop index if exists public.municipal_reconciliation_runs_one_running_uidx;
alter table public.municipal_reconciliation_runs
  drop column if exists status,
  drop column if exists completed_at,
  drop column if exists error;

-- 223 function bodies, verbatim.
create or replace function public.municipal_statement_confirm(p_statement_id uuid, p_note text default null)
returns public.municipal_statements
language plpgsql
security definer
set search_path = public
as $$
declare
  s public.municipal_statements;
  prev public.municipal_statements;
begin
  select * into s from public.municipal_statements where id = p_statement_id for update;
  if not found or not public.can_write_property_utilities(s.org_id, s.property_id) then
    raise exception 'statement not found or not permitted' using errcode = '42501';
  end if;
  if s.status <> 'needs_review' then
    raise exception 'only a statement awaiting review can be confirmed (status %)', s.status using errcode = '23514';
  end if;
  if s.period_end is null or s.opening_balance is null or s.closing_balance is null or s.statement_date is null then
    raise exception 'statement date, period end, opening and closing balance are required before confirming'
      using errcode = '23514';
  end if;
  select * into prev from public.municipal_statements
   where account_id = s.account_id and period_end = s.period_end and status = 'confirmed' for update;
  if found then
    update public.municipal_statements set status = 'superseded', superseded_by_id = s.id where id = prev.id;
  end if;
  update public.municipal_statements
     set status = 'confirmed', confirmed_by = auth.uid(), confirmed_at = now(),
         review_note = coalesce(p_note, review_note),
         supersedes_id = coalesce(prev.id, supersedes_id)
   where id = s.id
   returning * into s;
  return s;
end;
$$;

create or replace function public.municipal_finding_allocate_tenant_credit(
  p_finding_id uuid, p_allocations jsonb, p_note text)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  f public.municipal_findings;
  a jsonb;
  v_lease uuid;
  v_amount numeric(14, 2);
  v_total numeric(14, 2) := 0;
  v_already numeric(14, 2);
  v_count integer := 0;
begin
  select * into f from public.municipal_findings where id = p_finding_id for update;
  if not found or not public.municipal_can_approve_money(f.org_id, f.property_id) then
    raise exception 'finding not found, or you lack finance approval rights' using errcode = '42501';
  end if;
  -- Only money the municipality has shown or agreed: a confirmed credit on a confirmed statement,
  -- or a finding a person marked resolved (e.g. the dispute succeeded).
  if not (f.classification = 'confirmed_credit' or f.status = 'resolved') then
    raise exception 'only a confirmed credit or a resolved finding can be passed to tenants' using errcode = '23514';
  end if;
  if f.status in ('dismissed', 'cleared') then
    raise exception 'this finding is %', f.status using errcode = '23514';
  end if;
  if coalesce(f.amount, 0) <= 0 then
    raise exception 'this finding has no amount' using errcode = '23514';
  end if;
  if coalesce(char_length(trim(p_note)), 0) < 3 then
    raise exception 'a reason is required' using errcode = '23514';
  end if;
  if jsonb_typeof(p_allocations) <> 'array' or jsonb_array_length(p_allocations) = 0 then
    raise exception 'allocations must be a non-empty array' using errcode = '22023';
  end if;
  select coalesce(sum(amount), 0) into v_already from public.utility_credits
   where source_finding_id = f.id and status <> 'cancelled';
  for a in select * from jsonb_array_elements(p_allocations) loop
    v_lease := (a ->> 'lease_id')::uuid;
    v_amount := round((a ->> 'amount')::numeric, 2);
    if v_amount is null or v_amount <= 0 then
      raise exception 'each allocation needs a positive amount' using errcode = '22023';
    end if;
    if public.lease_property_id(v_lease) is distinct from f.property_id then
      raise exception 'lease is not on this property' using errcode = '42501';
    end if;
    v_total := v_total + v_amount;
  end loop;
  if v_already + v_total > f.amount then
    raise exception 'allocations (%) exceed the finding amount (%) less credits already given (%)',
      v_total, f.amount, v_already using errcode = '23514';
  end if;
  for a in select * from jsonb_array_elements(p_allocations) loop
    insert into public.utility_credits (org_id, property_id, lease_id, unit_id, amount, remaining, reason, status, created_by, source_finding_id)
    select f.org_id, f.property_id, l.id, l.unit_id, round((a ->> 'amount')::numeric, 2), round((a ->> 'amount')::numeric, 2),
           left('Municipal: ' || f.title || ' — ' || p_note, 500), 'open', auth.uid(), f.id
      from public.leases l where l.id = (a ->> 'lease_id')::uuid;
    v_count := v_count + 1;
  end loop;
  insert into public.municipal_finding_events (finding_id, org_id, property_id, event, from_status, to_status, note, details, actor_user_id)
  values (f.id, f.org_id, f.property_id, 'tenant_credit_allocated', f.status, f.status, p_note,
          jsonb_build_object('allocations', p_allocations, 'total', v_total), auth.uid());
  return v_count;
exception when unique_violation then
  raise exception 'a credit from this finding was already given to one of these leases' using errcode = '23505';
end;
$$;

revoke all on function public.municipal_statement_confirm(uuid, text) from public, anon;
revoke all on function public.municipal_finding_allocate_tenant_credit(uuid, jsonb, text) from public, anon;
grant execute on function public.municipal_statement_confirm(uuid, text) to authenticated, service_role;
grant execute on function public.municipal_finding_allocate_tenant_credit(uuid, jsonb, text) to authenticated, service_role;

delete from supabase_migrations.schema_migrations where version = '20260101000224';

commit;
