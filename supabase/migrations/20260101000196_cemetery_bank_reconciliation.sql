-- Cemetery bank reconciliation: bank-statement imports (FNB CSV / OFX parsed by the app), de-duplicated transactions,
-- reference-based match suggestions, and staff-confirmed matching that records the ledger payment with the statement
-- line as its evidence (docs/cemetery-v2/BANK_RECONCILIATION.md).
--
-- Design rules:
--   * No bank credentials and no bank API: staff export the statement from online banking and upload the file.
--   * A file can be imported once (sha256 per organisation); a transaction once per account (fingerprint).
--   * Suggestions only: the system proposes a holder / invoice from the payer's reference (invoice number, sale number
--     or grave reference). A payment is created ONLY when an accountant+ confirms the match, and it is recorded with
--     evidence_type 'bank_statement_line' and a link to the transaction. One bank line can back at most one payment.
--   * Debits (money out) are never matched to customer payments; they can be ignored with a reason.
--
-- Additive only. Rollback: supabase/rollback/20260101000196_down.sql.

create table public.cemetery_bank_accounts (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete restrict,
  label text not null check (length(btrim(label)) between 1 and 120),
  bank text not null default 'fnb' check (bank in ('fnb', 'absa', 'standard_bank', 'nedbank', 'capitec', 'other')),
  account_last4 text check (account_last4 is null or account_last4 ~ '^[0-9]{4}$'),
  active boolean not null default true,
  created_at timestamptz not null default now(),
  unique (id, org_id),
  unique (org_id, label)
);

create table public.cemetery_bank_imports (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete restrict,
  bank_account_id uuid not null,
  file_sha256 text not null check (file_sha256 ~ '^[0-9a-f]{64}$'),
  file_name text not null check (length(file_name) between 1 and 255),
  format text not null check (format in ('fnb_csv', 'generic_csv', 'ofx')),
  rows_total integer not null default 0,
  rows_new integer not null default 0,
  period_from date,
  period_to date,
  imported_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  unique (id, org_id),
  unique (org_id, file_sha256),
  foreign key (bank_account_id, org_id) references public.cemetery_bank_accounts(id, org_id) on delete restrict
);

create table public.cemetery_bank_transactions (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete restrict,
  bank_account_id uuid not null,
  import_id uuid not null,
  tx_date date not null,
  amount numeric(14, 2) not null check (amount <> 0),
  description text not null default '' check (length(description) <= 500),
  reference text not null default '' check (length(reference) <= 200),
  balance numeric(14, 2),
  fingerprint text not null check (length(fingerprint) between 16 and 128),
  status text not null default 'unmatched' check (status in ('unmatched', 'matched', 'ignored')),
  suggested_purchaser_id uuid,
  suggested_invoice_id uuid,
  suggestion_rule text,
  matched_payment_id uuid,
  ignored_reason text check (ignored_reason is null or length(ignored_reason) <= 500),
  decided_by uuid references auth.users(id) on delete set null,
  decided_at timestamptz,
  created_at timestamptz not null default now(),
  unique (id, org_id),
  unique (bank_account_id, fingerprint),
  foreign key (bank_account_id, org_id) references public.cemetery_bank_accounts(id, org_id) on delete restrict,
  foreign key (import_id, org_id) references public.cemetery_bank_imports(id, org_id) on delete restrict,
  foreign key (suggested_purchaser_id, org_id) references public.cemetery_purchasers(id, org_id) on delete restrict,
  foreign key (suggested_invoice_id, org_id) references public.cemetery_invoices(id, org_id) on delete restrict,
  foreign key (matched_payment_id, org_id) references public.cemetery_ledger_payments(id, org_id) on delete restrict,
  check ((status = 'matched') = (matched_payment_id is not null)),
  check ((status = 'ignored') = (ignored_reason is not null))
);

create index cemetery_bank_tx_status_idx on public.cemetery_bank_transactions (org_id, status, tx_date);

alter table public.cemetery_ledger_payments
  add constraint cemetery_ledger_payments_bank_tx_fk foreign key (bank_transaction_id, org_id)
    references public.cemetery_bank_transactions(id, org_id) on delete restrict;
create unique index cemetery_ledger_payments_one_per_bank_tx
  on public.cemetery_ledger_payments (bank_transaction_id) where bank_transaction_id is not null;

