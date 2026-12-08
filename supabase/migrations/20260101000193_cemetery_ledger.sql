-- Cemetery ledger: invoices, payments with evidence, allocations, credit notes, instalment plans, recurring maintenance
-- billing and statements (docs/cemetery-v2/LEDGER.md).
--
-- Design rules:
--   * Separate from rental accounting (as migration 184): nothing here writes rent invoices, journals or schedules.
--   * Every write goes through a SECURITY DEFINER function that checks the caller's role in the row's organisation
--     (manager+ for invoices, credit notes, plans and maintenance; accountant+ for payments). Tables are read-only to
--     clients, so no path can skip a rule.
--   * Invoices snapshot their lines (from a quote of an ACTIVE price book, or manual lines with a reason), so later
--     catalogue changes never alter an issued invoice. Issued invoices are never edited: they are voided (only while
--     nothing is allocated) or reduced by a credit note.
--   * A payment is recorded only with evidence (bank statement line, proof of payment, cash receipt, card slip or
--     payment-provider reference). Nothing marks an invoice paid without a payment row.
--   * Allocations can never exceed the payment or the invoice's outstanding amount (row locks on both).
--   * Idempotency: every create function takes an optional idempotency key, unique per organisation; a retry with the
--     same key returns the original row instead of creating a second one. Maintenance billing is unique per plan and
--     period, so re-running a month creates nothing.
--   * Numbering is configurable per organisation and kind (prefix + next number), allocated under a row lock.
--   * Instalment fees or interest are refused unless the organisation has recorded that its legal adviser cleared
--     them (cemetery_pricing_settings.credit_fees_cleared, default false). No legal rule is assumed here.
--
-- Additive only. Rollback: supabase/rollback/20260101000193_down.sql.

-- ---------------------------------------------------------------------------------------------------------------
-- Settings and numbering
-- ---------------------------------------------------------------------------------------------------------------

alter table public.cemetery_pricing_settings
  add column credit_fees_cleared boolean not null default false,
  add column credit_fees_reference text check (credit_fees_reference is null or length(credit_fees_reference) <= 300),
  add column credit_fees_cleared_by uuid references auth.users(id) on delete set null,
  add column credit_fees_cleared_at timestamptz,
  add column default_payment_terms_days integer not null default 30 check (default_payment_terms_days between 0 and 365),
  add constraint cemetery_pricing_credit_fees_recorded
    check (not credit_fees_cleared or (credit_fees_reference is not null and credit_fees_cleared_at is not null));

-- The credit-fee flag is set only through cemetery_set_credit_fee_clearance (who, when, reference); clients may edit
-- the VAT and payment-term columns directly, nothing else.
revoke insert, update on public.cemetery_pricing_settings from authenticated;
grant insert (org_id, vat_registered, vat_rate, prices_include_vat, default_payment_terms_days, updated_by),
  update (vat_registered, vat_rate, prices_include_vat, default_payment_terms_days, updated_by)
  on public.cemetery_pricing_settings to authenticated;
drop trigger if exists cemetery_pricing_settings_audit_trigger on public.cemetery_pricing_settings;
create trigger cemetery_pricing_settings_audit_trigger after insert or update on public.cemetery_pricing_settings
  for each row execute function public.cemetery_audit_trigger('id', 'org_id', 'vat_registered', 'vat_rate', 'prices_include_vat',
                                                              'credit_fees_cleared', 'credit_fees_reference', 'default_payment_terms_days');

create table public.cemetery_numbering (
  org_id uuid not null references public.organizations(id) on delete restrict,
  kind text not null check (kind in ('invoice', 'credit_note', 'receipt')),
  prefix text not null check (prefix ~ '^[A-Z0-9][A-Z0-9/-]{0,11}$'),
  next_number bigint not null default 1 check (next_number >= 1),
  padding integer not null default 6 check (padding between 1 and 10),
  primary key (org_id, kind)
);

-- Next document number for an organisation (creates the default sequence on first use). Internal: called only by
-- the definer functions below.
create or replace function public.cemetery_next_number(p_org_id uuid, p_kind text)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.cemetery_numbering%rowtype;
begin
  insert into public.cemetery_numbering (org_id, kind, prefix)
  values (p_org_id, p_kind, case p_kind when 'invoice' then 'CI-' when 'credit_note' then 'CN-'
                                       when 'rights_document' then 'RD-' else 'CR-' end)
  on conflict (org_id, kind) do nothing;
  select * into v_row from public.cemetery_numbering where org_id = p_org_id and kind = p_kind for update;
  update public.cemetery_numbering set next_number = next_number + 1 where org_id = p_org_id and kind = p_kind;
  return v_row.prefix || lpad(v_row.next_number::text, v_row.padding, '0');
end;
$$;

-- Role check used by every ledger function: raises unless the caller holds p_min_role in p_org_id with the module on.
-- The service role (server-side jobs and channel handlers, never a browser) passes, for an organisation that has the
-- module switched on.
create or replace function public.cemetery_require_role(p_org_id uuid, p_min_role public.organization_member_role)
returns void
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if auth.role() = 'service_role' then
    if not exists (select 1 from public.organizations where id = p_org_id and cemetery_enabled) then
      raise exception 'cemetery_forbidden: the cemetery module is not enabled for this organisation' using errcode = '42501';
    end if;
    return;
  end if;
  if p_org_id is null or p_org_id not in (select public.cemetery_org_ids(p_min_role)) then
    raise exception 'cemetery_forbidden: you do not have permission to do that' using errcode = '42501';
  end if;
end;
$$;

-- ---------------------------------------------------------------------------------------------------------------
-- Invoices and lines
-- ---------------------------------------------------------------------------------------------------------------

