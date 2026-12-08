-- 223: Municipal account reconciliation (water, electricity and other municipal charges).
--
-- Builds on Smart Utilities (175-183): the same property-scoped read/write predicates
-- (utility_read_property_ids / utility_write_property_ids), utility_meters and
-- meter_telemetry_readings for meter evidence, documents + protected storage for originals,
-- utility_credits for tenant credits, and municipal_submission_recipients for authorised
-- municipal addresses. Nothing here duplicates those tables.
--
-- Money convention (documented once, used everywhere):
--   balance > 0 = the owner owes the municipality; balance < 0 = the account is in CREDIT.
--   line amount > 0 raises the balance (charges, interest, VAT, reversal of a credit);
--   line amount < 0 lowers it (payments received, credits, write-offs).
--
-- Trust rules enforced in the database:
--   * a statement is evidence only once a person CONFIRMS it; confirmed statements and their
--     lines are immutable (a correction is a new version that supersedes the old one);
--   * findings are written by the server-side engine only; people decide them through
--     municipal_finding_decide(), which logs every decision (append-only);
--   * nothing here moves money. A tenant credit is created only by
--     municipal_finding_allocate_tenant_credit(), which needs finance access plus manager (or
--     owner) authority, a confirmed or resolved finding, and cannot exceed the finding amount;
--   * disputes need approval before submission, and acknowledgement/resolution need evidence
--     (a municipal reference or a document) -- never inferred.
--   * full municipal account numbers are not readable through the client API (column grant);
--     only the last four digits are.

-- ============================================================
-- 1. Accounts
-- ============================================================
create table public.municipal_accounts (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete cascade,
  property_id uuid not null references public.properties(id) on delete cascade,
  municipality_code text not null check (char_length(municipality_code) between 2 and 60),
  municipality_name text check (municipality_name is null or char_length(municipality_name) <= 120),
  account_number text not null check (account_number ~ '^[A-Za-z0-9 /\-]{3,40}$'),
  account_number_last4 text generated always as (right(regexp_replace(account_number, '[^A-Za-z0-9]', '', 'g'), 4)) stored,
  account_holder text check (account_holder is null or char_length(account_holder) <= 160),
  service_address text check (service_address is null or char_length(service_address) <= 300),
  services text[] not null default array['water', 'electricity']::text[]
    check (services <@ array['water', 'electricity', 'sanitation', 'refuse', 'rates', 'other']::text[]),
  -- Who ultimately bears the municipal charges (property-level; lease detail stays in
  -- utility_billing_arrangements / utility_charges). Drives tenant-impact suggestions only.
  responsibility text not null default 'landlord' check (responsibility in ('landlord', 'tenant', 'shared')),
  -- Engine tolerances (configurable per account).
  balance_tolerance numeric(10, 2) not null default 1.00 check (balance_tolerance between 0 and 1000),
  consumption_tolerance_pct numeric(6, 2) not null default 10 check (consumption_tolerance_pct between 0 and 500),
  high_usage_ratio numeric(6, 2) not null default 2.0 check (high_usage_ratio between 1 and 20),
  payment_lag_days integer not null default 10 check (payment_lag_days between 0 and 90),
  -- Per-account inbound address token for statement e-mails (see municipal_inbound_messages).
  inbound_token text not null unique default replace(gen_random_uuid()::text, '-', ''),
  active boolean not null default true,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (org_id, municipality_code, account_number)
);
create index municipal_accounts_property_idx on public.municipal_accounts (property_id);

-- ============================================================
-- 2. Statements (versioned) and lines
-- ============================================================
create table public.municipal_statements (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete cascade,
  property_id uuid not null references public.properties(id) on delete cascade,
  account_id uuid not null references public.municipal_accounts(id) on delete cascade,
  document_id uuid references public.documents(id) on delete set null,
  source text not null check (source in ('pdf_upload', 'email', 'csv', 'manual', 'provider')),
  source_ref text check (source_ref is null or char_length(source_ref) <= 300),
  content_sha256 text check (content_sha256 is null or content_sha256 ~ '^[0-9a-f]{64}$'),
  statement_date date,
  period_start date,
  period_end date,
  due_date date,
  opening_balance numeric(14, 2),
  closing_balance numeric(14, 2),
  amount_due numeric(14, 2),
  credit_brought_forward numeric(14, 2) check (credit_brought_forward is null or credit_brought_forward >= 0),
  credit_carried_forward numeric(14, 2) check (credit_carried_forward is null or credit_carried_forward >= 0),
  status text not null default 'needs_review'
    check (status in ('needs_review', 'confirmed', 'superseded', 'rejected')),
  supersedes_id uuid references public.municipal_statements(id) on delete set null,
  superseded_by_id uuid references public.municipal_statements(id) on delete set null,
  extraction_confidence numeric(4, 3) check (extraction_confidence is null or extraction_confidence between 0 and 1),
  -- field -> {value, confidence, evidence}; issues -> [text]. What the parser saw, for review.
  extraction jsonb not null default '{}'::jsonb,
  review_issues text[] not null default '{}',
  review_note text check (review_note is null or char_length(review_note) <= 1000),
  confirmed_by uuid references auth.users(id) on delete set null,
  confirmed_at timestamptz,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (period_start is null or period_end is null or period_end > period_start),
  check (status <> 'confirmed' or (period_end is not null and opening_balance is not null and closing_balance is not null and statement_date is not null))
);
-- Idempotent imports: the same file/content for the same account is stored once.
create unique index municipal_statements_content_uidx on public.municipal_statements (account_id, content_sha256)
  where content_sha256 is not null;
