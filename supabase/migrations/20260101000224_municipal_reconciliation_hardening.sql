-- 224: municipal reconciliation hardening (independent financial review, 2026-11-23) and ingestion
-- reliability. Builds on 223; nothing in 223 is recreated. Local branch only -- not deployed.
--
--   1. Tenant credit only from money the municipality showed or agreed IN WRITING: a confirmed credit,
--      or a finding on a resolved dispute with an agreed credit (capped at that agreed amount across
--      all of the dispute's findings). A merely "resolved" estimate can no longer become tenant credit.
--      Never on an account the landlord alone pays (responsibility = 'landlord').
--   2. Confirming a correction also supersedes the statement it says it corrects (supersedes_id), not
--      only one with the identical period end.
--   3. One reconciliation per account at a time (run status + partial unique index).
--   4. Meter multiplier on statement lines.
--   5. Inbound mail: attempts, last attempt, sender domain/verification; per-account verified senders.
--   6. Verified, effective-dated municipal tariff schedules (read-only to clients; loaded by an
--      operator; used by the engine only once a person has marked them verified).

-- ============================================================
-- 3. Reconciliation run lock
-- ============================================================
alter table public.municipal_reconciliation_runs
  add column status text not null default 'completed' check (status in ('running', 'completed', 'failed')),
  add column completed_at timestamptz,
  add column error text check (error is null or char_length(error) <= 500);
create unique index municipal_reconciliation_runs_one_running_uidx
  on public.municipal_reconciliation_runs (account_id) where status = 'running';

-- ============================================================
-- 4. Meter multiplier
-- ============================================================
alter table public.municipal_statement_lines
  add column meter_multiplier numeric(12, 4) check (meter_multiplier is null or meter_multiplier > 0);

-- ============================================================
-- 5. Inbound mail reliability and sender verification
-- ============================================================
alter table public.municipal_inbound_messages
  add column attempts integer not null default 1 check (attempts between 1 and 100),
  add column last_attempt_at timestamptz not null default now(),
  add column sender_domain text check (sender_domain is null or char_length(sender_domain) <= 253),
  add column sender_verified boolean not null default false;
create index municipal_inbound_messages_failed_idx
  on public.municipal_inbound_messages (last_attempt_at) where status = 'failed';

create or replace function public.municipal_valid_sender_domains(p text[])
returns boolean
language sql
immutable
set search_path = public
as $$
  select coalesce(cardinality(p), 0) <= 10
     and not exists (select 1 from unnest(p) d where d !~ '^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$'
                                                   or char_length(d) > 253);
$$;
alter table public.municipal_accounts
  add column statement_sender_domains text[] not null default '{}'
    check (public.municipal_valid_sender_domains(statement_sender_domains));
grant select (statement_sender_domains) on public.municipal_accounts to authenticated;

-- ============================================================
-- 6. Verified tariff schedules
-- ============================================================
create or replace function public.municipal_valid_tariff_blocks(b jsonb)
returns boolean
language plpgsql
immutable
set search_path = public
as $$
declare
  e jsonb;
  n integer;
  i integer := 0;
  prev numeric := 0;
begin
  if b is null or jsonb_typeof(b) <> 'array' then return false; end if;
  n := jsonb_array_length(b);
  if n = 0 or n > 12 then return false; end if;
  for e in select * from jsonb_array_elements(b) loop
    i := i + 1;
    if jsonb_typeof(e) <> 'object' or jsonb_typeof(e -> 'rate') not in ('number', 'string') then return false; end if;
    if (e ->> 'rate')::numeric < 0 then return false; end if;
    if e -> 'upTo' is null or jsonb_typeof(e -> 'upTo') = 'null' then
      if i <> n then return false; end if; -- only the last block is open-ended
    else
      if (e ->> 'upTo')::numeric <= prev then return false; end if; -- strictly increasing limits
      prev := (e ->> 'upTo')::numeric;
    end if;
  end loop;
  return true;
exception when others then
  return false;
end;
$$;

create table public.municipal_tariff_schedules (
  id uuid primary key default gen_random_uuid(),
  municipality_code text not null check (municipality_code ~ '^[a-z0-9_-]{2,40}$'),
  service text not null check (service in ('water', 'electricity')),
  -- Must equal the tariff code captured on the statement line; never matched loosely.
  tariff_code text not null check (char_length(tariff_code) between 1 and 40),
  customer_category text not null check (char_length(customer_category) between 2 and 120),
  effective_from date not null,
  effective_to date,
  vat_inclusive boolean not null,
  threshold_basis text not null check (threshold_basis in ('period', 'daily')),
  blocks jsonb not null check (public.municipal_valid_tariff_blocks(blocks)),
  source_title text not null check (char_length(source_title) between 5 and 300),
  source_url text check (source_url is null or source_url ~ '^https://'),
  source_page text check (source_page is null or char_length(source_page) <= 40),
  notes text check (notes is null or char_length(notes) <= 2000),
  -- Unverified schedules are stored but never used. Verification = a named person checked every
  -- figure and the block pro-rating rule against the official document.
  verified_at timestamptz,
  verified_by text check (verified_by is null or char_length(verified_by) between 2 and 120),
  created_at timestamptz not null default now(),
  check (effective_to is null or effective_to >= effective_from),
  check ((verified_at is null) = (verified_by is null)),
  unique (municipality_code, service, tariff_code, effective_from)
);
alter table public.municipal_tariff_schedules enable row level security;
-- Published public tariffs: readable by signed-in users, written only by the service role (operator script).
create policy municipal_tariff_schedules_read on public.municipal_tariff_schedules
  for select to authenticated using (true);
revoke all on public.municipal_tariff_schedules from anon;
revoke insert, update, delete, truncate on public.municipal_tariff_schedules from authenticated;
grant select on public.municipal_tariff_schedules to authenticated;

-- ============================================================
-- 2. Confirm supersedes the statement a correction names
-- ============================================================
create or replace function public.municipal_statement_confirm(p_statement_id uuid, p_note text default null)
returns public.municipal_statements
language plpgsql
security definer
set search_path = public
as $$
declare
  s public.municipal_statements;
  prev public.municipal_statements;
  named public.municipal_statements;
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
  -- The statement this one says it corrects (set during review), if it is a confirmed statement of the
  -- same account: superseded even when the corrected period end differs.
  if s.supersedes_id is not null then
    select * into named from public.municipal_statements
     where id = s.supersedes_id and account_id = s.account_id and status = 'confirmed' for update;
    if found then
      update public.municipal_statements set status = 'superseded', superseded_by_id = s.id where id = named.id;
    end if;
  end if;
  select * into prev from public.municipal_statements
   where account_id = s.account_id and period_end = s.period_end and status = 'confirmed' for update;
  if found then
    update public.municipal_statements set status = 'superseded', superseded_by_id = s.id where id = prev.id;
  end if;
  update public.municipal_statements
     set status = 'confirmed', confirmed_by = auth.uid(), confirmed_at = now(),
         review_note = coalesce(p_note, review_note),
         supersedes_id = coalesce(named.id, prev.id, supersedes_id)
   where id = s.id
   returning * into s;
  return s;
end;
$$;

-- ============================================================
-- 1. Tenant credit: confirmed or agreed money only
-- ============================================================
create or replace function public.municipal_finding_allocate_tenant_credit(
  p_finding_id uuid, p_allocations jsonb, p_note text)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  f public.municipal_findings;
  d public.municipal_disputes;
  v_responsibility text;
  a jsonb;
  v_lease uuid;
  v_amount numeric(14, 2);
  v_total numeric(14, 2) := 0;
  v_already numeric(14, 2);
  v_cap numeric(14, 2);
  v_count integer := 0;
begin
  select * into f from public.municipal_findings where id = p_finding_id for update;
  if not found or not public.municipal_can_approve_money(f.org_id, f.property_id) then
    raise exception 'finding not found, or you lack finance approval rights' using errcode = '42501';
  end if;
  if f.status in ('dismissed', 'cleared') then
    raise exception 'this finding is %', f.status using errcode = '23514';
  end if;
  select responsibility into v_responsibility from public.municipal_accounts where id = f.account_id;
  if v_responsibility = 'landlord' then
    raise exception 'this account is paid by the landlord alone: its credit belongs to the landlord, not tenants'
      using errcode = '23514';
  end if;
  if f.classification = 'confirmed_credit' then
    -- The municipality's own confirmed statement shows this credit.
    select coalesce(sum(amount), 0) into v_already from public.utility_credits
     where source_finding_id = f.id and status <> 'cancelled';
    v_cap := coalesce(f.amount, 0);
  else
    -- Anything else (an estimate, a missing payment, a suspected error) is money only once the
    -- municipality AGREED a credit, recorded on a resolved dispute (with its reference or document).
    select * into d from public.municipal_disputes
     where account_id = f.account_id and status = 'resolved' and f.id = any(finding_ids)
       and coalesce(agreed_credit_amount, 0) > 0
     order by resolved_at desc
     limit 1
     for update;
    if not found then
      raise exception 'only a confirmed credit, or a credit the municipality agreed on a resolved dispute, can be passed to tenants'
        using errcode = '23514';
    end if;
    -- The agreed amount is shared by every finding on that dispute.
    select coalesce(sum(amount), 0) into v_already from public.utility_credits
     where source_finding_id = any(d.finding_ids) and status <> 'cancelled';
    v_cap := d.agreed_credit_amount;
  end if;
  if v_cap <= 0 then
    raise exception 'this finding has no amount' using errcode = '23514';
  end if;
  if coalesce(char_length(trim(p_note)), 0) < 3 then
    raise exception 'a reason is required' using errcode = '23514';
  end if;
  if jsonb_typeof(p_allocations) <> 'array' or jsonb_array_length(p_allocations) = 0 then
    raise exception 'allocations must be a non-empty array' using errcode = '22023';
  end if;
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
  if v_already + v_total > v_cap then
    raise exception 'allocations (%) exceed the available amount (%) less credits already given (%)',
      v_total, v_cap, v_already using errcode = '23514';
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
          jsonb_build_object('allocations', p_allocations, 'total', v_total, 'cap', v_cap,
                             'basis', case when f.classification = 'confirmed_credit' then 'confirmed_credit' else 'agreed_dispute_credit' end,
                             'dispute_id', d.id),
          auth.uid());
  return v_count;
exception when unique_violation then
  raise exception 'a credit from this finding was already given to one of these leases' using errcode = '23505';
end;
$$;

revoke all on function public.municipal_valid_sender_domains(text[]) from public, anon;
revoke all on function public.municipal_valid_tariff_blocks(jsonb) from public, anon;
grant execute on function public.municipal_valid_sender_domains(text[]) to authenticated, service_role;
grant execute on function public.municipal_valid_tariff_blocks(jsonb) to authenticated, service_role;
revoke all on function public.municipal_statement_confirm(uuid, text) from public, anon;
revoke all on function public.municipal_finding_allocate_tenant_credit(uuid, jsonb, text) from public, anon;
grant execute on function public.municipal_statement_confirm(uuid, text) to authenticated, service_role;
grant execute on function public.municipal_finding_allocate_tenant_credit(uuid, jsonb, text) to authenticated, service_role;