create table public.cemetery_invoices (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete restrict,
  kind text not null default 'invoice' check (kind in ('invoice', 'credit_note')),
  number text not null,
  purchaser_id uuid not null,
  cemetery_id uuid,
  sale_id uuid,
  credited_invoice_id uuid,
  maintenance_plan_id uuid,
  billing_period date,
  source text not null check (source in ('quote', 'manual', 'maintenance', 'burial', 'credit')),
  price_book_id uuid,
  issue_date date not null,
  due_date date not null,
  status text not null default 'issued' check (status in ('issued', 'void')),
  currency text not null default 'ZAR' check (currency = 'ZAR'),
  net_total numeric(12, 2) not null,
  vat_total numeric(12, 2) not null,
  gross_total numeric(12, 2) not null check (gross_total > 0),
  reason text check (reason is null or length(reason) <= 1000),
  notes text check (notes is null or length(notes) <= 2000),
  void_reason text check (void_reason is null or length(void_reason) <= 1000),
  voided_at timestamptz,
  voided_by uuid references auth.users(id) on delete set null,
  idempotency_key text check (idempotency_key is null or length(idempotency_key) between 8 and 120),
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  unique (id, org_id),
  unique (org_id, number),
  unique (org_id, idempotency_key),
  unique (maintenance_plan_id, billing_period),
  foreign key (purchaser_id, org_id) references public.cemetery_purchasers(id, org_id) on delete restrict,
  foreign key (cemetery_id, org_id) references public.cemeteries(id, org_id) on delete restrict,
  foreign key (sale_id, org_id) references public.cemetery_sales(id, org_id) on delete restrict,
  foreign key (credited_invoice_id, org_id) references public.cemetery_invoices(id, org_id) on delete restrict,
  foreign key (price_book_id, org_id) references public.cemetery_price_books(id, org_id) on delete restrict,
  check (due_date >= issue_date),
  check ((kind = 'credit_note') = (credited_invoice_id is not null)),
  check (kind = 'invoice' or reason is not null),
  check (source <> 'manual' or reason is not null),
  check ((status = 'void') = (voided_at is not null)),
  check (abs(net_total + vat_total - gross_total) < 0.005)
);

create index cemetery_invoices_purchaser_idx on public.cemetery_invoices (purchaser_id, issue_date);
create index cemetery_invoices_org_idx on public.cemetery_invoices (org_id, issue_date desc);

create table public.cemetery_invoice_lines (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  invoice_id uuid not null,
  position integer not null,
  code text,
  description text not null check (length(btrim(description)) between 1 and 300),
  category text,
  quantity numeric(10, 2) not null default 1,
  unit_amount numeric(12, 2),
  tax_treatment public.cemetery_tax_treatment not null default 'standard',
  net_amount numeric(12, 2) not null,
  vat_amount numeric(12, 2) not null,
  gross_amount numeric(12, 2) not null,
  unique (invoice_id, position),
  foreign key (invoice_id, org_id) references public.cemetery_invoices(id, org_id) on delete restrict
);

-- ---------------------------------------------------------------------------------------------------------------
-- Payments and allocations
-- ---------------------------------------------------------------------------------------------------------------

create table public.cemetery_ledger_payments (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete restrict,
  purchaser_id uuid not null,
  receipt_number text not null,
  amount numeric(12, 2) not null check (amount > 0 and amount <= 100000000),
  received_on date not null,
  method public.payment_method not null,
  reference text check (reference is null or length(reference) <= 120),
  evidence_type text not null
    check (evidence_type in ('bank_statement_line', 'proof_of_payment', 'cash_receipt', 'card_slip', 'provider_reference')),
  evidence_ref text not null check (length(btrim(evidence_ref)) between 3 and 300),
  bank_transaction_id uuid,
  notes text check (notes is null or length(notes) <= 2000),
  idempotency_key text check (idempotency_key is null or length(idempotency_key) between 8 and 120),
  recorded_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  unique (id, org_id),
  unique (org_id, receipt_number),
  unique (org_id, idempotency_key),
  foreign key (purchaser_id, org_id) references public.cemetery_purchasers(id, org_id) on delete restrict
);

create index cemetery_ledger_payments_purchaser_idx on public.cemetery_ledger_payments (purchaser_id, received_on);
-- The same piece of evidence (receipt number, slip, provider reference, statement line text) backs one payment only.
create unique index cemetery_ledger_payments_one_per_evidence
  on public.cemetery_ledger_payments (org_id, evidence_type, lower(btrim(evidence_ref)));

create table public.cemetery_payment_allocations (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  payment_id uuid not null,
  invoice_id uuid not null,
  amount numeric(12, 2) not null check (amount > 0),
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  unique (payment_id, invoice_id),
  foreign key (payment_id, org_id) references public.cemetery_ledger_payments(id, org_id) on delete restrict,
  foreign key (invoice_id, org_id) references public.cemetery_invoices(id, org_id) on delete restrict
);

create index cemetery_payment_allocations_invoice_idx on public.cemetery_payment_allocations (invoice_id);

-- Outstanding per invoice: gross - allocations - credit notes (void invoices owe nothing).
create view public.cemetery_invoice_balances with (security_invoker = true) as
select i.id as invoice_id, i.org_id, i.purchaser_id, i.number, i.kind, i.status, i.issue_date, i.due_date, i.gross_total,
       coalesce((select sum(a.amount) from public.cemetery_payment_allocations a where a.invoice_id = i.id), 0) as paid,
       coalesce((select sum(c.gross_total) from public.cemetery_invoices c
                  where c.credited_invoice_id = i.id and c.status = 'issued'), 0) as credited,
       case when i.status = 'void' or i.kind = 'credit_note' then 0
            else i.gross_total
                 - coalesce((select sum(a.amount) from public.cemetery_payment_allocations a where a.invoice_id = i.id), 0)
                 - coalesce((select sum(c.gross_total) from public.cemetery_invoices c
                              where c.credited_invoice_id = i.id and c.status = 'issued'), 0)
       end as outstanding
  from public.cemetery_invoices i;

-- Unallocated money per payment.
create view public.cemetery_payment_balances with (security_invoker = true) as
select p.id as payment_id, p.org_id, p.purchaser_id, p.receipt_number, p.amount, p.received_on,
       p.amount - coalesce((select sum(a.amount) from public.cemetery_payment_allocations a where a.payment_id = p.id), 0)
         as unallocated
  from public.cemetery_ledger_payments p;

-- ---------------------------------------------------------------------------------------------------------------
-- Instalment plans
-- ---------------------------------------------------------------------------------------------------------------

create table public.cemetery_payment_plans (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete restrict,
  invoice_id uuid not null,
  deposit numeric(12, 2) not null default 0 check (deposit >= 0),
  instalments integer not null check (instalments between 1 and 120),
  frequency text not null default 'monthly' check (frequency in ('weekly', 'monthly')),
  first_due date not null,
  fee_total numeric(12, 2) not null default 0 check (fee_total >= 0),
  status text not null default 'active' check (status in ('active', 'cancelled')),
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  unique (id, org_id),
  foreign key (invoice_id, org_id) references public.cemetery_invoices(id, org_id) on delete restrict
);

create unique index cemetery_payment_plans_one_active on public.cemetery_payment_plans (invoice_id) where status = 'active';