-- A payment that cites a bank statement line must be linked to an imported credit of the same amount and holder org;
-- a proof of payment must name an uploaded, not-superseded proof-of-payment document of the organisation.
create or replace function public.cemetery_ledger_payment_evidence_guard()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  -- Bank evidence only through cemetery_confirm_bank_match (which names the line being confirmed), for an unmatched
  -- imported credit of the same amount.
  if new.evidence_type = 'bank_statement_line' and (
       new.bank_transaction_id is null
       or coalesce(current_setting('cemetery.bank_confirm', true), '') <> new.bank_transaction_id::text
       or not exists (select 1 from public.cemetery_bank_transactions t
                       where t.id = new.bank_transaction_id and t.org_id = new.org_id and t.amount = new.amount
                         and t.status = 'unmatched')) then
    raise exception 'cemetery_evidence_invalid: a bank-statement payment must be confirmed from an unmatched imported bank line of the same amount'
      using errcode = '22023';
  end if;
  if new.bank_transaction_id is not null and new.evidence_type <> 'bank_statement_line' then
    raise exception 'cemetery_evidence_invalid: a bank line can only back a bank-statement payment' using errcode = '22023';
  end if;
  if new.evidence_type = 'proof_of_payment' and not exists (
       select 1 from public.cemetery_documents d
        where d.id::text = btrim(new.evidence_ref) and d.org_id = new.org_id and d.doc_type = 'proof_of_payment'
          and d.verification_status = 'verified' and not d.superseded) then
    raise exception 'cemetery_evidence_invalid: choose an uploaded proof of payment that has been verified'
      using errcode = '22023';
  end if;
  return new;
end;
$$;

create trigger cemetery_ledger_payment_evidence_guard before insert on public.cemetery_ledger_payments
  for each row execute function public.cemetery_ledger_payment_evidence_guard();

