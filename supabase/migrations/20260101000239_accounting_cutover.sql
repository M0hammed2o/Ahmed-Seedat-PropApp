-- Migration 239: controlled historical accounting cutover (TD-100).
--
-- Lets a landlord moving from Excel or another system bring in their financial position AT AN
-- AGREED CUTOVER DATE without losing it and without inventing transactions:
--   tenant_debit         opening amount owed (rent / utilities / other) -> an ISSUED invoice with
--                        source 'opening_balance', dated the cutover date, so it is collected through
--                        the ordinary payment flows. Dr 1100 Accounts Receivable / Cr 3900 Opening
--                        Balance Equity.
--   tenant_credit        opening amount in the tenant's favour -> Dr 3900 / Cr 2200 Tenant Credits.
--                        Applied to later invoices with apply_opening_credit (Dr 2200 / Cr 1100), never
--                        as cash.
--   deposit_held         deposit already held -> Dr 1010 / Cr 2100 and the lease's trust ledger with an
--                        'opening_balance' entry (so the move-out release flow works). NOT a receipt:
--                        no invoice_payment, no bank transaction.
--   unallocated_receipt  money received but not allocated -> Dr 3900 / Cr 2300 Unallocated Receipts.
--   historical_receipt   evidence only (e.g. last month's receipts from the old system): stored and
--                        reconciled in the preview, NEVER posted.
-- 3900 is the clearing account for the opening trial balance; bank and other balance-sheet opening
-- balances are the accountant's own entry against it. Journals use source_type 'adjustment'.
--
-- Opening balances and historical transactions are never both imported for the same amounts: a
-- tenant who already has non-opening invoices dated on/before the cutover date cannot receive an
-- opening balance (blocking discrepancy), and the same tenant/kind/category cannot be posted by two
-- live cutovers. Nothing is posted until a batch is approved (four-eyes unless the approver is the
-- principal) and the lines are unchanged since approval (hash). Corrections never delete history:
-- a posted cutover is reversed by voiding its opening invoices and reversing its journals.
-- No message, invoice e-mail or reminder is sent by anything here.

alter type public.trust_ledger_entry_type add value if not exists 'opening_balance';
alter type public.trust_ledger_entry_type add value if not exists 'opening_reversal';

alter table public.invoices drop constraint invoices_source_check;
alter table public.invoices add constraint invoices_source_check
  check (source in ('rent_schedule', 'manual', 'opening_balance'));

-- ---------------------------------------------------------------------------------------------
create or replace function public.caller_can_manage_accounting_cutover(p_org_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  -- Portfolio-wide finance: a principal, or a manager/accountant with access to every property.
  select public.has_org_role(p_org_id, 'accountant')
     and exists (
       select 1 from public.organization_members m
       where m.org_id = p_org_id and m.user_id = auth.uid() and m.status = 'active'
         and m.role in ('principal', 'manager', 'accountant') and m.property_access_mode = 'all'
         and not coalesce(m.suspended_by_plan, false)
     );
$$;

create table public.accounting_cutovers (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete cascade,
  cutover_date date not null,
  label text not null check (char_length(btrim(label)) between 1 and 200),
  source_description text check (char_length(source_description) <= 500),
  source_reference text check (char_length(source_reference) <= 200),
  import_id uuid references public.rental_schedule_imports(id) on delete set null,
  status text not null default 'draft' check (status in ('draft', 'approved', 'posted', 'reversed', 'cancelled')),
  prepared_by uuid references auth.users(id) on delete set null,
  prepared_at timestamptz not null default now(),
  approved_by uuid references auth.users(id) on delete set null,
  approved_at timestamptz,
  approval_note text check (char_length(approval_note) <= 500),
  self_approved boolean,
  approved_lines_hash text,
  approved_preview jsonb,
  posted_by uuid references auth.users(id) on delete set null,
  posted_at timestamptz,
  reversed_by uuid references auth.users(id) on delete set null,
  reversed_at timestamptz,
  reversal_reason text check (char_length(reversal_reason) <= 500),
  cancelled_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (status <> 'approved' or (approved_at is not null and approved_lines_hash is not null)),
  check (status <> 'posted' or posted_at is not null),
  check (status <> 'reversed' or (reversed_at is not null and reversal_reason is not null))
);
create index accounting_cutovers_org_idx on public.accounting_cutovers (org_id, status);

create table public.accounting_cutover_lines (
  id uuid primary key default gen_random_uuid(),
  cutover_id uuid not null references public.accounting_cutovers(id) on delete cascade,
  org_id uuid not null references public.organizations(id) on delete cascade,
  line_no integer not null check (line_no > 0),
  kind text not null check (kind in ('tenant_debit', 'tenant_credit', 'deposit_held', 'unallocated_receipt', 'historical_receipt')),
  category text not null default 'rent' check (category in ('rent', 'utilities', 'other')),
  tenant_id uuid references public.tenants(id) on delete restrict,
  lease_id uuid references public.leases(id) on delete restrict,
  property_id uuid references public.properties(id) on delete restrict,
  amount numeric(12, 2) not null check (amount > 0),
  description text not null check (char_length(btrim(description)) between 1 and 300),
  source_reference text check (char_length(source_reference) <= 200),
  evidence_date date,
  status text not null default 'included' check (status in ('included', 'excluded')),
  exclusion_reason text check (char_length(exclusion_reason) <= 300),
  invoice_id uuid references public.invoices(id) on delete restrict,
  journal_entry_id uuid references public.journal_entries(id) on delete restrict,
  trust_ledger_id uuid references public.trust_ledgers(id) on delete restrict,
  credit_applied numeric(12, 2) not null default 0 check (credit_applied >= 0),
  created_at timestamptz not null default now(),
  unique (cutover_id, line_no),
  check (kind not in ('tenant_debit', 'tenant_credit', 'deposit_held') or (tenant_id is not null and lease_id is not null)),
  check (status <> 'excluded' or exclusion_reason is not null),
  check (credit_applied <= amount),
  check (kind = 'tenant_credit' or credit_applied = 0)
);
create index accounting_cutover_lines_cutover_idx on public.accounting_cutover_lines (cutover_id);
create index accounting_cutover_lines_tenant_idx on public.accounting_cutover_lines (tenant_id) where tenant_id is not null;
create index accounting_cutover_lines_lease_idx on public.accounting_cutover_lines (lease_id) where lease_id is not null;
create index accounting_cutover_lines_invoice_idx on public.accounting_cutover_lines (invoice_id) where invoice_id is not null;

alter table public.invoice_payments
  add column cutover_line_id uuid references public.accounting_cutover_lines(id) on delete restrict;
create index invoice_payments_cutover_line_idx on public.invoice_payments (cutover_line_id) where cutover_line_id is not null;

alter table public.accounting_cutovers enable row level security;
alter table public.accounting_cutover_lines enable row level security;
revoke all on public.accounting_cutovers from anon, authenticated;
revoke all on public.accounting_cutover_lines from anon, authenticated;
grant select on public.accounting_cutovers to authenticated;
grant select on public.accounting_cutover_lines to authenticated;
create policy accounting_cutovers_select on public.accounting_cutovers for select
  using (public.caller_can_manage_accounting_cutover(org_id));
create policy accounting_cutover_lines_select on public.accounting_cutover_lines for select
  using (public.caller_can_manage_accounting_cutover(org_id));

-- ---------------------------------------------------------------------------------------------
-- Guards: opening-balance invoices are created and voided only by the cutover functions, and a
-- credit application is reversed only by reverse_opening_credit_application (the generic reversal
-- would post Dr 1100 / Cr 1000 as if cash had been refunded). The flags are transaction-local GUCs
-- that only these definer functions set; PostgREST cannot set them.
create or replace function public.guard_opening_balance_invoices()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if tg_op = 'INSERT' then
    if new.source = 'opening_balance' and coalesce(current_setting('app.cutover_post', true), '') <> 'on' then
      raise exception 'opening_balance_locked: opening balances are created by posting an accounting cutover'
        using errcode = '42501';
    end if;
    return new;
  end if;
  if (old.source = 'opening_balance') <> (new.source = 'opening_balance') then
    raise exception 'opening_balance_locked: an invoice cannot become or stop being an opening balance' using errcode = '42501';
  end if;
  if old.source = 'opening_balance' and new.voided_at is distinct from old.voided_at
     and coalesce(current_setting('app.cutover_reversal', true), '') <> 'on' then
    raise exception 'opening_balance_locked: reverse the accounting cutover to correct an opening balance' using errcode = '42501';
  end if;
  return new;
end;
$$;
create trigger guard_opening_balance_invoices_trigger
  before insert or update on public.invoices
  for each row execute function public.guard_opening_balance_invoices();

create or replace function public.guard_opening_credit_payments()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if tg_op = 'INSERT' then
    if new.cutover_line_id is not null and coalesce(current_setting('app.cutover_credit', true), '') <> 'on' then
      raise exception 'opening_credit_locked: opening credits are applied from the cutover screen' using errcode = '42501';
    end if;
    return new;
  end if;
  if new.cutover_line_id is distinct from old.cutover_line_id then
    raise exception 'opening_credit_locked: a payment cannot become a credit application' using errcode = '42501';
  end if;
  if old.cutover_line_id is not null
     and (new.reversed_at, new.bank_transaction_id, new.cash_receipt_id, new.amount)
         is distinct from (old.reversed_at, old.bank_transaction_id, old.cash_receipt_id, old.amount)
     and coalesce(current_setting('app.cutover_credit', true), '') <> 'on' then
    raise exception 'opening_credit_locked: reverse a credit application from the cutover screen' using errcode = '42501';
  end if;
  return new;
end;
$$;
create trigger guard_opening_credit_payments_trigger
  before insert or update on public.invoice_payments
  for each row execute function public.guard_opening_credit_payments();

-- ---------------------------------------------------------------------------------------------
create or replace function public.ensure_cutover_accounts(p_org_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.chart_of_accounts (org_id, code, name, account_type, ledger_class, is_system)
  values
    (p_org_id, '2200', 'Tenant Credits and Prepayments', 'liability', 'business', true),
    (p_org_id, '2300', 'Unallocated Receipts (Suspense)', 'liability', 'business', true),
    (p_org_id, '3900', 'Opening Balance Equity', 'equity', 'business', true)
  on conflict (org_id, code) do nothing;
end;
$$;

create or replace function public.cutover_lines_hash(p_cutover_id uuid)
returns text
language sql
stable
security definer
set search_path = public
as $$
  select md5(coalesce(string_agg(concat_ws('|', l.id, l.line_no, l.kind, l.category, l.tenant_id, l.lease_id, l.property_id,
                                           l.amount, l.status, l.evidence_date), ',' order by l.line_no), ''))
  from public.accounting_cutover_lines l where l.cutover_id = p_cutover_id;
$$;

-- ---------------------------------------------------------------------------------------------
create or replace function public.create_accounting_cutover(
  p_org_id uuid,
  p_cutover_date date,
  p_label text,
  p_source_description text default null,
  p_source_reference text default null,
  p_import_id uuid default null
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_id uuid;
begin
  if not public.caller_can_manage_accounting_cutover(p_org_id) then
    raise exception 'insufficient_permission: only a principal, or a manager or accountant with access to every property, can prepare a cutover'
      using errcode = '42501';
  end if;
  if p_cutover_date is null or p_cutover_date > (now() at time zone 'Africa/Johannesburg')::date then
    raise exception 'invalid_field: the cutover date must be today or earlier' using errcode = '22023';
  end if;
  if nullif(btrim(coalesce(p_label, '')), '') is null then
    raise exception 'invalid_field: give the cutover a name' using errcode = '22023';
  end if;
  if p_import_id is not null and not exists (
    select 1 from public.rental_schedule_imports where id = p_import_id and org_id = p_org_id) then
    raise exception 'invalid_field: that import does not belong to this organisation' using errcode = '22023';
  end if;
  insert into public.accounting_cutovers (org_id, cutover_date, label, source_description, source_reference, import_id, prepared_by)
  values (p_org_id, p_cutover_date, btrim(p_label), nullif(btrim(coalesce(p_source_description, '')), ''),
          nullif(btrim(coalesce(p_source_reference, '')), ''), p_import_id, auth.uid())
  returning id into v_id;
  perform public.write_lifecycle_audit_event(p_org_id, 'user'::public.audit_actor_type, auth.uid(),
    'accounting_cutover.created', 'accounting_cutovers', v_id, jsonb_build_object('cutoverDate', p_cutover_date));
  return v_id;
end;
$$;

-- Replaces every line of a DRAFT cutover. p_lines: [{kind, category?, tenantId?, leaseId?, propertyId?,
-- amount, description, sourceReference?, evidenceDate?, status?, exclusionReason?}]
create or replace function public.set_accounting_cutover_lines(p_cutover_id uuid, p_lines jsonb)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_cut public.accounting_cutovers%rowtype;
  v_line jsonb;
  v_no integer := 0;
  v_kind text;
  v_tenant uuid;
  v_lease uuid;
  v_property uuid;
  v_amount numeric;
begin
  select * into v_cut from public.accounting_cutovers where id = p_cutover_id for update;
  if v_cut.id is null or not public.caller_can_manage_accounting_cutover(v_cut.org_id) then
    raise exception 'not_found: cutover not found' using errcode = 'P0002';
  end if;
  if v_cut.status <> 'draft' then
    raise exception 'cutover_not_draft: reopen the cutover before changing its lines' using errcode = '22023';
  end if;
  if jsonb_typeof(p_lines) <> 'array' or jsonb_array_length(p_lines) > 2000 then
    raise exception 'invalid_rows: send between 0 and 2000 lines' using errcode = '22023';
  end if;
  delete from public.accounting_cutover_lines where cutover_id = p_cutover_id;
  for v_line in select * from jsonb_array_elements(p_lines) loop
    v_no := v_no + 1;
    v_kind := v_line->>'kind';
    if v_kind is null or v_kind not in ('tenant_debit', 'tenant_credit', 'deposit_held', 'unallocated_receipt', 'historical_receipt') then
      raise exception 'invalid_rows: line % has an unknown kind', v_no using errcode = '22023';
    end if;
    v_tenant := public.try_uuid(v_line->>'tenantId');
    v_lease := public.try_uuid(v_line->>'leaseId');
    v_property := public.try_uuid(v_line->>'propertyId');
    begin
      v_amount := round((v_line->>'amount')::numeric, 2);
    exception when others then
      raise exception 'invalid_rows: line % has an invalid amount', v_no using errcode = '22023';
    end;
    if v_amount is null or v_amount <= 0 then
      raise exception 'invalid_rows: line % needs a positive amount (use a credit line for amounts in the tenant''s favour)', v_no
        using errcode = '22023';
    end if;
    if v_tenant is not null and not exists (select 1 from public.tenants where id = v_tenant and org_id = v_cut.org_id) then
      raise exception 'invalid_rows: line % names a tenant outside this organisation', v_no using errcode = '22023';
    end if;
    if v_lease is not null and not exists (select 1 from public.leases where id = v_lease and org_id = v_cut.org_id) then
      raise exception 'invalid_rows: line % names a lease outside this organisation', v_no using errcode = '22023';
    end if;
    if v_property is not null and not exists (select 1 from public.properties where id = v_property and org_id = v_cut.org_id) then
      raise exception 'invalid_rows: line % names a property outside this organisation', v_no using errcode = '22023';
    end if;
    if v_kind in ('tenant_debit', 'tenant_credit', 'deposit_held') and (v_tenant is null or v_lease is null) then
      raise exception 'invalid_rows: line % needs a tenant and their lease or rental agreement', v_no using errcode = '22023';
    end if;
    if v_lease is not null then
      v_property := coalesce(v_property, public.lease_property_id(v_lease));
    end if;
    insert into public.accounting_cutover_lines (
      cutover_id, org_id, line_no, kind, category, tenant_id, lease_id, property_id, amount, description,
      source_reference, evidence_date, status, exclusion_reason
    ) values (
      p_cutover_id, v_cut.org_id, v_no, v_kind, coalesce(nullif(v_line->>'category', ''), 'rent'), v_tenant, v_lease, v_property,
      v_amount, coalesce(nullif(btrim(v_line->>'description'), ''), 'Opening balance'),
      nullif(btrim(coalesce(v_line->>'sourceReference', '')), ''),
      nullif(v_line->>'evidenceDate', '')::date,
      coalesce(nullif(v_line->>'status', ''), 'included'),
      nullif(btrim(coalesce(v_line->>'exclusionReason', '')), '')
    );
  end loop;
  update public.accounting_cutovers set updated_at = now() where id = p_cutover_id;
  return v_no;
end;
$$;

-- ---------------------------------------------------------------------------------------------
create or replace function public.accounting_cutover_preview(p_cutover_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_cut public.accounting_cutovers%rowtype;
  v_today date := (now() at time zone 'Africa/Johannesburg')::date;
  v_issues jsonb := '[]'::jsonb;
  v_r record;
  v_debits numeric := 0;
  v_credits numeric := 0;
  v_deposits numeric := 0;
  v_unalloc numeric := 0;
  v_evidence numeric := 0;
  v_net numeric;
  v_ledger jsonb;
begin
  select * into v_cut from public.accounting_cutovers where id = p_cutover_id;
  if v_cut.id is null or not public.caller_can_manage_accounting_cutover(v_cut.org_id) then
    raise exception 'not_found: cutover not found' using errcode = 'P0002';
  end if;

  select coalesce(sum(amount) filter (where kind = 'tenant_debit'), 0),
         coalesce(sum(amount) filter (where kind = 'tenant_credit'), 0),
         coalesce(sum(amount) filter (where kind = 'deposit_held'), 0),
         coalesce(sum(amount) filter (where kind = 'unallocated_receipt'), 0),
         coalesce(sum(amount) filter (where kind = 'historical_receipt'), 0)
    into v_debits, v_credits, v_deposits, v_unalloc, v_evidence
  from public.accounting_cutover_lines where cutover_id = p_cutover_id and status = 'included';

  if v_cut.status in ('draft', 'approved') then
    if v_cut.cutover_date > v_today then
      v_issues := v_issues || jsonb_build_object('code', 'cutover_in_future', 'severity', 'blocking', 'line', null,
        'message', 'The cutover date is in the future.');
    end if;
    if exists (select 1 from public.accounting_periods ap where ap.org_id = v_cut.org_id and ap.status = 'closed'
               and v_cut.cutover_date between ap.period_start and ap.period_end) then
      v_issues := v_issues || jsonb_build_object('code', 'closed_period', 'severity', 'blocking', 'line', null,
        'message', 'The cutover date falls in a closed accounting period.');
    end if;
    if not exists (select 1 from public.accounting_cutover_lines where cutover_id = p_cutover_id and status = 'included'
                   and kind <> 'historical_receipt') then
      v_issues := v_issues || jsonb_build_object('code', 'nothing_to_post', 'severity', 'blocking', 'line', null,
        'message', 'No included line would post anything.');
    end if;
    for v_r in
      select l.*, le.status::text as lease_status, t.full_name
      from public.accounting_cutover_lines l
      left join public.leases le on le.id = l.lease_id
      left join public.tenants t on t.id = l.tenant_id
      where l.cutover_id = p_cutover_id and l.status = 'included'
      order by l.line_no
    loop
      if v_r.lease_id is not null and v_r.tenant_id is not null
         and not exists (select 1 from public.lease_tenants lt where lt.lease_id = v_r.lease_id and lt.tenant_id = v_r.tenant_id) then
        v_issues := v_issues || jsonb_build_object('code', 'lease_tenant_mismatch', 'severity', 'blocking', 'line', v_r.line_no,
          'message', format('%s is not a tenant on the chosen lease or agreement.', coalesce(v_r.full_name, 'The tenant')));
      end if;
      if v_r.lease_id is not null and v_r.lease_status = 'draft' then
        v_issues := v_issues || jsonb_build_object('code', 'lease_not_billable', 'severity', 'blocking', 'line', v_r.line_no,
          'message', 'The chosen lease is still a draft.');
      end if;
      if v_r.kind in ('tenant_debit', 'tenant_credit') and (
        exists (select 1 from public.invoices i
                where i.tenant_id = v_r.tenant_id and i.voided_at is null and i.source <> 'opening_balance'
                  and i.period <= v_cut.cutover_date)
        or exists (select 1 from public.rent_schedules rs join public.lease_tenants lt on lt.lease_id = rs.lease_id
                   where lt.tenant_id = v_r.tenant_id and rs.due_date <= v_cut.cutover_date)) then
        v_issues := v_issues || jsonb_build_object('code', 'tenant_has_history', 'severity', 'blocking', 'line', v_r.line_no,
          'message', format('%s already has rent or invoices tracked in Proplyst on or before the cutover date; an opening balance would count them twice.',
                            coalesce(v_r.full_name, 'This tenant')));
      end if;
      if v_r.kind <> 'historical_receipt' and v_r.tenant_id is not null and exists (
        select 1 from public.accounting_cutover_lines o
        join public.accounting_cutovers oc on oc.id = o.cutover_id
        where o.cutover_id <> p_cutover_id and oc.org_id = v_cut.org_id and oc.status in ('approved', 'posted')
          and o.status = 'included' and o.tenant_id = v_r.tenant_id and o.kind = v_r.kind and o.category = v_r.category) then
        v_issues := v_issues || jsonb_build_object('code', 'already_in_other_cutover', 'severity', 'blocking', 'line', v_r.line_no,
          'message', 'Another approved or posted cutover already carries this balance for this tenant.');
      end if;
      if v_r.kind = 'deposit_held' and exists (
        select 1 from public.trust_ledgers tl where tl.lease_id = v_r.lease_id
          and (tl.current_balance > 0 or exists (select 1 from public.trust_ledger_entries e where e.trust_ledger_id = tl.id
                                                 and e.entry_type not in ('opening_balance', 'opening_reversal')))) then
        v_issues := v_issues || jsonb_build_object('code', 'deposit_already_recorded', 'severity', 'blocking', 'line', v_r.line_no,
          'message', 'A deposit is already recorded for this lease.');
      end if;
      if v_r.kind = 'deposit_held' and exists (
        select 1 from public.accounting_cutover_lines o where o.cutover_id = p_cutover_id and o.status = 'included'
          and o.kind = 'deposit_held' and o.lease_id = v_r.lease_id and o.line_no < v_r.line_no) then
        v_issues := v_issues || jsonb_build_object('code', 'duplicate_deposit', 'severity', 'blocking', 'line', v_r.line_no,
          'message', 'This lease already has a deposit line in this cutover.');
      end if;
      if v_r.kind in ('tenant_debit', 'tenant_credit') and exists (
        select 1 from public.accounting_cutover_lines o where o.cutover_id = p_cutover_id and o.status = 'included'
          and o.kind = v_r.kind and o.category = v_r.category and o.tenant_id = v_r.tenant_id and o.line_no < v_r.line_no) then
        v_issues := v_issues || jsonb_build_object('code', 'repeated_tenant_line', 'severity', 'warning', 'line', v_r.line_no,
          'message', 'The same tenant has another line of this kind and category; check it is not a duplicate.');
      end if;
      if v_r.kind = 'tenant_credit' and exists (
        select 1 from public.accounting_cutover_lines o where o.cutover_id = p_cutover_id and o.status = 'included'
          and o.kind = 'tenant_debit' and o.tenant_id = v_r.tenant_id) then
        v_issues := v_issues || jsonb_build_object('code', 'debit_and_credit', 'severity', 'warning', 'line', v_r.line_no,
          'message', 'This tenant has both an amount owed and a credit; confirm both are real rather than netting them.');
      end if;
    end loop;
  end if;
  if v_evidence > 0 then
    v_issues := v_issues || jsonb_build_object('code', 'evidence_only', 'severity', 'info', 'line', null,
      'message', 'Historical receipts are kept as evidence for the reconciliation and are never posted.');
  end if;

  v_net := v_debits - v_credits - v_unalloc;
  v_ledger := jsonb_build_array(
    jsonb_build_object('code', '1100', 'name', 'Accounts Receivable', 'debit', v_debits, 'credit', 0),
    jsonb_build_object('code', '2200', 'name', 'Tenant Credits and Prepayments', 'debit', 0, 'credit', v_credits),
    jsonb_build_object('code', '2300', 'name', 'Unallocated Receipts (Suspense)', 'debit', 0, 'credit', v_unalloc),
    jsonb_build_object('code', '1010', 'name', 'Trust Bank Account (deposits held)', 'debit', v_deposits, 'credit', 0),
    jsonb_build_object('code', '2100', 'name', 'Tenant Deposits Held', 'debit', 0, 'credit', v_deposits),
    jsonb_build_object('code', '3900', 'name', 'Opening Balance Equity',
                       'debit', case when v_net < 0 then -v_net else 0 end, 'credit', case when v_net > 0 then v_net else 0 end)
  );

  return jsonb_build_object(
    'cutoverId', v_cut.id,
    'status', v_cut.status,
    'cutoverDate', v_cut.cutover_date,
    'totals', jsonb_build_object(
      'openingReceivables', v_debits, 'openingCredits', v_credits, 'depositsHeld', v_deposits,
      'unallocatedReceipts', v_unalloc, 'historicalReceiptsEvidence', v_evidence,
      'netToOpeningBalanceEquity', v_net),
    'counts', (select jsonb_build_object(
        'included', count(*) filter (where status = 'included'),
        'excluded', count(*) filter (where status = 'excluded'),
        'excludedAmount', coalesce(sum(amount) filter (where status = 'excluded'), 0))
      from public.accounting_cutover_lines where cutover_id = p_cutover_id),
    'excluded', (select coalesce(jsonb_agg(jsonb_build_object('line', line_no, 'kind', kind, 'amount', amount, 'reason', exclusion_reason)
                                           order by line_no), '[]'::jsonb)
                 from public.accounting_cutover_lines where cutover_id = p_cutover_id and status = 'excluded'),
    'ledger', v_ledger,
    'issues', v_issues,
    'blocking', (select count(*) from jsonb_array_elements(v_issues) e where e->>'severity' = 'blocking'),
    'approval', jsonb_build_object(
      'preparedBy', v_cut.prepared_by, 'preparedAt', v_cut.prepared_at,
      'approvedBy', v_cut.approved_by, 'approvedAt', v_cut.approved_at, 'selfApproved', v_cut.self_approved,
      'postedAt', v_cut.posted_at, 'reversedAt', v_cut.reversed_at,
      'linesChangedSinceApproval', v_cut.approved_lines_hash is not null
                                    and v_cut.approved_lines_hash <> public.cutover_lines_hash(p_cutover_id))
  );
end;
$$;

-- ---------------------------------------------------------------------------------------------
create or replace function public.approve_accounting_cutover(p_cutover_id uuid, p_note text default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_cut public.accounting_cutovers%rowtype;
  v_preview jsonb;
  v_is_principal boolean;
begin
  select * into v_cut from public.accounting_cutovers where id = p_cutover_id for update;
  if v_cut.id is null or not public.caller_can_manage_accounting_cutover(v_cut.org_id) then
    raise exception 'not_found: cutover not found' using errcode = 'P0002';
  end if;
  if v_cut.status <> 'draft' then
    raise exception 'cutover_not_draft: only a draft cutover can be approved' using errcode = '22023';
  end if;
  v_is_principal := public.has_org_role(v_cut.org_id, 'principal');
  if v_cut.prepared_by = auth.uid() and not v_is_principal then
    raise exception 'insufficient_permission: someone other than the preparer (or the principal) must approve this cutover'
      using errcode = '42501';
  end if;
  v_preview := public.accounting_cutover_preview(p_cutover_id);
  if (v_preview->>'blocking')::int > 0 then
    raise exception 'cutover_blocked: resolve the blocking findings before approving' using errcode = '22023';
  end if;
  update public.accounting_cutovers
    set status = 'approved', approved_by = auth.uid(), approved_at = now(),
        approval_note = nullif(btrim(coalesce(p_note, '')), ''), self_approved = (prepared_by = auth.uid()),
        approved_lines_hash = public.cutover_lines_hash(p_cutover_id), approved_preview = v_preview, updated_at = now()
    where id = p_cutover_id;
  perform public.write_lifecycle_audit_event(v_cut.org_id, 'user'::public.audit_actor_type, auth.uid(),
    'accounting_cutover.approved', 'accounting_cutovers', p_cutover_id,
    jsonb_build_object('selfApproved', v_cut.prepared_by = auth.uid()));
  return v_preview;
end;
$$;

create or replace function public.reopen_accounting_cutover(p_cutover_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_cut public.accounting_cutovers%rowtype;
begin
  select * into v_cut from public.accounting_cutovers where id = p_cutover_id for update;
  if v_cut.id is null or not public.caller_can_manage_accounting_cutover(v_cut.org_id) then
    raise exception 'not_found: cutover not found' using errcode = 'P0002';
  end if;
  if v_cut.status <> 'approved' then
    raise exception 'cutover_not_draft: only an approved, unposted cutover can be reopened' using errcode = '22023';
  end if;
  update public.accounting_cutovers
    set status = 'draft', approved_by = null, approved_at = null, approval_note = null, self_approved = null,
        approved_lines_hash = null, approved_preview = null, updated_at = now()
    where id = p_cutover_id;
end;
$$;

create or replace function public.cancel_accounting_cutover(p_cutover_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_cut public.accounting_cutovers%rowtype;
begin
  select * into v_cut from public.accounting_cutovers where id = p_cutover_id for update;
  if v_cut.id is null or not public.caller_can_manage_accounting_cutover(v_cut.org_id) then
    raise exception 'not_found: cutover not found' using errcode = 'P0002';
  end if;
  if v_cut.status not in ('draft', 'approved') then
    raise exception 'cutover_not_draft: a posted cutover is corrected by reversing it' using errcode = '22023';
  end if;
  update public.accounting_cutovers set status = 'cancelled', cancelled_at = now(), updated_at = now() where id = p_cutover_id;
end;
$$;

-- ---------------------------------------------------------------------------------------------
create or replace function public.post_accounting_cutover(p_cutover_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_cut public.accounting_cutovers%rowtype;
  v_preview jsonb;
  v_line record;
  v_acc jsonb;
  v_invoice uuid;
  v_journal uuid;
  v_ledger uuid;
  v_org public.organizations%rowtype;
  v_snapshot jsonb;
  v_desc text;
  v_counts jsonb := jsonb_build_object('invoices', 0, 'credits', 0, 'deposits', 0, 'unallocated', 0, 'evidenceOnly', 0);
begin
  select * into v_cut from public.accounting_cutovers where id = p_cutover_id for update;
  if v_cut.id is null or not public.caller_can_manage_accounting_cutover(v_cut.org_id) then
    raise exception 'not_found: cutover not found' using errcode = 'P0002';
  end if;
  if v_cut.status <> 'approved' then
    raise exception 'cutover_not_approved: only an approved cutover can be posted' using errcode = '22023';
  end if;
  if v_cut.approved_lines_hash <> public.cutover_lines_hash(p_cutover_id) then
    raise exception 'cutover_changed: the lines changed after approval; reopen and approve again' using errcode = '22023';
  end if;
  -- Serialise postings per organisation, then re-check every finding (another cutover or invoice may
  -- have appeared since approval).
  perform pg_advisory_xact_lock(hashtextextended('accounting_cutover:' || v_cut.org_id::text, 0));
  v_preview := public.accounting_cutover_preview(p_cutover_id);
  if (v_preview->>'blocking')::int > 0 then
    raise exception 'cutover_blocked: a blocking finding appeared after approval; reopen the cutover' using errcode = '22023';
  end if;

  perform public.ensure_cutover_accounts(v_cut.org_id);
  select jsonb_object_agg(code, id) into v_acc from public.chart_of_accounts
    where org_id = v_cut.org_id and code in ('1010', '1100', '2100', '2200', '2300', '3900');
  select * into v_org from public.organizations where id = v_cut.org_id;
  v_snapshot := jsonb_build_object(
    'orgDisplayName', coalesce(v_org.trading_name, v_org.legal_name), 'orgAddress', v_org.invoice_address,
    'cipcRegNo', v_org.cipc_reg_no, 'vatNo', v_org.vat_no, 'contactName', v_org.support_contact_name,
    'contactPhone', v_org.support_phone, 'contactEmail', v_org.support_email,
    'paymentInstructions', v_org.invoice_payment_instructions, 'footer', v_org.invoice_footer);
  perform set_config('app.cutover_post', 'on', true);

  for v_line in
    select * from public.accounting_cutover_lines where cutover_id = p_cutover_id and status = 'included' order by line_no for update
  loop
    v_desc := format('%s (cutover %s)', v_line.description, to_char(v_cut.cutover_date, 'YYYY-MM-DD'));
    v_invoice := null;
    v_ledger := null;
    if v_line.kind = 'tenant_debit' then
      insert into public.invoices (org_id, lease_id, tenant_id, period, amount, status, source, description, reference, notes, created_by_user_id)
      values (v_cut.org_id, v_line.lease_id, v_line.tenant_id, v_cut.cutover_date, v_line.amount, 'draft', 'opening_balance',
              left(v_desc, 500), left(v_line.source_reference, 100),
              format('Opening balance brought forward at %s from: %s', v_cut.cutover_date, coalesce(v_cut.source_description, v_cut.label)),
              auth.uid())
      returning id into v_invoice;
      insert into public.invoice_line_items (invoice_id, description, quantity, unit_price, amount, sort_order)
      values (v_invoice, left(v_desc, 500), 1, v_line.amount, v_line.amount, 0);
      update public.invoices set status = 'issued', issued_at = now(), presentation_snapshot = v_snapshot where id = v_invoice;
      v_journal := public.post_journal_entry(v_cut.org_id, v_cut.cutover_date, left(v_desc, 500), 'adjustment', v_line.id,
        jsonb_build_array(
          jsonb_build_object('account_id', v_acc->>'1100', 'debit', v_line.amount, 'property_id', v_line.property_id, 'tenant_id', v_line.tenant_id),
          jsonb_build_object('account_id', v_acc->>'3900', 'credit', v_line.amount, 'property_id', v_line.property_id, 'tenant_id', v_line.tenant_id)));
      v_counts := jsonb_set(v_counts, '{invoices}', to_jsonb((v_counts->>'invoices')::int + 1));
    elsif v_line.kind = 'tenant_credit' then
      v_journal := public.post_journal_entry(v_cut.org_id, v_cut.cutover_date, left(v_desc, 500), 'adjustment', v_line.id,
        jsonb_build_array(
          jsonb_build_object('account_id', v_acc->>'3900', 'debit', v_line.amount, 'property_id', v_line.property_id, 'tenant_id', v_line.tenant_id),
          jsonb_build_object('account_id', v_acc->>'2200', 'credit', v_line.amount, 'property_id', v_line.property_id, 'tenant_id', v_line.tenant_id)));
      v_counts := jsonb_set(v_counts, '{credits}', to_jsonb((v_counts->>'credits')::int + 1));
    elsif v_line.kind = 'deposit_held' then
      v_journal := public.post_journal_entry(v_cut.org_id, v_cut.cutover_date, left(v_desc, 500), 'adjustment', v_line.id,
        jsonb_build_array(
          jsonb_build_object('account_id', v_acc->>'1010', 'debit', v_line.amount, 'property_id', v_line.property_id, 'tenant_id', v_line.tenant_id),
          jsonb_build_object('account_id', v_acc->>'2100', 'credit', v_line.amount, 'property_id', v_line.property_id, 'tenant_id', v_line.tenant_id)));
      select id into v_ledger from public.trust_ledgers where lease_id = v_line.lease_id for update;
      if v_ledger is null then
        insert into public.trust_ledgers (org_id, tenant_id, lease_id, opening_balance, current_balance, interest_rate_pct)
        values (v_cut.org_id, v_line.tenant_id, v_line.lease_id, v_line.amount, v_line.amount, coalesce(v_org.deposit_interest_pct, 0))
        returning id into v_ledger;
      else
        -- Only a ledger emptied by a reversed cutover can be reused (the preview blocks anything else).
        update public.trust_ledgers set opening_balance = v_line.amount, current_balance = v_line.amount, updated_at = now()
          where id = v_ledger;
      end if;
      insert into public.trust_ledger_entries (trust_ledger_id, journal_entry_id, entry_type, amount)
      values (v_ledger, v_journal, 'opening_balance', v_line.amount);
      update public.leases set deposit_amount = v_line.amount where id = v_line.lease_id and deposit_amount = 0;
      v_counts := jsonb_set(v_counts, '{deposits}', to_jsonb((v_counts->>'deposits')::int + 1));
    elsif v_line.kind = 'unallocated_receipt' then
      v_journal := public.post_journal_entry(v_cut.org_id, v_cut.cutover_date, left(v_desc, 500), 'adjustment', v_line.id,
        jsonb_build_array(
          jsonb_build_object('account_id', v_acc->>'3900', 'debit', v_line.amount, 'property_id', v_line.property_id),
          jsonb_build_object('account_id', v_acc->>'2300', 'credit', v_line.amount, 'property_id', v_line.property_id)));
      v_counts := jsonb_set(v_counts, '{unallocated}', to_jsonb((v_counts->>'unallocated')::int + 1));
    else
      v_journal := null; -- historical_receipt: evidence only
      v_counts := jsonb_set(v_counts, '{evidenceOnly}', to_jsonb((v_counts->>'evidenceOnly')::int + 1));
    end if;
    update public.accounting_cutover_lines
      set invoice_id = v_invoice, journal_entry_id = v_journal, trust_ledger_id = v_ledger
      where id = v_line.id;
  end loop;
  perform set_config('app.cutover_post', '', true);

  update public.accounting_cutovers set status = 'posted', posted_by = auth.uid(), posted_at = now(), updated_at = now()
    where id = p_cutover_id;
  perform public.write_lifecycle_audit_event(v_cut.org_id, 'user'::public.audit_actor_type, auth.uid(),
    'accounting_cutover.posted', 'accounting_cutovers', p_cutover_id, v_counts);
  return v_counts;
end;
$$;

-- ---------------------------------------------------------------------------------------------
create or replace function public.reverse_accounting_cutover(p_cutover_id uuid, p_reason text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_cut public.accounting_cutovers%rowtype;
  v_line record;
  v_reason text := nullif(btrim(coalesce(p_reason, '')), '');
  v_today date := (now() at time zone 'Africa/Johannesburg')::date;
  v_rev uuid;
  v_count integer := 0;
begin
  select * into v_cut from public.accounting_cutovers where id = p_cutover_id for update;
  if v_cut.id is null or not public.caller_can_manage_accounting_cutover(v_cut.org_id) then
    raise exception 'not_found: cutover not found' using errcode = 'P0002';
  end if;
  if v_cut.status <> 'posted' then
    raise exception 'cutover_not_posted: only a posted cutover can be reversed' using errcode = '22023';
  end if;
  if v_reason is null or char_length(v_reason) > 500 then
    raise exception 'invalid_field: give a reason for the reversal (up to 500 characters)' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('accounting_cutover:' || v_cut.org_id::text, 0));

  -- Refuse before changing anything if any amount has been used since posting.
  if exists (select 1 from public.accounting_cutover_lines l join public.invoice_payments p on p.invoice_id = l.invoice_id
             where l.cutover_id = p_cutover_id and p.reversed_at is null) then
    raise exception 'cutover_in_use: payments were recorded against its opening invoices; reverse those payments first'
      using errcode = '22023';
  end if;
  if exists (select 1 from public.accounting_cutover_lines where cutover_id = p_cutover_id and credit_applied > 0) then
    raise exception 'cutover_in_use: some opening credits were applied to invoices; reverse those applications first'
      using errcode = '22023';
  end if;
  if exists (select 1 from public.accounting_cutover_lines l join public.trust_ledgers tl on tl.id = l.trust_ledger_id
             where l.cutover_id = p_cutover_id
               and (tl.current_balance <> l.amount
                    or exists (select 1 from public.trust_ledger_entries e where e.trust_ledger_id = tl.id
                               and e.entry_type not in ('opening_balance', 'opening_reversal')))) then
    raise exception 'cutover_in_use: a deposit from this cutover has since been released, deducted or earned interest'
      using errcode = '22023';
  end if;

  perform set_config('app.cutover_reversal', 'on', true);
  for v_line in
    select * from public.accounting_cutover_lines where cutover_id = p_cutover_id and journal_entry_id is not null order by line_no for update
  loop
    v_rev := public.reverse_journal_entry(v_line.journal_entry_id, v_today, 'Cutover reversed: ' || v_reason);
    if v_line.invoice_id is not null then
      update public.invoices
        set voided_at = now(), voided_by_user_id = auth.uid(), void_reason = left('Cutover reversed: ' || v_reason, 500)
        where id = v_line.invoice_id and voided_at is null;
    end if;
    if v_line.trust_ledger_id is not null then
      insert into public.trust_ledger_entries (trust_ledger_id, journal_entry_id, entry_type, amount)
      values (v_line.trust_ledger_id, v_rev, 'opening_reversal', v_line.amount);
      update public.trust_ledgers set current_balance = 0, updated_at = now() where id = v_line.trust_ledger_id;
    end if;
    v_count := v_count + 1;
  end loop;
  perform set_config('app.cutover_reversal', '', true);

  update public.accounting_cutovers
    set status = 'reversed', reversed_by = auth.uid(), reversed_at = now(), reversal_reason = v_reason, updated_at = now()
    where id = p_cutover_id;
  perform public.write_lifecycle_audit_event(v_cut.org_id, 'user'::public.audit_actor_type, auth.uid(),
    'accounting_cutover.reversed', 'accounting_cutovers', p_cutover_id, jsonb_build_object('linesReversed', v_count));
  return jsonb_build_object('linesReversed', v_count);
end;
$$;

-- ---------------------------------------------------------------------------------------------
create or replace function public.apply_opening_credit(
  p_line_id uuid,
  p_invoice_id uuid,
  p_amount numeric,
  p_applied_on date default null
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_line public.accounting_cutover_lines%rowtype;
  v_cut public.accounting_cutovers%rowtype;
  v_inv public.invoices%rowtype;
  v_paid numeric;
  v_amount numeric := round(coalesce(p_amount, 0), 2);
  v_date date := coalesce(p_applied_on, (now() at time zone 'Africa/Johannesburg')::date);
  v_payment uuid;
  v_property uuid;
  v_acc jsonb;
  v_schedule uuid;
begin
  select * into v_line from public.accounting_cutover_lines where id = p_line_id for update;
  if v_line.id is null then
    raise exception 'not_found: credit not found' using errcode = 'P0002';
  end if;
  select * into v_inv from public.invoices where id = p_invoice_id for update;
  if v_inv.id is null or v_inv.org_id <> v_line.org_id then
    raise exception 'not_found: invoice not found' using errcode = 'P0002';
  end if;
  if not public.has_org_role(v_line.org_id, 'accountant') or not public.has_lease_finance_write(v_inv.lease_id)
     or not public.has_lease_finance_write(v_line.lease_id) then
    raise exception 'insufficient_permission: you cannot apply this credit' using errcode = '42501';
  end if;
  select * into v_cut from public.accounting_cutovers where id = v_line.cutover_id;
  if v_line.kind <> 'tenant_credit' or v_cut.status <> 'posted' or v_line.journal_entry_id is null then
    raise exception 'invalid_field: only a posted opening credit can be applied' using errcode = '22023';
  end if;
  if v_inv.tenant_id <> v_line.tenant_id then
    raise exception 'invalid_field: the credit belongs to another tenant' using errcode = '22023';
  end if;
  if v_inv.voided_at is not null or v_inv.status <> 'issued' then
    raise exception 'invalid_field: apply credits only to issued invoices' using errcode = '22023';
  end if;
  select coalesce(sum(amount), 0) into v_paid from public.invoice_payments where invoice_id = p_invoice_id and reversed_at is null;
  if v_amount <= 0 or v_amount > v_line.amount - v_line.credit_applied or v_amount > v_inv.amount - v_paid then
    raise exception 'invalid_field: the amount must be positive and no more than the remaining credit and the amount still owed'
      using errcode = '22023';
  end if;

  perform set_config('app.cutover_credit', 'on', true);
  insert into public.invoice_payments (invoice_id, org_id, tenant_id, amount, paid_at, method, reference, notes, recorded_by, cutover_line_id)
  values (p_invoice_id, v_inv.org_id, v_inv.tenant_id, v_amount, v_date, 'other', 'Opening credit',
          format('Opening credit from cutover %s applied (not a cash receipt)', v_cut.cutover_date), auth.uid(), p_line_id)
  returning id into v_payment;
  perform set_config('app.cutover_credit', '', true);

  v_property := public.lease_property_id(v_inv.lease_id);
  select jsonb_object_agg(code, id) into v_acc from public.chart_of_accounts where org_id = v_inv.org_id and code in ('1100', '2200');
  perform public.post_journal_entry(v_inv.org_id, v_date, 'Opening credit applied', 'adjustment', v_payment,
    jsonb_build_array(
      jsonb_build_object('account_id', v_acc->>'2200', 'debit', v_amount, 'property_id', v_property, 'tenant_id', v_inv.tenant_id),
      jsonb_build_object('account_id', v_acc->>'1100', 'credit', v_amount, 'property_id', v_property, 'tenant_id', v_inv.tenant_id)));
  update public.accounting_cutover_lines set credit_applied = credit_applied + v_amount where id = p_line_id;
  if v_inv.source = 'rent_schedule' then
    select id into v_schedule from public.rent_schedules where lease_id = v_inv.lease_id and due_date = v_inv.period;
    if v_schedule is not null then
      perform public.recompute_rent_schedule_status(v_schedule);
    end if;
  end if;
  return v_payment;
end;
$$;

create or replace function public.reverse_opening_credit_application(p_payment_id uuid, p_reason text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_pay public.invoice_payments%rowtype;
  v_inv public.invoices%rowtype;
  v_reason text := nullif(btrim(coalesce(p_reason, '')), '');
  v_acc jsonb;
  v_property uuid;
  v_schedule uuid;
begin
  select * into v_pay from public.invoice_payments where id = p_payment_id for update;
  if v_pay.id is null or v_pay.cutover_line_id is null then
    raise exception 'not_found: credit application not found' using errcode = 'P0002';
  end if;
  select * into v_inv from public.invoices where id = v_pay.invoice_id;
  if not public.has_org_role(v_pay.org_id, 'accountant') or not public.has_lease_finance_write(v_inv.lease_id) then
    raise exception 'insufficient_permission: you cannot reverse this credit application' using errcode = '42501';
  end if;
  if v_pay.reversed_at is not null then
    raise exception 'invalid_field: already reversed' using errcode = '22023';
  end if;
  if v_reason is null then
    raise exception 'invalid_field: give a reason' using errcode = '22023';
  end if;
  perform 1 from public.accounting_cutover_lines where id = v_pay.cutover_line_id for update;
  perform set_config('app.cutover_credit', 'on', true);
  update public.invoice_payments set reversed_at = now(), reversed_by_user_id = auth.uid(), reversal_reason = left(v_reason, 500)
    where id = p_payment_id;
  perform set_config('app.cutover_credit', '', true);
  v_property := public.lease_property_id(v_inv.lease_id);
  select jsonb_object_agg(code, id) into v_acc from public.chart_of_accounts where org_id = v_pay.org_id and code in ('1100', '2200');
  perform public.post_journal_entry(v_pay.org_id, (now() at time zone 'Africa/Johannesburg')::date, 'Opening credit application reversed',
    'adjustment', p_payment_id,
    jsonb_build_array(
      jsonb_build_object('account_id', v_acc->>'1100', 'debit', v_pay.amount, 'property_id', v_property, 'tenant_id', v_pay.tenant_id),
      jsonb_build_object('account_id', v_acc->>'2200', 'credit', v_pay.amount, 'property_id', v_property, 'tenant_id', v_pay.tenant_id)));
  update public.accounting_cutover_lines set credit_applied = credit_applied - v_pay.amount where id = v_pay.cutover_line_id;
  if v_inv.source = 'rent_schedule' then
    select id into v_schedule from public.rent_schedules where lease_id = v_inv.lease_id and due_date = v_inv.period;
    if v_schedule is not null then
      perform public.recompute_rent_schedule_status(v_schedule);
    end if;
  end if;
end;
$$;

-- ---------------------------------------------------------------------------------------------
revoke all on function public.caller_can_manage_accounting_cutover(uuid) from public, anon;
revoke all on function public.ensure_cutover_accounts(uuid) from public, anon, authenticated;
revoke all on function public.cutover_lines_hash(uuid) from public, anon, authenticated;
revoke all on function public.guard_opening_balance_invoices() from public, anon, authenticated;
revoke all on function public.guard_opening_credit_payments() from public, anon, authenticated;
revoke all on function public.create_accounting_cutover(uuid, date, text, text, text, uuid) from public, anon;
revoke all on function public.set_accounting_cutover_lines(uuid, jsonb) from public, anon;
revoke all on function public.accounting_cutover_preview(uuid) from public, anon;
revoke all on function public.approve_accounting_cutover(uuid, text) from public, anon;
revoke all on function public.reopen_accounting_cutover(uuid) from public, anon;
revoke all on function public.cancel_accounting_cutover(uuid) from public, anon;
revoke all on function public.post_accounting_cutover(uuid) from public, anon;
revoke all on function public.reverse_accounting_cutover(uuid, text) from public, anon;
revoke all on function public.apply_opening_credit(uuid, uuid, numeric, date) from public, anon;
revoke all on function public.reverse_opening_credit_application(uuid, text) from public, anon;
grant execute on function public.caller_can_manage_accounting_cutover(uuid) to authenticated;
grant execute on function public.create_accounting_cutover(uuid, date, text, text, text, uuid) to authenticated;
grant execute on function public.set_accounting_cutover_lines(uuid, jsonb) to authenticated;
grant execute on function public.accounting_cutover_preview(uuid) to authenticated;
grant execute on function public.approve_accounting_cutover(uuid, text) to authenticated;
grant execute on function public.reopen_accounting_cutover(uuid) to authenticated;
grant execute on function public.cancel_accounting_cutover(uuid) to authenticated;
grant execute on function public.post_accounting_cutover(uuid) to authenticated;
grant execute on function public.reverse_accounting_cutover(uuid, text) to authenticated;
grant execute on function public.apply_opening_credit(uuid, uuid, numeric, date) to authenticated;
grant execute on function public.reverse_opening_credit_application(uuid, text) to authenticated;