create table public.cemetery_plan_schedule (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  plan_id uuid not null,
  seq integer not null,
  due_date date not null,
  amount numeric(12, 2) not null check (amount > 0),
  unique (plan_id, seq),
  foreign key (plan_id, org_id) references public.cemetery_payment_plans(id, org_id) on delete restrict
);

-- ---------------------------------------------------------------------------------------------------------------
-- Recurring maintenance
-- ---------------------------------------------------------------------------------------------------------------

create table public.cemetery_maintenance_plans (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete restrict,
  purchaser_id uuid not null,
  sale_id uuid,
  description text not null check (length(btrim(description)) between 1 and 200),
  amount numeric(12, 2) not null check (amount > 0 and amount <= 1000000),
  tax_treatment public.cemetery_tax_treatment not null default 'standard',
  frequency text not null check (frequency in ('monthly', 'quarterly', 'annually')),
  start_date date not null,
  end_date date,
  status text not null default 'active' check (status in ('active', 'suspended', 'ended')),
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, org_id),
  foreign key (purchaser_id, org_id) references public.cemetery_purchasers(id, org_id) on delete restrict,
  foreign key (sale_id, org_id) references public.cemetery_sales(id, org_id) on delete restrict,
  check (end_date is null or end_date >= start_date)
);

alter table public.cemetery_invoices
  add constraint cemetery_invoices_plan_fk foreign key (maintenance_plan_id, org_id)
    references public.cemetery_maintenance_plans(id, org_id) on delete restrict;

create table public.cemetery_billing_runs (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete restrict,
  kind text not null check (kind in ('maintenance')),
  period date not null check (extract(day from period) = 1),
  invoices_created integer not null default 0,
  started_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now()
);

create trigger set_cemetery_maintenance_plans_updated_at before update on public.cemetery_maintenance_plans
  for each row execute function public.set_updated_at();

-- Ledger rows are never deleted; issued invoices change only by voiding (definer functions).
create or replace function public.cemetery_ledger_immutable()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if TG_OP = 'DELETE' then
    raise exception 'cemetery_ledger_immutable: ledger records are never deleted' using errcode = '22023';
  end if;
  if TG_TABLE_NAME = 'cemetery_invoices' then
    if (new.number, new.purchaser_id, new.net_total, new.vat_total, new.gross_total, new.issue_date, new.kind,
        new.credited_invoice_id, new.org_id)
       is distinct from (old.number, old.purchaser_id, old.net_total, old.vat_total, old.gross_total, old.issue_date,
                         old.kind, old.credited_invoice_id, old.org_id)
       or old.status = 'void' then
      raise exception 'cemetery_ledger_immutable: an issued invoice cannot be edited; void it or issue a credit note'
        using errcode = '22023';
    end if;
    return new;
  end if;
  raise exception 'cemetery_ledger_immutable: ledger records cannot be edited' using errcode = '22023';
end;
$$;

create trigger cemetery_invoices_immutable before update or delete on public.cemetery_invoices
  for each row execute function public.cemetery_ledger_immutable();
create trigger cemetery_invoice_lines_immutable before update or delete on public.cemetery_invoice_lines
  for each row execute function public.cemetery_ledger_immutable();
create trigger cemetery_ledger_payments_immutable before update or delete on public.cemetery_ledger_payments
  for each row execute function public.cemetery_ledger_immutable();
create trigger cemetery_payment_allocations_immutable before update or delete on public.cemetery_payment_allocations
  for each row execute function public.cemetery_ledger_immutable();
create trigger cemetery_plan_schedule_immutable before update or delete on public.cemetery_plan_schedule
  for each row execute function public.cemetery_ledger_immutable();

-- ---------------------------------------------------------------------------------------------------------------
-- Internal: insert an invoice with lines (already priced). Returns the invoice id.
-- ---------------------------------------------------------------------------------------------------------------