-- One confirmed version per account and billing period.
create unique index municipal_statements_confirmed_period_uidx on public.municipal_statements (account_id, period_end)
  where status = 'confirmed';
create index municipal_statements_account_idx on public.municipal_statements (account_id, period_end);
create index municipal_statements_property_idx on public.municipal_statements (property_id, status);

create table public.municipal_statement_lines (
  id uuid primary key default gen_random_uuid(),
  statement_id uuid not null references public.municipal_statements(id) on delete cascade,
  org_id uuid not null references public.organizations(id) on delete cascade,
  property_id uuid not null references public.properties(id) on delete cascade,
  line_no integer not null default 0,
  line_type text not null check (line_type in (
    'charge', 'fixed_charge', 'vat', 'interest', 'payment', 'refund', 'reversal', 'adjustment', 'other')),
  service text not null default 'other'
    check (service in ('water', 'electricity', 'sanitation', 'refuse', 'rates', 'other')),
  description text not null check (char_length(description) between 1 and 300),
  amount numeric(14, 2) not null,
  tariff_code text check (tariff_code is null or char_length(tariff_code) <= 60),
  quantity numeric(14, 3),
  unit text check (unit is null or unit in ('kL', 'kWh', 'days', 'units')),
  rate numeric(14, 6),
  meter_number text check (meter_number is null or char_length(meter_number) <= 100),
  reading_previous numeric(16, 3),
  reading_current numeric(16, 3),
  reading_type text check (reading_type is null or reading_type in ('actual', 'estimated')),
  line_date date,
  reference text check (reference is null or char_length(reference) <= 120),
  evidence text check (evidence is null or char_length(evidence) <= 500),
  confidence numeric(4, 3) check (confidence is null or confidence between 0 and 1),
  created_at timestamptz not null default now()
);
create index municipal_statement_lines_statement_idx on public.municipal_statement_lines (statement_id, line_no);

-- ============================================================
-- 3. Payments the owner made to the municipality (our side of the reconciliation)
-- ============================================================
create table public.municipal_account_payments (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete cascade,
  property_id uuid not null references public.properties(id) on delete cascade,
  account_id uuid not null references public.municipal_accounts(id) on delete cascade,
  paid_on date not null,
  amount numeric(14, 2) not null check (amount > 0),
  reference text check (reference is null or char_length(reference) <= 120),
  method text not null default 'eft' check (method in ('eft', 'debit_order', 'cash', 'card', 'other')),
  source text not null default 'manual' check (source in ('manual', 'csv', 'bank_transaction')),
  bank_transaction_id uuid references public.bank_transactions(id) on delete set null,
  proof_document_id uuid references public.documents(id) on delete set null,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now()
);
create unique index municipal_account_payments_dedupe_uidx
  on public.municipal_account_payments (account_id, paid_on, amount, coalesce(reference, ''));

-- ============================================================
-- 4. Reconciliation runs and findings
-- ============================================================
create table public.municipal_reconciliation_runs (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete cascade,
  property_id uuid not null references public.properties(id) on delete cascade,
  account_id uuid not null references public.municipal_accounts(id) on delete cascade,
  engine_version text not null,
  input_sha256 text not null,
  statements_considered integer not null default 0,
  findings_open integer not null default 0,
  findings_new integer not null default 0,
  findings_cleared integer not null default 0,
  triggered_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now()
);
create index municipal_reconciliation_runs_account_idx on public.municipal_reconciliation_runs (account_id, created_at desc);