-- Suggest a holder / invoice for an unmatched credit from its reference and description.
create or replace function public.cemetery_suggest_bank_match(p_tx_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_tx public.cemetery_bank_transactions%rowtype;
  v_text text;
  v_inv public.cemetery_invoices%rowtype;
  v_sale public.cemetery_sales%rowtype;
  v_token text;
begin
  select * into v_tx from public.cemetery_bank_transactions where id = p_tx_id;
  if v_tx.status <> 'unmatched' or v_tx.amount <= 0 then
    return;
  end if;
  v_text := upper(v_tx.reference || ' ' || v_tx.description);
  -- 1. An invoice number of this organisation.
  for v_token in select m[1] from regexp_matches(v_text, '([A-Z]{1,6}-?[0-9]{3,10})', 'g') as m loop
    select * into v_inv from public.cemetery_invoices
     where org_id = v_tx.org_id and kind = 'invoice' and status = 'issued'
       and replace(number, '-', '') = replace(v_token, '-', '')
     limit 1;
    if found then
      update public.cemetery_bank_transactions
         set suggested_purchaser_id = v_inv.purchaser_id, suggested_invoice_id = v_inv.id, suggestion_rule = 'invoice_number'
       where id = v_tx.id;
      return;
    end if;
    -- 2. A sale number (GS-...).
    select * into v_sale from public.cemetery_sales
     where org_id = v_tx.org_id and status = 'active' and replace(sale_number, '-', '') = replace(v_token, '-', '')
     limit 1;
    if found then
      update public.cemetery_bank_transactions
         set suggested_purchaser_id = v_sale.holder_purchaser_id, suggestion_rule = 'sale_number'
       where id = v_tx.id;
      return;
    end if;
    -- 3. A grave reference (e.g. A-001) with an active sale.
    select sa.* into v_sale from public.cemetery_sales sa join public.cemetery_sites si on si.id = sa.site_id
     where sa.org_id = v_tx.org_id and sa.status = 'active' and replace(si.reference, '-', '') = replace(v_token, '-', '')
     limit 1;
    if found then
      update public.cemetery_bank_transactions
         set suggested_purchaser_id = v_sale.holder_purchaser_id, suggestion_rule = 'grave_reference'
       where id = v_tx.id;
      return;
    end if;
  end loop;
end;
$$;

-- Import parsed statement rows (accountant+). p_rows: [{date, amount, description, reference, balance}] in file order.
-- The fingerprint includes the per-file running position for identical same-day lines, so genuine duplicates inside
-- one statement are kept while re-imports of overlapping statements are skipped.
create or replace function public.cemetery_import_bank_statement(
  p_bank_account_id uuid, p_file_sha256 text, p_file_name text, p_format text, p_rows jsonb, p_imported_by uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_acc public.cemetery_bank_accounts%rowtype;
  v_import uuid;
  v_row jsonb;
  v_total integer := 0;
  v_new integer := 0;
  v_fp text;
  v_seen jsonb := '{}'::jsonb;
  v_base text;
  v_n integer;
  v_tx uuid;
  v_from date;
  v_to date;
begin
  -- Only the server imports: it hashes and parses the uploaded file itself, so rows cannot be invented by a client.
  if auth.role() is distinct from 'service_role' then
    raise exception 'cemetery_forbidden: statements are imported by uploading the bank''s file' using errcode = '42501';
  end if;
  select * into v_acc from public.cemetery_bank_accounts where id = p_bank_account_id;
  if not found then
    raise exception 'cemetery_bank_account_not_found' using errcode = 'P0002';
  end if;
  perform public.cemetery_require_role(v_acc.org_id, 'accountant');
  if p_imported_by is null or not exists (
       select 1 from public.organization_members m
        where m.org_id = v_acc.org_id and m.user_id = p_imported_by and m.status = 'active'
          and m.role in ('accountant', 'manager', 'principal')) then
    raise exception 'cemetery_forbidden: the importing user is not cemetery staff of this organisation' using errcode = '42501';
  end if;
  if p_rows is null or jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) = 0 or jsonb_array_length(p_rows) > 20000 then
    raise exception 'cemetery_bank_rows_invalid: the statement has no transactions (or more than 20,000)' using errcode = '22023';
  end if;
  if exists (select 1 from public.cemetery_bank_imports where org_id = v_acc.org_id and file_sha256 = p_file_sha256) then
    raise exception 'cemetery_bank_file_already_imported: this exact file has already been imported' using errcode = '22023';
  end if;
  select min((r ->> 'date')::date), max((r ->> 'date')::date) into v_from, v_to from jsonb_array_elements(p_rows) r;
  insert into public.cemetery_bank_imports (org_id, bank_account_id, file_sha256, file_name, format, period_from, period_to, imported_by)
  values (v_acc.org_id, v_acc.id, p_file_sha256, p_file_name, p_format, v_from, v_to, p_imported_by)
  returning id into v_import;

  for v_row in select * from jsonb_array_elements(p_rows) loop
    v_total := v_total + 1;
    if (v_row ->> 'amount')::numeric = 0 then
      continue;
    end if;
    v_base := (v_row ->> 'date') || '|' || round((v_row ->> 'amount')::numeric, 2)::text || '|' ||
              upper(btrim(coalesce(v_row ->> 'description', ''))) || '|' || upper(btrim(coalesce(v_row ->> 'reference', ''))) || '|' ||
              coalesce(round((v_row ->> 'balance')::numeric, 2)::text, '');
    v_n := coalesce((v_seen ->> v_base)::int, 0) + 1;
    v_seen := v_seen || jsonb_build_object(v_base, v_n);
    v_fp := encode(extensions.digest(v_base || '|' || v_n::text, 'sha256'), 'hex');
    insert into public.cemetery_bank_transactions (org_id, bank_account_id, import_id, tx_date, amount, description, reference,
                                                   balance, fingerprint)
    values (v_acc.org_id, v_acc.id, v_import, (v_row ->> 'date')::date, round((v_row ->> 'amount')::numeric, 2),
            left(coalesce(v_row ->> 'description', ''), 500), left(coalesce(v_row ->> 'reference', ''), 200),
            round((v_row ->> 'balance')::numeric, 2), v_fp)
    on conflict (bank_account_id, fingerprint) do nothing
    returning id into v_tx;
    if v_tx is not null then
      v_new := v_new + 1;
      perform public.cemetery_suggest_bank_match(v_tx);
      v_tx := null;
    end if;
  end loop;
  update public.cemetery_bank_imports set rows_total = v_total, rows_new = v_new where id = v_import;
  return jsonb_build_object('import_id', v_import, 'rows_total', v_total, 'rows_new', v_new, 'rows_skipped', v_total - v_new);
end;
$$;

-- Confirm a credit as a customer payment (accountant+). Records the ledger payment with the statement line as
-- evidence and allocates it (explicit allocations or oldest-due first).
create or replace function public.cemetery_confirm_bank_match(p_tx_id uuid, p_purchaser_id uuid, p_allocations jsonb default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_tx public.cemetery_bank_transactions%rowtype;
  v_result jsonb;
begin
  select * into v_tx from public.cemetery_bank_transactions where id = p_tx_id for update;
  if not found then
    raise exception 'cemetery_bank_tx_not_found' using errcode = 'P0002';
  end if;
  perform public.cemetery_require_role(v_tx.org_id, 'accountant');
  if v_tx.status <> 'unmatched' then
    raise exception 'cemetery_bank_tx_decided: this bank line is already matched or ignored' using errcode = '22023';
  end if;
  if v_tx.amount <= 0 then
    raise exception 'cemetery_bank_tx_debit: money paid out cannot be recorded as a customer payment' using errcode = '22023';
  end if;
  if not exists (select 1 from public.cemetery_purchasers where id = p_purchaser_id and org_id = v_tx.org_id) then
    raise exception 'cemetery_purchaser_not_found' using errcode = 'P0002';
  end if;
  -- Four-eyes: the person who imported the statement does not also confirm what it proves.
  if (select imported_by from public.cemetery_bank_imports where id = v_tx.import_id) is not distinct from auth.uid() then
    raise exception 'cemetery_bank_four_eyes: a bank line must be confirmed by someone other than the person who imported the statement'
      using errcode = '22023';
  end if;
  perform set_config('cemetery.bank_confirm', v_tx.id::text, true);
  v_result := public.cemetery_record_ledger_payment(
    p_purchaser_id, v_tx.amount, v_tx.tx_date, 'eft', 'bank_statement_line',
    left('Bank statement ' || v_tx.tx_date::text || ': ' || btrim(v_tx.description || ' ' || v_tx.reference), 300),
    nullif(left(v_tx.reference, 120), ''), p_allocations, null, 'bank-tx-' || v_tx.id::text, v_tx.id);
  perform set_config('cemetery.bank_confirm', '', true);
  update public.cemetery_bank_transactions
     set status = 'matched', matched_payment_id = (v_result ->> 'payment_id')::uuid, decided_by = auth.uid(), decided_at = now()
   where id = v_tx.id;
  return v_result;
end;
$$;

create or replace function public.cemetery_ignore_bank_transaction(p_tx_id uuid, p_reason text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_tx public.cemetery_bank_transactions%rowtype;
begin
  select * into v_tx from public.cemetery_bank_transactions where id = p_tx_id for update;
  if not found then
    raise exception 'cemetery_bank_tx_not_found' using errcode = 'P0002';
  end if;
  perform public.cemetery_require_role(v_tx.org_id, 'accountant');
  if v_tx.status <> 'unmatched' then
    raise exception 'cemetery_bank_tx_decided: this bank line is already matched or ignored' using errcode = '22023';
  end if;
  if p_reason is null or length(btrim(p_reason)) < 3 then
    raise exception 'cemetery_reason_required: give the reason for ignoring this line' using errcode = '22023';
  end if;
  update public.cemetery_bank_transactions set status = 'ignored', ignored_reason = p_reason, decided_by = auth.uid(), decided_at = now()
   where id = v_tx.id;
end;
$$;

-- Imported transactions are immutable apart from the matching decision (made by the functions above).
create or replace function public.cemetery_bank_tx_guard()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if TG_OP = 'DELETE' then
    raise exception 'cemetery_bank_tx_immutable: imported bank lines are never deleted' using errcode = '22023';
  end if;
  if (new.tx_date, new.amount, new.description, new.reference, new.balance, new.fingerprint, new.bank_account_id, new.import_id, new.org_id)
     is distinct from (old.tx_date, old.amount, old.description, old.reference, old.balance, old.fingerprint, old.bank_account_id, old.import_id, old.org_id) then
    raise exception 'cemetery_bank_tx_immutable: imported bank lines cannot be edited' using errcode = '22023';
  end if;
  return new;
end;
$$;

create trigger cemetery_bank_tx_guard before update or delete on public.cemetery_bank_transactions
  for each row execute function public.cemetery_bank_tx_guard();

create trigger cemetery_bank_imports_audit_trigger after insert or update on public.cemetery_bank_imports
  for each row execute function public.cemetery_audit_trigger('id', 'bank_account_id', 'file_sha256', 'format', 'rows_total', 'rows_new');
create trigger cemetery_bank_tx_audit_trigger after update on public.cemetery_bank_transactions
  for each row execute function public.cemetery_audit_trigger('id', 'status', 'matched_payment_id', 'ignored_reason');

do $$
declare
  t text;
begin
  foreach t in array array['cemetery_bank_accounts', 'cemetery_bank_imports', 'cemetery_bank_transactions'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('create policy %I on public.%I for select to authenticated using (org_id in (select public.cemetery_org_ids(''accountant'')))',
                   t || '_select_accountant_plus', t);
    execute format('revoke all on public.%I from authenticated, anon', t);
    execute format('grant select on public.%I to authenticated', t);
    execute format('grant all on public.%I to service_role', t);
  end loop;
end $$;

create policy cemetery_bank_accounts_insert_manager_plus on public.cemetery_bank_accounts
  for insert to authenticated with check (org_id in (select public.cemetery_org_ids('manager')));
create policy cemetery_bank_accounts_update_manager_plus on public.cemetery_bank_accounts
  for update to authenticated using (org_id in (select public.cemetery_org_ids('manager')))
  with check (org_id in (select public.cemetery_org_ids('manager')));
grant insert, update (label, active) on public.cemetery_bank_accounts to authenticated;

revoke all on function public.cemetery_suggest_bank_match(uuid) from public, anon, authenticated;
do $$
declare
  f text;
begin
  foreach f in array array[
    'public.cemetery_import_bank_statement(uuid, text, text, text, jsonb, uuid)',
    'public.cemetery_confirm_bank_match(uuid, uuid, jsonb)',
    'public.cemetery_ignore_bank_transaction(uuid, text)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated, service_role', f);
  end loop;
end $$;