create or replace function public.cemetery_insert_invoice(
  p_org_id uuid, p_kind text, p_purchaser_id uuid, p_cemetery_id uuid, p_sale_id uuid, p_credited_invoice_id uuid,
  p_plan_id uuid, p_period date, p_source text, p_price_book_id uuid, p_issue_date date, p_due_date date,
  p_reason text, p_notes text, p_idempotency_key text, p_lines jsonb
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_id uuid;
  v_net numeric := 0;
  v_vat numeric := 0;
  v_gross numeric := 0;
begin
  select coalesce(sum((l ->> 'net_amount')::numeric), 0), coalesce(sum((l ->> 'vat_amount')::numeric), 0),
         coalesce(sum((l ->> 'gross_amount')::numeric), 0)
    into v_net, v_vat, v_gross
    from jsonb_array_elements(p_lines) l;
  if v_gross <= 0 then
    raise exception 'cemetery_invoice_not_positive: an invoice total must be greater than zero' using errcode = '22023';
  end if;
  insert into public.cemetery_invoices (org_id, kind, number, purchaser_id, cemetery_id, sale_id, credited_invoice_id,
                                        maintenance_plan_id, billing_period, source, price_book_id, issue_date, due_date,
                                        net_total, vat_total, gross_total, reason, notes, idempotency_key, created_by)
  values (p_org_id, p_kind, public.cemetery_next_number(p_org_id, p_kind), p_purchaser_id, p_cemetery_id, p_sale_id,
          p_credited_invoice_id, p_plan_id, p_period, p_source, p_price_book_id, p_issue_date, p_due_date,
          v_net, v_vat, v_gross, p_reason, p_notes, p_idempotency_key, auth.uid())
  returning id into v_id;
  insert into public.cemetery_invoice_lines (org_id, invoice_id, position, code, description, category, quantity,
                                             unit_amount, tax_treatment, net_amount, vat_amount, gross_amount)
  select p_org_id, v_id, ord::int, l ->> 'code', coalesce(l ->> 'description', l ->> 'name'), l ->> 'category',
         coalesce((l ->> 'quantity')::numeric, 1), (l ->> 'unit_amount')::numeric,
         coalesce((l ->> 'tax_treatment')::public.cemetery_tax_treatment, 'standard'),
         (l ->> 'net_amount')::numeric, (l ->> 'vat_amount')::numeric, (l ->> 'gross_amount')::numeric
    from jsonb_array_elements(p_lines) with ordinality as t(l, ord);
  return v_id;
end;
$$;

-- VAT for a manual line, using the organisation's current settings (manual lines are always priced today).
create or replace function public.cemetery_price_manual_line(p_org_id uuid, p_amount numeric, p_tax text)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_s public.cemetery_pricing_settings%rowtype;
  v_vat numeric := 0;
  v_net numeric := round(p_amount, 2);
  v_gross numeric := round(p_amount, 2);
begin
  select * into v_s from public.cemetery_pricing_settings where org_id = p_org_id;
  if found and v_s.vat_registered and p_tax = 'standard' and v_s.vat_rate > 0 then
    if v_s.prices_include_vat then
      v_vat := round(v_gross * v_s.vat_rate / (100 + v_s.vat_rate), 2);
      v_net := v_gross - v_vat;
    else
      v_vat := round(v_net * v_s.vat_rate / 100, 2);
      v_gross := v_net + v_vat;
    end if;
  end if;
  return jsonb_build_object('net_amount', v_net, 'vat_amount', v_vat, 'gross_amount', v_gross);
end;
$$;

-- ---------------------------------------------------------------------------------------------------------------
-- Public workflow functions
-- ---------------------------------------------------------------------------------------------------------------

-- Invoice from a quote of an ACTIVE price book (manager+).
create or replace function public.cemetery_invoice_from_quote(
  p_purchaser_id uuid,
  p_price_book_id uuid,
  p_selection jsonb,
  p_issue_date date default null,
  p_due_date date default null,
  p_sale_id uuid default null,
  p_notes text default null,
  p_idempotency_key text default null
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_book public.cemetery_price_books%rowtype;
  v_existing uuid;
  v_quote jsonb;
  v_issue date := coalesce(p_issue_date, public.cemetery_today());
  v_terms integer;
begin
  select * into v_book from public.cemetery_price_books where id = p_price_book_id;
  if not found then
    raise exception 'cemetery_price_book_not_found' using errcode = 'P0002';
  end if;
  perform public.cemetery_require_role(v_book.org_id, 'manager');
  if p_idempotency_key is not null then
    select id into v_existing from public.cemetery_invoices where org_id = v_book.org_id and idempotency_key = p_idempotency_key;
    if found then return v_existing; end if;
  end if;
  -- An active book, or a retired one for the dates it covered (it ends on its retirement day at the latest).
  if v_book.status not in ('active', 'retired') then
    raise exception 'cemetery_price_book_not_active: invoices can only be priced from an active price book' using errcode = '22023';
  end if;
  if not (daterange(v_book.valid_from, v_book.valid_to, '[]') @> v_issue) then
    raise exception 'cemetery_price_book_not_in_force: this price book does not apply on the invoice date' using errcode = '22023';
  end if;
  if not exists (select 1 from public.cemetery_purchasers where id = p_purchaser_id and org_id = v_book.org_id) then
    raise exception 'cemetery_purchaser_not_found' using errcode = 'P0002';
  end if;
  if p_sale_id is not null and not exists (select 1 from public.cemetery_sales where id = p_sale_id and org_id = v_book.org_id) then
    raise exception 'cemetery_sale_not_found' using errcode = 'P0002';
  end if;
  v_quote := public.cemetery_price_quote(p_price_book_id, p_selection);
  select coalesce(default_payment_terms_days, 30) into v_terms from public.cemetery_pricing_settings where org_id = v_book.org_id;
  return public.cemetery_insert_invoice(v_book.org_id, 'invoice', p_purchaser_id, v_book.cemetery_id, p_sale_id, null,
                                        null, null, 'quote', p_price_book_id, v_issue,
                                        coalesce(p_due_date, v_issue + coalesce(v_terms, 30)), null, p_notes,
                                        p_idempotency_key, v_quote -> 'lines');
end;
$$;

-- Manual charge invoice for exceptions (manager+, reason required). Lines: [{description, amount, quantity?,
-- tax_treatment?}]; amount is in the organisation's VAT basis.
create or replace function public.cemetery_invoice_manual(
  p_purchaser_id uuid,
  p_lines jsonb,
  p_reason text,
  p_issue_date date default null,
  p_due_date date default null,
  p_sale_id uuid default null,
  p_idempotency_key text default null
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_org uuid;
  v_existing uuid;
  v_priced jsonb := '[]'::jsonb;
  v_l jsonb;
  v_qty numeric;
  v_amount numeric;
  v_issue date := coalesce(p_issue_date, public.cemetery_today());
  v_terms integer;
begin
  select org_id into v_org from public.cemetery_purchasers where id = p_purchaser_id;
  if v_org is null then
    raise exception 'cemetery_purchaser_not_found' using errcode = 'P0002';
  end if;
  perform public.cemetery_require_role(v_org, 'manager');
  if p_idempotency_key is not null then
    select id into v_existing from public.cemetery_invoices where org_id = v_org and idempotency_key = p_idempotency_key;
    if found then return v_existing; end if;
  end if;
  if p_reason is null or length(btrim(p_reason)) < 3 then
    raise exception 'cemetery_reason_required: give the reason for this manual charge' using errcode = '22023';
  end if;
  if p_lines is null or jsonb_typeof(p_lines) <> 'array' or jsonb_array_length(p_lines) = 0 or jsonb_array_length(p_lines) > 50 then
    raise exception 'cemetery_invalid_lines: give between 1 and 50 lines' using errcode = '22023';
  end if;
  for v_l in select * from jsonb_array_elements(p_lines) loop
    v_qty := coalesce((v_l ->> 'quantity')::numeric, 1);
    v_amount := (v_l ->> 'amount')::numeric;
    if v_amount is null or v_amount <= 0 or v_qty <= 0 or coalesce(length(btrim(v_l ->> 'description')), 0) = 0 then
      raise exception 'cemetery_invalid_lines: every line needs a description, an amount above zero and a positive quantity'
        using errcode = '22023';
    end if;
    v_priced := v_priced || (jsonb_build_object('description', v_l ->> 'description', 'quantity', v_qty,
                                               'unit_amount', round(v_amount, 2),
                                               'tax_treatment', coalesce(v_l ->> 'tax_treatment', 'standard'),
                                               'category', 'other')
                             || public.cemetery_price_manual_line(v_org, round(v_amount * v_qty, 2),
                                                                  coalesce(v_l ->> 'tax_treatment', 'standard')));
  end loop;
  if p_sale_id is not null and not exists (select 1 from public.cemetery_sales where id = p_sale_id and org_id = v_org) then
    raise exception 'cemetery_sale_not_found' using errcode = 'P0002';
  end if;
  select coalesce(default_payment_terms_days, 30) into v_terms from public.cemetery_pricing_settings where org_id = v_org;
  return public.cemetery_insert_invoice(v_org, 'invoice', p_purchaser_id, null, p_sale_id, null, null, null, 'manual',
                                        null, v_issue, coalesce(p_due_date, v_issue + coalesce(v_terms, 30)), p_reason,
                                        null, p_idempotency_key, v_priced);
end;
$$;

-- Void an invoice that has nothing allocated and no credit notes (manager+, reason required).
create or replace function public.cemetery_void_invoice(p_invoice_id uuid, p_reason text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_inv public.cemetery_invoices%rowtype;
begin
  select * into v_inv from public.cemetery_invoices where id = p_invoice_id for update;
  if not found then
    raise exception 'cemetery_invoice_not_found' using errcode = 'P0002';
  end if;
  perform public.cemetery_require_role(v_inv.org_id, 'manager');
  if v_inv.status = 'void' then
    raise exception 'cemetery_invoice_void: this invoice is already void' using errcode = '22023';
  end if;
  if p_reason is null or length(btrim(p_reason)) < 3 then
    raise exception 'cemetery_reason_required: give the reason for voiding' using errcode = '22023';
  end if;
  if exists (select 1 from public.cemetery_payment_allocations where invoice_id = v_inv.id)
     or exists (select 1 from public.cemetery_invoices where credited_invoice_id = v_inv.id and status = 'issued') then
    raise exception 'cemetery_invoice_has_activity: payments or credit notes are linked; issue a credit note instead'
      using errcode = '22023';
  end if;
  update public.cemetery_invoices set status = 'void', void_reason = p_reason, voided_at = now(), voided_by = auth.uid()
   where id = v_inv.id;
end;
$$;

-- Credit note against an issued invoice, never above its outstanding amount (manager+, reason required).
create or replace function public.cemetery_credit_invoice(
  p_invoice_id uuid, p_amount numeric, p_reason text, p_idempotency_key text default null
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_inv public.cemetery_invoices%rowtype;
  v_existing uuid;
  v_outstanding numeric;
  v_ratio numeric;
  v_net numeric;
  v_vat numeric;
begin
  select * into v_inv from public.cemetery_invoices where id = p_invoice_id for update;
  if not found then
    raise exception 'cemetery_invoice_not_found' using errcode = 'P0002';
  end if;
  perform public.cemetery_require_role(v_inv.org_id, 'manager');
  if p_idempotency_key is not null then
    select id into v_existing from public.cemetery_invoices where org_id = v_inv.org_id and idempotency_key = p_idempotency_key;
    if found then return v_existing; end if;
  end if;
  if v_inv.kind <> 'invoice' or v_inv.status <> 'issued' then
    raise exception 'cemetery_invoice_not_creditable: only an issued invoice can be credited' using errcode = '22023';
  end if;
  if p_reason is null or length(btrim(p_reason)) < 3 then
    raise exception 'cemetery_reason_required: give the reason for the credit' using errcode = '22023';
  end if;
  select outstanding into v_outstanding from public.cemetery_invoice_balances where invoice_id = v_inv.id;
  if p_amount is null or p_amount <= 0 or round(p_amount, 2) > v_outstanding then
    raise exception 'cemetery_credit_exceeds_outstanding: the credit must be above zero and at most the outstanding amount (%)',
      v_outstanding using errcode = '22023';
  end if;
  -- VAT is credited in the same proportion as the original invoice.
  v_ratio := round(p_amount, 2) / v_inv.gross_total;
  v_vat := round(v_inv.vat_total * v_ratio, 2);
  v_net := round(p_amount, 2) - v_vat;
  return public.cemetery_insert_invoice(
    v_inv.org_id, 'credit_note', v_inv.purchaser_id, v_inv.cemetery_id, v_inv.sale_id, v_inv.id, null, null, 'credit',
    null, public.cemetery_today(), public.cemetery_today(), p_reason, null, p_idempotency_key,
    jsonb_build_array(jsonb_build_object('description', 'Credit against ' || v_inv.number || ': ' || p_reason,
                                         'quantity', 1, 'unit_amount', round(p_amount, 2), 'category', 'credit',
                                         'net_amount', v_net, 'vat_amount', v_vat, 'gross_amount', round(p_amount, 2))));
end;
$$;

-- Record a payment received, with evidence, and allocate it (accountant+). p_allocations: [{invoice_id, amount}] or
-- null to allocate oldest-due first across the holder's open invoices. Any remainder stays unallocated (credit).
create or replace function public.cemetery_record_ledger_payment(
  p_purchaser_id uuid,
  p_amount numeric,
  p_received_on date,
  p_method public.payment_method,
  p_evidence_type text,
  p_evidence_ref text,
  p_reference text default null,
  p_allocations jsonb default null,
  p_notes text default null,
  p_idempotency_key text default null,
  p_bank_transaction_id uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_org uuid;
  v_existing public.cemetery_ledger_payments%rowtype;
  v_pay public.cemetery_ledger_payments%rowtype;
  v_remaining numeric;
  v_inv record;
  v_alloc jsonb;
  v_amt numeric;
  v_out numeric;
begin
  select org_id into v_org from public.cemetery_purchasers where id = p_purchaser_id;
  if v_org is null then
    raise exception 'cemetery_purchaser_not_found' using errcode = 'P0002';
  end if;
  perform public.cemetery_require_role(v_org, 'accountant');
  if p_idempotency_key is not null then
    select * into v_existing from public.cemetery_ledger_payments where org_id = v_org and idempotency_key = p_idempotency_key;
    if found then
      return jsonb_build_object('payment_id', v_existing.id, 'receipt_number', v_existing.receipt_number, 'replayed', true);
    end if;
  end if;
  if p_amount is null or p_amount <= 0 then
    raise exception 'cemetery_invalid_amount: the payment amount must be greater than zero' using errcode = '22023';
  end if;
  if p_received_on is null or p_received_on > public.cemetery_today() then
    raise exception 'cemetery_future_date: a payment can only be recorded once it has been received' using errcode = '22023';
  end if;
  if p_evidence_ref is null or length(btrim(p_evidence_ref)) < 3 then
    raise exception 'cemetery_evidence_required: record the evidence of payment (statement line, proof of payment or receipt)'
      using errcode = '22023';
  end if;
  if p_evidence_type in ('cash_receipt', 'card_slip', 'provider_reference') and p_evidence_ref !~ '[0-9]' then
    raise exception 'cemetery_evidence_invalid: give the receipt, slip or provider reference number' using errcode = '22023';
  end if;

  insert into public.cemetery_ledger_payments (org_id, purchaser_id, receipt_number, amount, received_on, method, reference,
                                               evidence_type, evidence_ref, bank_transaction_id, notes, idempotency_key,
                                               recorded_by)
  values (v_org, p_purchaser_id, public.cemetery_next_number(v_org, 'receipt'), round(p_amount, 2), p_received_on,
          p_method, p_reference, p_evidence_type, p_evidence_ref, p_bank_transaction_id, p_notes, p_idempotency_key,
          auth.uid())
  returning * into v_pay;
  v_remaining := v_pay.amount;

  if p_allocations is not null and jsonb_typeof(p_allocations) = 'array' and jsonb_array_length(p_allocations) > 0 then
    for v_alloc in select * from jsonb_array_elements(p_allocations) loop
      v_amt := round((v_alloc ->> 'amount')::numeric, 2);
      perform public.cemetery_allocate_internal(v_pay, (v_alloc ->> 'invoice_id')::uuid, v_amt);
      v_remaining := v_remaining - v_amt;
    end loop;
  else
    for v_inv in
      select b.invoice_id from public.cemetery_invoice_balances b
       where b.purchaser_id = p_purchaser_id and b.outstanding > 0
       order by b.due_date, b.issue_date, b.number
    loop
      exit when v_remaining <= 0;
      select outstanding into v_out from public.cemetery_invoice_balances where invoice_id = v_inv.invoice_id;
      v_amt := least(v_remaining, v_out);
      if v_amt > 0 then
        perform public.cemetery_allocate_internal(v_pay, v_inv.invoice_id, v_amt);
        v_remaining := v_remaining - v_amt;
      end if;
    end loop;
  end if;

  return jsonb_build_object('payment_id', v_pay.id, 'receipt_number', v_pay.receipt_number, 'unallocated', v_remaining,
                            'replayed', false);
end;
$$;

-- Allocate part of a payment to an invoice under locks on both (internal).
create or replace function public.cemetery_allocate_internal(p_pay public.cemetery_ledger_payments, p_invoice_id uuid, p_amount numeric)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_inv public.cemetery_invoices%rowtype;
  v_out numeric;
  v_unalloc numeric;
begin
  select * into v_inv from public.cemetery_invoices where id = p_invoice_id for update;
  if not found or v_inv.org_id <> p_pay.org_id or v_inv.purchaser_id <> p_pay.purchaser_id then
    raise exception 'cemetery_invoice_not_found' using errcode = 'P0002';
  end if;
  perform 1 from public.cemetery_ledger_payments where id = p_pay.id for update;
  if v_inv.status <> 'issued' or v_inv.kind <> 'invoice' then
    raise exception 'cemetery_invoice_not_payable: payments can only be allocated to issued invoices' using errcode = '22023';
  end if;
  select outstanding into v_out from public.cemetery_invoice_balances where invoice_id = v_inv.id;
  select unallocated into v_unalloc from public.cemetery_payment_balances where payment_id = p_pay.id;
  if p_amount is null or p_amount <= 0 or p_amount > v_out or p_amount > v_unalloc then
    raise exception 'cemetery_allocation_exceeds: an allocation must be above zero and at most the invoice outstanding (%) and the unallocated payment (%)',
      v_out, v_unalloc using errcode = '22023';
  end if;
  insert into public.cemetery_payment_allocations (org_id, payment_id, invoice_id, amount, created_by)
  values (p_pay.org_id, p_pay.id, v_inv.id, p_amount, auth.uid());
end;
$$;

-- Allocate unallocated money of an existing payment (accountant+).
create or replace function public.cemetery_allocate_payment(p_payment_id uuid, p_invoice_id uuid, p_amount numeric)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_pay public.cemetery_ledger_payments%rowtype;
begin
  select * into v_pay from public.cemetery_ledger_payments where id = p_payment_id;
  if not found then
    raise exception 'cemetery_payment_not_found' using errcode = 'P0002';
  end if;
  perform public.cemetery_require_role(v_pay.org_id, 'accountant');
  perform public.cemetery_allocate_internal(v_pay, p_invoice_id, round(p_amount, 2));
end;
$$;

-- Instalment plan for an invoice (manager+). Equal instalments (the last absorbs rounding) after an optional deposit.
create or replace function public.cemetery_create_payment_plan(
  p_invoice_id uuid, p_deposit numeric, p_instalments integer, p_frequency text, p_first_due date,
  p_fee_total numeric default 0
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_inv public.cemetery_invoices%rowtype;
  v_out numeric;
  v_cleared boolean;
  v_plan uuid;
  v_each numeric;
  v_total numeric;
  i integer;
begin
  select * into v_inv from public.cemetery_invoices where id = p_invoice_id for update;
  if not found then
    raise exception 'cemetery_invoice_not_found' using errcode = 'P0002';
  end if;
  perform public.cemetery_require_role(v_inv.org_id, 'manager');
  select outstanding into v_out from public.cemetery_invoice_balances where invoice_id = v_inv.id;
  if v_inv.kind <> 'invoice' or v_inv.status <> 'issued' or v_out <= 0 then
    raise exception 'cemetery_invoice_not_payable: only an issued invoice with an outstanding amount can have a plan'
      using errcode = '22023';
  end if;
  select coalesce(credit_fees_cleared, false) into v_cleared from public.cemetery_pricing_settings where org_id = v_inv.org_id;
  if coalesce(p_fee_total, 0) > 0 and not coalesce(v_cleared, false) then
    raise exception 'cemetery_plan_fees_not_cleared: instalment fees or interest need confirmation from your legal adviser first (National Credit Act); record it in the pricing settings'
      using errcode = '22023';
  end if;
  if p_instalments is null or p_instalments < 1 or p_instalments > 120 or p_frequency not in ('weekly', 'monthly')
     or coalesce(p_deposit, 0) < 0 or coalesce(p_deposit, 0) >= v_out or p_first_due is null then
    raise exception 'cemetery_invalid_plan: give 1-120 instalments, weekly or monthly, a first due date and a deposit below the outstanding amount'
      using errcode = '22023';
  end if;
  insert into public.cemetery_payment_plans (org_id, invoice_id, deposit, instalments, frequency, first_due, fee_total, created_by)
  values (v_inv.org_id, v_inv.id, coalesce(p_deposit, 0), p_instalments, p_frequency, p_first_due, coalesce(p_fee_total, 0), auth.uid())
  returning id into v_plan;
  v_total := v_out - coalesce(p_deposit, 0) + coalesce(p_fee_total, 0);
  v_each := round(v_total / p_instalments, 2);
  for i in 1..p_instalments loop
    insert into public.cemetery_plan_schedule (org_id, plan_id, seq, due_date, amount)
    values (v_inv.org_id, v_plan, i,
            case p_frequency when 'weekly' then p_first_due + (i - 1) * 7 else (p_first_due + make_interval(months => i - 1))::date end,
            case when i < p_instalments then v_each else v_total - v_each * (p_instalments - 1) end);
  end loop;
  return v_plan;
exception when unique_violation then
  raise exception 'cemetery_plan_exists: this invoice already has an active plan' using errcode = '22023';
end;
$$;

-- Maintenance plan (manager+).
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
  if p_sale_id is not null and not exists (select 1 from public.cemetery_sales where id = p_sale_id and org_id = v_org) then
    raise exception 'cemetery_sale_not_found' using errcode = 'P0002';
  end if;
  insert into public.cemetery_maintenance_plans (org_id, purchaser_id, sale_id, description, amount, tax_treatment, frequency,
                                                 start_date, end_date, created_by)
  values (v_org, p_purchaser_id, p_sale_id, p_description, p_amount, p_tax_treatment, p_frequency,
          date_trunc('month', p_start_date)::date, p_end_date, auth.uid())
  returning id into v_id;
  return v_id;
end;
$$;

create or replace function public.cemetery_set_maintenance_plan_status(p_plan_id uuid, p_status text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_plan public.cemetery_maintenance_plans%rowtype;
begin
  select * into v_plan from public.cemetery_maintenance_plans where id = p_plan_id for update;
  if not found then
    raise exception 'cemetery_plan_not_found' using errcode = 'P0002';
  end if;
  perform public.cemetery_require_role(v_plan.org_id, 'manager');
  if v_plan.status = 'ended' or p_status not in ('active', 'suspended', 'ended') then
    raise exception 'cemetery_invalid_plan_status: an ended plan cannot change' using errcode = '22023';
  end if;
  update public.cemetery_maintenance_plans
     set status = p_status, end_date = case when p_status = 'ended' then coalesce(end_date, public.cemetery_today()) else end_date end
   where id = v_plan.id;
end;
$$;

-- Bill every due maintenance plan of one organisation for one period (the first of a month). Idempotent: a plan is
-- billed at most once per period (unique constraint). Callable by a manager+ or by the service role (daily job).
create or replace function public.cemetery_run_maintenance_billing(p_org_id uuid, p_period date)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_period date := date_trunc('month', p_period)::date;
  v_plan public.cemetery_maintenance_plans%rowtype;
  v_created integer := 0;
  v_months integer;
  v_line jsonb;
  v_terms integer;
begin
  -- The service role passes for module-enabled organisations only (checked in cemetery_require_role).
  perform public.cemetery_require_role(p_org_id, 'manager');
  if v_period > date_trunc('month', public.cemetery_today())::date then
    raise exception 'cemetery_future_period: a future month cannot be billed yet' using errcode = '22023';
  end if;
  select coalesce(default_payment_terms_days, 30) into v_terms from public.cemetery_pricing_settings where org_id = p_org_id;
  for v_plan in
    select * from public.cemetery_maintenance_plans
     where org_id = p_org_id and status = 'active' and start_date <= v_period
       and (end_date is null or end_date >= v_period)
  loop
    v_months := (extract(year from v_period) - extract(year from v_plan.start_date))::int * 12
                + (extract(month from v_period) - extract(month from v_plan.start_date))::int;
    continue when (v_plan.frequency = 'quarterly' and v_months % 3 <> 0)
               or (v_plan.frequency = 'annually' and v_months % 12 <> 0);
    continue when exists (select 1 from public.cemetery_invoices where maintenance_plan_id = v_plan.id and billing_period = v_period);
    v_line := jsonb_build_object('description', v_plan.description || ' — ' || to_char(v_period, 'FMMonth YYYY'),
                                 'quantity', 1, 'unit_amount', v_plan.amount, 'tax_treatment', v_plan.tax_treatment,
                                 'category', 'maintenance')
              || public.cemetery_price_manual_line(p_org_id, v_plan.amount, v_plan.tax_treatment::text);
    perform public.cemetery_insert_invoice(p_org_id, 'invoice', v_plan.purchaser_id, null, v_plan.sale_id, null, v_plan.id,
                                           v_period, 'maintenance', null, greatest(v_period, v_plan.start_date),
                                           greatest(v_period, v_plan.start_date) + coalesce(v_terms, 30), null, null, null,
                                           jsonb_build_array(v_line));
    v_created := v_created + 1;
  end loop;
  insert into public.cemetery_billing_runs (org_id, kind, period, invoices_created, started_by)
  values (p_org_id, 'maintenance', v_period, v_created, auth.uid());
  return v_created;
end;
$$;

-- Record that the organisation's legal adviser cleared instalment fees or interest (manager+, reference required), or
-- withdraw that clearance.
create or replace function public.cemetery_set_credit_fee_clearance(p_org_id uuid, p_cleared boolean, p_reference text)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.cemetery_require_role(p_org_id, 'manager');
  if auth.uid() is null then
    raise exception 'cemetery_forbidden: clearance must be recorded by a named person' using errcode = '42501';
  end if;
  if p_cleared and (p_reference is null or length(btrim(p_reference)) < 3) then
    raise exception 'cemetery_clearance_reference_required: record the legal adviser''s reference' using errcode = '22023';
  end if;
  insert into public.cemetery_pricing_settings (org_id, credit_fees_cleared, credit_fees_reference, credit_fees_cleared_by, credit_fees_cleared_at)
  values (p_org_id, p_cleared, case when p_cleared then p_reference end, auth.uid(), case when p_cleared then now() end)
  on conflict (org_id) do update
     set credit_fees_cleared = excluded.credit_fees_cleared, credit_fees_reference = excluded.credit_fees_reference,
         credit_fees_cleared_by = excluded.credit_fees_cleared_by, credit_fees_cleared_at = excluded.credit_fees_cleared_at,
         updated_at = now();
end;
$$;

-- Statement for one holder over a period: opening balance, every invoice / credit note / payment, closing balance.
create or replace function public.cemetery_statement(p_purchaser_id uuid, p_from date, p_to date)
returns jsonb
language plpgsql
stable
security invoker
set search_path = public
as $$
declare
  v_opening numeric;
  v_lines jsonb;
  v_closing numeric;
begin
  if not exists (select 1 from public.cemetery_purchasers where id = p_purchaser_id) then
    raise exception 'cemetery_purchaser_not_found' using errcode = 'P0002';
  end if;
  with tx as (
    select issue_date as d, number as ref,
           case when kind = 'invoice' then 'Invoice' else 'Credit note' end as label,
           case when kind = 'invoice' then gross_total else -gross_total end as amount, created_at
      from public.cemetery_invoices where purchaser_id = p_purchaser_id and status = 'issued'
    union all
    select received_on, receipt_number, 'Payment', -amount, created_at
      from public.cemetery_ledger_payments where purchaser_id = p_purchaser_id
  )
  select coalesce(sum(amount) filter (where d < p_from), 0),
         coalesce(jsonb_agg(jsonb_build_object('date', d, 'ref', ref, 'label', label, 'amount', amount)
                            order by d, created_at) filter (where d between p_from and p_to), '[]'::jsonb),
         coalesce(sum(amount) filter (where d <= p_to), 0)
    into v_opening, v_lines, v_closing
    from tx;
  return jsonb_build_object('purchaser_id', p_purchaser_id, 'from', p_from, 'to', p_to, 'opening_balance', v_opening,
                            'lines', v_lines, 'closing_balance', v_closing);
end;
$$;

-- ---------------------------------------------------------------------------------------------------------------
-- Audit, RLS, privileges
-- ---------------------------------------------------------------------------------------------------------------

create trigger cemetery_invoices_audit_trigger after insert or update on public.cemetery_invoices
  for each row execute function public.cemetery_audit_trigger('id', 'kind', 'number', 'purchaser_id', 'source', 'gross_total', 'status', 'credited_invoice_id');
create trigger cemetery_ledger_payments_audit_trigger after insert on public.cemetery_ledger_payments
  for each row execute function public.cemetery_audit_trigger('id', 'receipt_number', 'purchaser_id', 'amount', 'received_on', 'method', 'evidence_type');
create trigger cemetery_payment_allocations_audit_trigger after insert on public.cemetery_payment_allocations
  for each row execute function public.cemetery_audit_trigger('id', 'payment_id', 'invoice_id', 'amount');
create trigger cemetery_payment_plans_audit_trigger after insert or update on public.cemetery_payment_plans
  for each row execute function public.cemetery_audit_trigger('id', 'invoice_id', 'deposit', 'instalments', 'fee_total', 'status');
create trigger cemetery_maintenance_plans_audit_trigger after insert or update on public.cemetery_maintenance_plans
  for each row execute function public.cemetery_audit_trigger('id', 'purchaser_id', 'amount', 'frequency', 'status');
create trigger cemetery_billing_runs_audit_trigger after insert on public.cemetery_billing_runs
  for each row execute function public.cemetery_audit_trigger('id', 'kind', 'period', 'invoices_created');

do $$
declare
  t text;
begin
  foreach t in array array['cemetery_numbering', 'cemetery_invoices', 'cemetery_invoice_lines', 'cemetery_ledger_payments',
                           'cemetery_payment_allocations', 'cemetery_payment_plans', 'cemetery_plan_schedule',
                           'cemetery_maintenance_plans', 'cemetery_billing_runs'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('create policy %I on public.%I for select to authenticated using (org_id in (select public.cemetery_org_ids(''accountant'')))',
                   t || '_select_accountant_plus', t);
    execute format('revoke all on public.%I from authenticated, anon', t);
    execute format('grant select on public.%I to authenticated', t);
    execute format('grant all on public.%I to service_role', t);
  end loop;
end $$;

-- Numbering prefixes are configurable by a manager (only the prefix and padding; numbers never go backwards).
create policy cemetery_numbering_update_manager_plus on public.cemetery_numbering
  for update to authenticated using (org_id in (select public.cemetery_org_ids('manager')))
  with check (org_id in (select public.cemetery_org_ids('manager')));
create policy cemetery_numbering_insert_manager_plus on public.cemetery_numbering
  for insert to authenticated with check (org_id in (select public.cemetery_org_ids('manager')));
grant insert, update (prefix, padding) on public.cemetery_numbering to authenticated;

revoke all on public.cemetery_invoice_balances, public.cemetery_payment_balances from authenticated, anon;
grant select on public.cemetery_invoice_balances, public.cemetery_payment_balances to authenticated;
grant all on public.cemetery_invoice_balances, public.cemetery_payment_balances to service_role;

-- Internal helpers: not callable by clients.
revoke all on function public.cemetery_next_number(uuid, text) from public, anon, authenticated;
revoke all on function public.cemetery_insert_invoice(uuid, text, uuid, uuid, uuid, uuid, uuid, date, text, uuid, date, date, text, text, text, jsonb) from public, anon, authenticated;
revoke all on function public.cemetery_price_manual_line(uuid, numeric, text) from public, anon, authenticated;
revoke all on function public.cemetery_allocate_internal(public.cemetery_ledger_payments, uuid, numeric) from public, anon, authenticated;
revoke all on function public.cemetery_require_role(uuid, public.organization_member_role) from public, anon;
grant execute on function public.cemetery_require_role(uuid, public.organization_member_role) to authenticated, service_role;

do $$
declare
  f text;
begin
  foreach f in array array[
    'public.cemetery_invoice_from_quote(uuid, uuid, jsonb, date, date, uuid, text, text)',
    'public.cemetery_invoice_manual(uuid, jsonb, text, date, date, uuid, text)',
    'public.cemetery_void_invoice(uuid, text)',
    'public.cemetery_credit_invoice(uuid, numeric, text, text)',
    'public.cemetery_record_ledger_payment(uuid, numeric, date, public.payment_method, text, text, text, jsonb, text, text, uuid)',
    'public.cemetery_allocate_payment(uuid, uuid, numeric)',
    'public.cemetery_create_payment_plan(uuid, numeric, integer, text, date, numeric)',
    'public.cemetery_create_maintenance_plan(uuid, text, numeric, text, date, uuid, public.cemetery_tax_treatment, date)',
    'public.cemetery_set_maintenance_plan_status(uuid, text)',
    'public.cemetery_run_maintenance_billing(uuid, date)',
    'public.cemetery_statement(uuid, date, date)',
    'public.cemetery_set_credit_fee_clearance(uuid, boolean, text)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated, service_role', f);
  end loop;
end $$;