create table public.municipal_findings (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete cascade,
  property_id uuid not null references public.properties(id) on delete cascade,
  account_id uuid not null references public.municipal_accounts(id) on delete cascade,
  statement_id uuid references public.municipal_statements(id) on delete set null,
  related_statement_id uuid references public.municipal_statements(id) on delete set null,
  finding_type text not null check (finding_type in (
    'confirmed_credit', 'potential_overpayment', 'payment_missing', 'credit_not_carried_forward',
    'incorrect_opening_balance', 'duplicate_charge', 'adjustment_reversed', 'adjustment_not_applied',
    'possible_tariff_error', 'excess_consumption', 'consumption_mismatch', 'unexplained_difference',
    'statement_arithmetic')),
  -- What the amount MEANS. Only 'confirmed_credit' is money the municipality itself shows.
  classification text not null check (classification in (
    'confirmed_credit', 'unapplied_payment', 'estimated_overcharge', 'suspected_error',
    'refund_due', 'tenant_credit')),
  service text check (service is null or service in ('water', 'electricity', 'sanitation', 'refuse', 'rates', 'other')),
  amount numeric(14, 2) check (amount is null or amount >= 0),
  certainty text not null check (certainty in ('confirmed', 'likely', 'possible')),
  title text not null check (char_length(title) between 3 and 200),
  explanation text not null check (char_length(explanation) between 3 and 2000),
  recommended_action text not null check (char_length(recommended_action) between 3 and 500),
  calculation jsonb not null default '{}'::jsonb,
  evidence jsonb not null default '{}'::jsonb,
  tenant_impact jsonb,
  dedupe_key text not null check (char_length(dedupe_key) between 8 and 300),
  status text not null default 'open'
    check (status in ('open', 'investigating', 'disputed', 'dismissed', 'resolved', 'cleared')),
  first_detected_at timestamptz not null default now(),
  last_detected_at timestamptz not null default now(),
  last_run_id uuid references public.municipal_reconciliation_runs(id) on delete set null,
  decided_by uuid references auth.users(id) on delete set null,
  decided_at timestamptz,
  decision_note text check (decision_note is null or char_length(decision_note) <= 1000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (account_id, dedupe_key)
);
create index municipal_findings_property_status_idx on public.municipal_findings (property_id, status);
create index municipal_findings_org_status_idx on public.municipal_findings (org_id, status);

create table public.municipal_finding_events (
  id uuid primary key default gen_random_uuid(),
  finding_id uuid not null references public.municipal_findings(id) on delete cascade,
  org_id uuid not null references public.organizations(id) on delete cascade,
  property_id uuid not null references public.properties(id) on delete cascade,
  event text not null check (char_length(event) between 3 and 60),
  from_status text,
  to_status text,
  note text check (note is null or char_length(note) <= 1000),
  details jsonb not null default '{}'::jsonb,
  actor_user_id uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now()
);
create index municipal_finding_events_finding_idx on public.municipal_finding_events (finding_id, created_at);

-- ============================================================
-- 5. Disputes / correction requests
-- ============================================================
create table public.municipal_disputes (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete cascade,
  property_id uuid not null references public.properties(id) on delete cascade,
  account_id uuid not null references public.municipal_accounts(id) on delete cascade,
  finding_ids uuid[] not null default '{}',
  status text not null default 'draft'
    check (status in ('draft', 'approved', 'submitted', 'acknowledged', 'resolved', 'rejected', 'cancelled')),
  subject text not null check (char_length(subject) between 3 and 200),
  body text not null check (char_length(body) between 10 and 20000),
  body_sha256 text not null,
  amount_disputed numeric(14, 2) check (amount_disputed is null or amount_disputed >= 0),
  evidence jsonb not null default '{}'::jsonb,
  approved_by uuid references auth.users(id) on delete set null,
  approved_at timestamptz,
  approved_body_sha256 text,
  submitted_by uuid references auth.users(id) on delete set null,
  submitted_at timestamptz,
  submission_channel text check (submission_channel is null or submission_channel in ('email', 'manual', 'portal')),
  submitted_to text[] not null default '{}',
  municipal_reference text check (municipal_reference is null or char_length(municipal_reference) <= 120),
  acknowledged_at timestamptz,
  resolved_at timestamptz,
  agreed_credit_amount numeric(14, 2) check (agreed_credit_amount is null or agreed_credit_amount >= 0),
  outcome_note text check (outcome_note is null or char_length(outcome_note) <= 2000),
  outcome_document_id uuid references public.documents(id) on delete set null,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index municipal_disputes_property_idx on public.municipal_disputes (property_id, status);

create table public.municipal_dispute_events (
  id uuid primary key default gen_random_uuid(),
  dispute_id uuid not null references public.municipal_disputes(id) on delete cascade,
  org_id uuid not null references public.organizations(id) on delete cascade,
  property_id uuid not null references public.properties(id) on delete cascade,
  from_status text,
  to_status text not null,
  details jsonb not null default '{}'::jsonb,
  actor_user_id uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now()
);
create index municipal_dispute_events_dispute_idx on public.municipal_dispute_events (dispute_id, created_at);

-- ============================================================
-- 6. Inbound statement e-mails (provider-neutral; idempotent on the provider message id)
-- ============================================================
create table public.municipal_inbound_messages (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete cascade,
  property_id uuid not null references public.properties(id) on delete cascade,
  account_id uuid not null references public.municipal_accounts(id) on delete cascade,
  provider_message_id text not null check (char_length(provider_message_id) between 3 and 300),
  from_address text check (from_address is null or char_length(from_address) <= 320),
  subject text check (subject is null or char_length(subject) <= 300),
  received_at timestamptz not null default now(),
  status text not null check (status in ('processed', 'no_attachment', 'rejected', 'failed')),
  statement_ids uuid[] not null default '{}',
  detail text check (detail is null or char_length(detail) <= 500),
  unique (provider_message_id)
);
create index municipal_inbound_messages_account_idx on public.municipal_inbound_messages (account_id, received_at desc);

-- ============================================================
-- 7. Tenant credits link (existing utility_credits; never created automatically)
-- ============================================================
alter table public.utility_credits
  add column source_finding_id uuid references public.municipal_findings(id) on delete set null;
create unique index utility_credits_source_finding_lease_uidx
  on public.utility_credits (source_finding_id, lease_id) where source_finding_id is not null;

-- ============================================================
-- 8. Integrity triggers
-- ============================================================

-- Rows must belong to one property of the row's org, and child rows to their account's property.
create or replace function public.validate_municipal_row_scope()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare v_ok boolean;
begin
  if not exists (select 1 from public.properties p where p.id = new.property_id and p.org_id = new.org_id) then
    raise exception 'property does not belong to this organisation' using errcode = '23514';
  end if;
  if tg_table_name in ('municipal_statements', 'municipal_account_payments', 'municipal_findings',
                       'municipal_disputes', 'municipal_reconciliation_runs', 'municipal_inbound_messages') then
    select exists (select 1 from public.municipal_accounts a
                    where a.id = new.account_id and a.property_id = new.property_id and a.org_id = new.org_id)
      into v_ok;
    if not v_ok then
      raise exception 'municipal account does not belong to this property' using errcode = '23514';
    end if;
  elsif tg_table_name = 'municipal_statement_lines' then
    select exists (select 1 from public.municipal_statements s
                    where s.id = new.statement_id and s.property_id = new.property_id and s.org_id = new.org_id)
      into v_ok;
    if not v_ok then
      raise exception 'statement does not belong to this property' using errcode = '23514';
    end if;
  end if;
  return new;
end;
$$;

do $$
declare t text;
begin
  foreach t in array array['municipal_accounts', 'municipal_statements', 'municipal_statement_lines',
    'municipal_account_payments', 'municipal_reconciliation_runs', 'municipal_findings',
    'municipal_disputes', 'municipal_inbound_messages'] loop
    execute format('create trigger %s_scope before insert or update on public.%I for each row execute function public.validate_municipal_row_scope()', t, t);
  end loop;
  foreach t in array array['municipal_accounts', 'municipal_statements', 'municipal_findings', 'municipal_disputes'] loop
    execute format('create trigger set_%s_updated_at before update on public.%I for each row execute function public.set_updated_at()', t, t);
  end loop;
  foreach t in array array['municipal_accounts', 'municipal_statements', 'municipal_account_payments',
    'municipal_findings', 'municipal_disputes'] loop
    execute format('create trigger %s_audit_trigger after insert or update or delete on public.%I for each row execute function public.log_audit_event_trigger()', t, t);
  end loop;
end $$;

-- Confirmed / superseded / rejected statements are immutable. The only permitted change is
-- confirmed -> superseded (with superseded_by_id), made by municipal_statement_confirm().
create or replace function public.protect_municipal_statement()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if tg_op = 'DELETE' then
    if old.status <> 'needs_review' and pg_trigger_depth() <= 1 then
      raise exception 'a % municipal statement cannot be deleted', old.status using errcode = '42501';
    end if;
    return old;
  end if;
  if old.status = 'needs_review' then
    if new.status not in ('needs_review', 'confirmed', 'rejected') then
      raise exception 'invalid statement status change' using errcode = '23514';
    end if;
    return new;
  end if;
  if old.status = 'confirmed' and new.status = 'superseded'
     and (to_jsonb(new) - 'status' - 'superseded_by_id' - 'updated_at')
       = (to_jsonb(old) - 'status' - 'superseded_by_id' - 'updated_at') then
    return new;
  end if;
  raise exception 'a % municipal statement is immutable; upload a corrected version instead', old.status
    using errcode = '42501';
end;
$$;
create trigger municipal_statements_protect before update or delete on public.municipal_statements
  for each row execute function public.protect_municipal_statement();

create or replace function public.protect_municipal_statement_lines()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare v_status text;
begin
  select status into v_status from public.municipal_statements
   where id = case when tg_op = 'DELETE' then old.statement_id else new.statement_id end;
  if v_status is null then
    return case when tg_op = 'DELETE' then old else new end; -- parent being deleted (cascade)
  end if;
  if v_status <> 'needs_review' and pg_trigger_depth() <= 1 then
    raise exception 'lines of a % statement are immutable', v_status using errcode = '42501';
  end if;
  return case when tg_op = 'DELETE' then old else new end;
end;
$$;
create trigger municipal_statement_lines_protect before insert or update or delete on public.municipal_statement_lines
  for each row execute function public.protect_municipal_statement_lines();

-- Event logs are append-only (deletes allowed only as a cascade from the parent).
create or replace function public.protect_append_only_municipal_log()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if tg_op = 'DELETE' and pg_trigger_depth() > 1 then
    return old;
  end if;
  raise exception '% is append-only', tg_table_name using errcode = '42501';
end;
$$;
create trigger municipal_finding_events_append_only before update or delete on public.municipal_finding_events
  for each row execute function public.protect_append_only_municipal_log();
create trigger municipal_dispute_events_append_only before update or delete on public.municipal_dispute_events
  for each row execute function public.protect_append_only_municipal_log();

-- Disputes: only drafts can be edited directly; status changes go through the transition function.
create or replace function public.protect_municipal_dispute()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  new.body_sha256 := encode(sha256(convert_to(new.subject || E'\n' || new.body, 'UTF8')), 'hex');
  if exists (select 1 from unnest(new.finding_ids) fid
              where not exists (select 1 from public.municipal_findings f
                                 where f.id = fid and f.account_id = new.account_id)) then
    raise exception 'every linked finding must belong to this municipal account' using errcode = '23514';
  end if;
  if tg_op = 'INSERT' then
    if new.status <> 'draft' then
      raise exception 'a dispute starts as a draft' using errcode = '23514';
    end if;
    new.approved_by := null; new.approved_at := null; new.approved_body_sha256 := null;
    new.submitted_by := null; new.submitted_at := null; new.submission_channel := null;
    new.submitted_to := '{}'; new.acknowledged_at := null; new.resolved_at := null;
    new.agreed_credit_amount := null; new.outcome_note := null; new.outcome_document_id := null;
    new.municipal_reference := null;
    return new;
  end if;
  if coalesce(current_setting('proplyst.municipal_transition', true), '') <> 'on' then
    if old.status <> 'draft' or new.status <> 'draft' then
      raise exception 'dispute status changes need municipal_dispute_transition()' using errcode = '42501';
    end if;
    -- Direct edits change the content only; workflow fields are owned by the transition function.
    new.approved_by := old.approved_by; new.approved_at := old.approved_at;
    new.approved_body_sha256 := old.approved_body_sha256;
    new.submitted_by := old.submitted_by; new.submitted_at := old.submitted_at;
    new.submission_channel := old.submission_channel; new.submitted_to := old.submitted_to;
    new.municipal_reference := old.municipal_reference; new.acknowledged_at := old.acknowledged_at;
    new.resolved_at := old.resolved_at; new.agreed_credit_amount := old.agreed_credit_amount;
    new.outcome_note := old.outcome_note; new.outcome_document_id := old.outcome_document_id;
    new.created_by := old.created_by;
  end if;
  return new;
end;
$$;
create trigger municipal_disputes_protect before insert or update on public.municipal_disputes
  for each row execute function public.protect_municipal_dispute();

-- ============================================================
-- 9. RLS
-- ============================================================
do $$
declare t text;
begin
  foreach t in array array['municipal_accounts', 'municipal_statements', 'municipal_statement_lines',
    'municipal_account_payments', 'municipal_reconciliation_runs', 'municipal_findings',
    'municipal_finding_events', 'municipal_disputes', 'municipal_dispute_events',
    'municipal_inbound_messages'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('create policy %I on public.%I for select using ((org_id, property_id) in (select r.org_id, r.property_id from public.utility_read_property_ids() r))', t || '_select', t);
  end loop;
end $$;

-- Dispute letters carry the FULL account number (the municipality needs it), so disputes and their
-- events are visible to utility writers only, not to read-only viewers.
alter policy municipal_disputes_select on public.municipal_disputes
  using ((org_id, property_id) in (select r.org_id, r.property_id from public.utility_write_property_ids() r));
alter policy municipal_dispute_events_select on public.municipal_dispute_events
  using ((org_id, property_id) in (select r.org_id, r.property_id from public.utility_write_property_ids() r));

-- Writers (accountant org role + accountant/property-manager/owner property role, migration 179).
create policy municipal_accounts_insert on public.municipal_accounts for insert
  with check ((org_id, property_id) in (select r.org_id, r.property_id from public.utility_write_property_ids() r));
create policy municipal_accounts_update on public.municipal_accounts for update
  using ((org_id, property_id) in (select r.org_id, r.property_id from public.utility_write_property_ids() r))
  with check ((org_id, property_id) in (select r.org_id, r.property_id from public.utility_write_property_ids() r));

create policy municipal_statements_insert on public.municipal_statements for insert
  with check (status = 'needs_review'
    and (org_id, property_id) in (select r.org_id, r.property_id from public.utility_write_property_ids() r));
create policy municipal_statements_update on public.municipal_statements for update
  using (status = 'needs_review'
    and (org_id, property_id) in (select r.org_id, r.property_id from public.utility_write_property_ids() r))
  with check (status = 'needs_review'
    and (org_id, property_id) in (select r.org_id, r.property_id from public.utility_write_property_ids() r));
create policy municipal_statements_delete on public.municipal_statements for delete
  using (status = 'needs_review'
    and (org_id, property_id) in (select r.org_id, r.property_id from public.utility_write_property_ids() r));

create policy municipal_statement_lines_write on public.municipal_statement_lines for all
  using ((org_id, property_id) in (select r.org_id, r.property_id from public.utility_write_property_ids() r))
  with check ((org_id, property_id) in (select r.org_id, r.property_id from public.utility_write_property_ids() r));

create policy municipal_account_payments_insert on public.municipal_account_payments for insert
  with check ((org_id, property_id) in (select r.org_id, r.property_id from public.utility_write_property_ids() r));
create policy municipal_account_payments_delete on public.municipal_account_payments for delete
  using ((org_id, property_id) in (select r.org_id, r.property_id from public.utility_write_property_ids() r));

create policy municipal_disputes_insert on public.municipal_disputes for insert
  with check (status = 'draft'
    and (org_id, property_id) in (select r.org_id, r.property_id from public.utility_write_property_ids() r));
create policy municipal_disputes_update on public.municipal_disputes for update
  using (status = 'draft'
    and (org_id, property_id) in (select r.org_id, r.property_id from public.utility_write_property_ids() r))
  with check (status = 'draft'
    and (org_id, property_id) in (select r.org_id, r.property_id from public.utility_write_property_ids() r));
-- findings, events, runs, inbound messages: no client write policies (engine / functions only).

-- Full account numbers: not readable by client roles (server routes read them with the service
-- role after checking write access). Every other column stays readable under RLS.
revoke select on public.municipal_accounts from anon, authenticated;
grant select (id, org_id, property_id, municipality_code, municipality_name, account_number_last4,
  account_holder, service_address, services, responsibility, balance_tolerance,
  consumption_tolerance_pct, high_usage_ratio, payment_lag_days, active, created_by, created_at,
  updated_at) on public.municipal_accounts to authenticated;
-- inbound_token is a bearer secret for the mail route: not client-readable either.

-- ============================================================
-- 10. Decision functions (run as the caller; every rule enforced here)
-- ============================================================

-- The property's actual OWNER (landlord via the owner portal). Not has_property_access(p, 'owner'):
-- that also returns true for the 'administrator' property role, which every "all properties" member
-- receives automatically (084) -- it would let an org-level accountant approve money.
create or replace function public.municipal_is_property_owner(p_property_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (select 1 from public.property_access pa
                  where pa.property_id = p_property_id and pa.user_id = auth.uid() and pa.property_role = 'owner');
$$;

-- Authority to approve money outcomes: utility write access, finance access on the property, and
-- an org manager/principal or the property's owner.
create or replace function public.municipal_can_approve_money(p_org_id uuid, p_property_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select public.can_write_property_utilities(p_org_id, p_property_id)
     and public.has_property_finance_write(p_property_id)
     and (public.has_org_role(p_org_id, 'manager') or public.municipal_is_property_owner(p_property_id));
$$;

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

create or replace function public.municipal_statement_reject(p_statement_id uuid, p_note text)
returns public.municipal_statements
language plpgsql
security definer
set search_path = public
as $$
declare s public.municipal_statements;
begin
  select * into s from public.municipal_statements where id = p_statement_id for update;
  if not found or not public.can_write_property_utilities(s.org_id, s.property_id) then
    raise exception 'statement not found or not permitted' using errcode = '42501';
  end if;
  if s.status <> 'needs_review' then
    raise exception 'only a statement awaiting review can be rejected' using errcode = '23514';
  end if;
  if coalesce(char_length(trim(p_note)), 0) < 3 then
    raise exception 'a reason is required' using errcode = '23514';
  end if;
  update public.municipal_statements set status = 'rejected', review_note = p_note where id = s.id returning * into s;
  return s;
end;
$$;

-- Finding decisions. No action here moves money.
create or replace function public.municipal_finding_decide(p_finding_id uuid, p_action text, p_note text default null)
returns public.municipal_findings
language plpgsql
security definer
set search_path = public
as $$
declare
  f public.municipal_findings;
  v_to text;
begin
  select * into f from public.municipal_findings where id = p_finding_id for update;
  if not found or not public.can_write_property_utilities(f.org_id, f.property_id) then
    raise exception 'finding not found or not permitted' using errcode = '42501';
  end if;
  v_to := case p_action
    when 'investigate' then 'investigating'
    when 'dismiss' then 'dismissed'
    when 'resolve' then 'resolved'
    when 'reopen' then 'open'
    else null end;
  if v_to is null then
    raise exception 'unknown action %', p_action using errcode = '22023';
  end if;
  if (p_action = 'investigate' and f.status not in ('open'))
     or (p_action = 'dismiss' and f.status not in ('open', 'investigating', 'cleared'))
     or (p_action = 'resolve' and f.status not in ('open', 'investigating', 'disputed'))
     or (p_action = 'reopen' and f.status not in ('dismissed', 'resolved', 'cleared')) then
    raise exception 'cannot % a finding that is %', p_action, f.status using errcode = '23514';
  end if;
  if p_action in ('dismiss', 'resolve') and coalesce(char_length(trim(p_note)), 0) < 3 then
    raise exception 'a note explaining the decision is required' using errcode = '23514';
  end if;
  -- Recording a money outcome as resolved needs the same authority as approving money.
  if p_action = 'resolve' and coalesce(f.amount, 0) > 0
     and not public.municipal_can_approve_money(f.org_id, f.property_id) then
    raise exception 'resolving a finding with an amount needs finance approval rights' using errcode = '42501';
  end if;
  insert into public.municipal_finding_events (finding_id, org_id, property_id, event, from_status, to_status, note, actor_user_id)
  values (f.id, f.org_id, f.property_id, p_action, f.status, v_to, p_note, auth.uid());
  update public.municipal_findings
     set status = v_to, decided_by = auth.uid(), decided_at = now(), decision_note = p_note
   where id = f.id
   returning * into f;
  return f;
end;
$$;

-- Tenant credit from a finding: explicit, authorised, bounded, idempotent.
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

-- Dispute lifecycle. Acknowledgement and outcomes need evidence; nothing is inferred.
create or replace function public.municipal_dispute_transition(p_dispute_id uuid, p_to text, p_details jsonb default '{}'::jsonb)
returns public.municipal_disputes
language plpgsql
security definer
set search_path = public
as $$
declare
  d public.municipal_disputes;
  v_ref text := nullif(trim(coalesce(p_details ->> 'reference', '')), '');
  v_doc uuid := nullif(p_details ->> 'document_id', '')::uuid;
  v_note text := nullif(trim(coalesce(p_details ->> 'note', '')), '');
  v_allowed boolean;
begin
  select * into d from public.municipal_disputes where id = p_dispute_id for update;
  if not found or not public.can_write_property_utilities(d.org_id, d.property_id) then
    raise exception 'dispute not found or not permitted' using errcode = '42501';
  end if;
  v_allowed := (d.status, p_to) in (
    ('draft', 'approved'), ('approved', 'draft'), ('approved', 'submitted'),
    ('submitted', 'acknowledged'), ('submitted', 'resolved'), ('submitted', 'rejected'),
    ('acknowledged', 'resolved'), ('acknowledged', 'rejected'),
    ('draft', 'cancelled'), ('approved', 'cancelled'));
  if not v_allowed then
    raise exception 'cannot move a % dispute to %', d.status, p_to using errcode = '23514';
  end if;
  if p_to = 'approved' and not (public.has_org_role(d.org_id, 'manager') or public.municipal_is_property_owner(d.property_id)) then
    raise exception 'approving a dispute needs a manager or the owner' using errcode = '42501';
  end if;
  if p_to = 'submitted' then
    if d.approved_body_sha256 is distinct from d.body_sha256 then
      raise exception 'the dispute changed after approval; approve it again' using errcode = '23514';
    end if;
    if coalesce(p_details ->> 'channel', '') not in ('email', 'manual', 'portal') then
      raise exception 'submission channel required' using errcode = '22023';
    end if;
  end if;
  if p_to = 'acknowledged' and v_ref is null and v_doc is null then
    raise exception 'an acknowledgement needs the municipal reference or the acknowledgement document' using errcode = '23514';
  end if;
  if p_to in ('resolved', 'rejected') and (v_note is null or (v_ref is null and v_doc is null and d.municipal_reference is null)) then
    raise exception 'record the municipal outcome with a note and a reference or document' using errcode = '23514';
  end if;
  if v_doc is not null and not exists (select 1 from public.documents x where x.id = v_doc and x.org_id = d.org_id) then
    raise exception 'document not found in this organisation' using errcode = '42501';
  end if;

  perform set_config('proplyst.municipal_transition', 'on', true);
  update public.municipal_disputes set
    status = p_to,
    approved_by = case when p_to = 'approved' then auth.uid() when p_to = 'draft' then null else approved_by end,
    approved_at = case when p_to = 'approved' then now() when p_to = 'draft' then null else approved_at end,
    approved_body_sha256 = case when p_to = 'approved' then body_sha256 when p_to = 'draft' then null else approved_body_sha256 end,
    submitted_by = case when p_to = 'submitted' then auth.uid() else submitted_by end,
    submitted_at = case when p_to = 'submitted' then now() else submitted_at end,
    submission_channel = case when p_to = 'submitted' then p_details ->> 'channel' else submission_channel end,
    submitted_to = case when p_to = 'submitted' then coalesce(array(select jsonb_array_elements_text(p_details -> 'to')), '{}') else submitted_to end,
    municipal_reference = coalesce(v_ref, municipal_reference),
    acknowledged_at = case when p_to = 'acknowledged' then now() else acknowledged_at end,
    resolved_at = case when p_to in ('resolved', 'rejected') then now() else resolved_at end,
    agreed_credit_amount = case when p_to = 'resolved' then nullif(p_details ->> 'agreed_credit_amount', '')::numeric else agreed_credit_amount end,
    outcome_note = case when p_to in ('resolved', 'rejected') then v_note else outcome_note end,
    outcome_document_id = coalesce(v_doc, outcome_document_id)
  where id = d.id
  returning * into d;
  perform set_config('proplyst.municipal_transition', '', true);

  insert into public.municipal_dispute_events (dispute_id, org_id, property_id, from_status, to_status, details, actor_user_id)
  values (d.id, d.org_id, d.property_id,
          (select e.to_status from public.municipal_dispute_events e where e.dispute_id = d.id order by e.created_at desc limit 1),
          p_to, p_details, auth.uid());

  -- Linked findings follow the dispute.
  if p_to = 'submitted' then
    update public.municipal_findings set status = 'disputed'
     where id = any(d.finding_ids) and status in ('open', 'investigating');
  end if;
  return d;
end;
$$;

revoke all on function public.validate_municipal_row_scope() from public, anon, authenticated;
revoke all on function public.protect_municipal_statement() from public, anon, authenticated;
revoke all on function public.protect_municipal_statement_lines() from public, anon, authenticated;
revoke all on function public.protect_append_only_municipal_log() from public, anon, authenticated;
revoke all on function public.protect_municipal_dispute() from public, anon, authenticated;
revoke all on function public.municipal_is_property_owner(uuid) from public, anon;
revoke all on function public.municipal_can_approve_money(uuid, uuid) from public, anon;
revoke all on function public.municipal_statement_confirm(uuid, text) from public, anon;
revoke all on function public.municipal_statement_reject(uuid, text) from public, anon;
revoke all on function public.municipal_finding_decide(uuid, text, text) from public, anon;
revoke all on function public.municipal_finding_allocate_tenant_credit(uuid, jsonb, text) from public, anon;
revoke all on function public.municipal_dispute_transition(uuid, text, jsonb) from public, anon;
grant execute on function public.municipal_is_property_owner(uuid) to authenticated, service_role;
grant execute on function public.municipal_can_approve_money(uuid, uuid) to authenticated, service_role;
grant execute on function public.municipal_statement_confirm(uuid, text) to authenticated, service_role;
grant execute on function public.municipal_statement_reject(uuid, text) to authenticated, service_role;
grant execute on function public.municipal_finding_decide(uuid, text, text) to authenticated, service_role;
grant execute on function public.municipal_finding_allocate_tenant_credit(uuid, jsonb, text) to authenticated, service_role;
grant execute on function public.municipal_dispute_transition(uuid, text, jsonb) to authenticated, service_role;
