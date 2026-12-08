-- Cemetery record import: rights holders, grave structure and historical sales from the operator's existing registers
-- (docs/cemetery-v2/RECORD_IMPORT.md). The app parses and previews the CSV; these functions commit one batch
-- atomically (all rows or none) and can roll a batch back while nothing has used its records.
--
-- Design rules:
--   * Preview first: the app validates every row and shows the errors; nothing is written until staff commit.
--   * One transaction per batch; any invalid row aborts the whole batch. The same file cannot be committed twice.
--   * Rollback removes exactly the records the batch created, and only while untouched:
--       - holders: no sale, family member, consent, invoice, booking, conversation or document refers to them;
--       - graves: every created site is still available, has no history and no booking; created sections become empty.
--     Historical sales are NOT rolled back once committed (site history and payments are immutable by design);
--     a wrong imported sale is corrected by cancelling it. Imported historical payments carry no evidence until staff
--     attach it (they therefore do not count toward final rights documents).
--
-- Additive only. Rollback: supabase/rollback/20260101000198_down.sql.

create table public.cemetery_import_batches (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete restrict,
  cemetery_id uuid,
  kind text not null check (kind in ('holders', 'graves', 'sales')),
  file_name text not null check (length(file_name) between 1 and 255),
  file_sha256 text not null check (file_sha256 ~ '^[0-9a-f]{64}$'),
  row_count integer not null,
  created_ids uuid[] not null default '{}',
  created_section_ids uuid[] not null default '{}',
  status text not null default 'committed' check (status in ('committed', 'rolled_back')),
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  rolled_back_by uuid references auth.users(id) on delete set null,
  rolled_back_at timestamptz,
  unique (org_id, kind, file_sha256),
  foreign key (cemetery_id, org_id) references public.cemeteries(id, org_id) on delete restrict,
  check ((status = 'rolled_back') = (rolled_back_at is not null))
);

-- Holders: [{full_name, phone?, email?, address?, notes?}]
create or replace function public.cemetery_import_holders(p_org_id uuid, p_file_name text, p_file_sha256 text, p_rows jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row jsonb;
  v_ids uuid[] := '{}';
  v_id uuid;
  v_batch uuid;
  v_n integer := 0;
  v_phone text;
begin
  perform public.cemetery_require_role(p_org_id, 'manager');
  if p_rows is null or jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) between 1 and 5000 is not true then
    raise exception 'cemetery_import_rows_invalid: give between 1 and 5,000 rows' using errcode = '22023';
  end if;
  if exists (select 1 from public.cemetery_import_batches where org_id = p_org_id and kind = 'holders' and file_sha256 = p_file_sha256) then
    raise exception 'cemetery_import_duplicate_file: this file has already been imported' using errcode = '22023';
  end if;
  for v_row in select * from jsonb_array_elements(p_rows) loop
    v_n := v_n + 1;
    if coalesce(length(btrim(v_row ->> 'full_name')), 0) = 0 then
      raise exception 'cemetery_import_row_invalid: row % has no name', v_n using errcode = '22023';
    end if;
    v_phone := nullif(btrim(v_row ->> 'phone_e164'), '');
    insert into public.cemetery_purchasers (org_id, full_name, phone, phone_e164, email, address, notes, created_by)
    values (p_org_id, left(btrim(v_row ->> 'full_name'), 200), nullif(left(btrim(v_row ->> 'phone'), 40), ''), v_phone,
            nullif(btrim(v_row ->> 'email'), ''), nullif(left(btrim(v_row ->> 'address'), 500), ''),
            nullif(btrim(v_row ->> 'notes'), ''), auth.uid())
    returning id into v_id;
    v_ids := v_ids || v_id;
  end loop;
  insert into public.cemetery_import_batches (org_id, kind, file_name, file_sha256, row_count, created_ids, created_by)
  values (p_org_id, 'holders', p_file_name, p_file_sha256, v_n, v_ids, auth.uid())
  returning id into v_batch;
  return jsonb_build_object('batch_id', v_batch, 'created', cardinality(v_ids));
end;
$$;

-- Graves: [{section_code, section_name?, site_number, site_type?, list_price?, unavailable?}]
create or replace function public.cemetery_import_graves(p_cemetery_id uuid, p_file_name text, p_file_sha256 text, p_rows jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_org uuid;
  v_row jsonb;
  v_ids uuid[] := '{}';
  v_sections uuid[] := '{}';
  v_section uuid;
  v_code text;
  v_number integer;
  v_id uuid;
  v_batch uuid;
  v_n integer := 0;
  v_per_row integer;
begin
  select org_id into v_org from public.cemeteries where id = p_cemetery_id;
  if v_org is null then
    raise exception 'cemetery_not_found: cemetery not found' using errcode = 'P0002';
  end if;
  perform public.cemetery_require_role(v_org, 'manager');
  if p_rows is null or jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) between 1 and 20000 is not true then
    raise exception 'cemetery_import_rows_invalid: give between 1 and 20,000 rows' using errcode = '22023';
  end if;
  if exists (select 1 from public.cemetery_import_batches where org_id = v_org and kind = 'graves' and file_sha256 = p_file_sha256) then
    raise exception 'cemetery_import_duplicate_file: this file has already been imported' using errcode = '22023';
  end if;
  for v_row in select * from jsonb_array_elements(p_rows) loop
    v_n := v_n + 1;
    v_code := upper(btrim(coalesce(v_row ->> 'section_code', '')));
    v_number := nullif(v_row ->> 'site_number', '')::integer;
    if v_code !~ '^[A-Z0-9]{1,6}$' or v_number is null or v_number < 1 or v_number > 2000 then
      raise exception 'cemetery_import_row_invalid: row % needs a section code (1-6 letters/digits) and a site number 1-2000', v_n
        using errcode = '22023';
    end if;
    select id, sites_per_row into v_section, v_per_row from public.cemetery_sections where cemetery_id = p_cemetery_id and code = v_code;
    if v_section is null then
      insert into public.cemetery_sections (org_id, cemetery_id, code, name, sort_order, sites_per_row)
      values (v_org, p_cemetery_id, v_code, coalesce(nullif(btrim(v_row ->> 'section_name'), ''), 'Section ' || v_code),
              (select coalesce(max(sort_order), -1) + 1 from public.cemetery_sections where cemetery_id = p_cemetery_id), 10)
      returning id, sites_per_row into v_section, v_per_row;
      v_sections := v_sections || v_section;
    end if;
    if exists (select 1 from public.cemetery_sites where section_id = v_section and site_number = v_number) then
      raise exception 'cemetery_import_row_invalid: row % — grave %-% already exists', v_n, v_code, lpad(v_number::text, 3, '0')
        using errcode = '22023';
    end if;
    insert into public.cemetery_sites (org_id, cemetery_id, section_id, site_number, reference, row_label, plot_position,
                                       site_type, max_interments, list_price, sale_status)
    values (v_org, p_cemetery_id, v_section, v_number, v_code || '-' || lpad(v_number::text, 3, '0'),
            'Row ' || ((v_number - 1) / v_per_row + 1), (v_number - 1) % v_per_row + 1,
            coalesce(nullif(v_row ->> 'site_type', ''), 'single'),
            case coalesce(nullif(v_row ->> 'site_type', ''), 'single') when 'double' then 2 else 1 end,
            nullif(v_row ->> 'list_price', '')::numeric,
            (case when coalesce((v_row ->> 'unavailable')::boolean, false) then 'unavailable' else 'available' end)::public.grave_sale_status)
    returning id into v_id;
    v_ids := v_ids || v_id;
  end loop;
  insert into public.cemetery_import_batches (org_id, cemetery_id, kind, file_name, file_sha256, row_count, created_ids,
                                              created_section_ids, created_by)
  values (v_org, p_cemetery_id, 'graves', p_file_name, p_file_sha256, v_n, v_ids, v_sections, auth.uid())
  returning id into v_batch;
  return jsonb_build_object('batch_id', v_batch, 'created', cardinality(v_ids), 'sections_created', cardinality(v_sections));
end;
$$;

-- Historical sales: [{site_reference, holder_name, holder_phone_e164?, price, sale_date, amount_paid?}]
-- The holder is matched by exact name (and number when given) among the organisation's holders, or created.
create or replace function public.cemetery_import_sales(p_cemetery_id uuid, p_file_name text, p_file_sha256 text, p_rows jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_org uuid;
  v_row jsonb;
  v_site public.cemetery_sites%rowtype;
  v_holder uuid;
  v_ids uuid[] := '{}';
  v_sale jsonb;
  v_batch uuid;
  v_n integer := 0;
  v_price numeric;
  v_paid numeric;
  v_date date;
begin
  select org_id into v_org from public.cemeteries where id = p_cemetery_id;
  if v_org is null then
    raise exception 'cemetery_not_found: cemetery not found' using errcode = 'P0002';
  end if;
  perform public.cemetery_require_role(v_org, 'manager');
  if p_rows is null or jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) between 1 and 20000 is not true then
    raise exception 'cemetery_import_rows_invalid: give between 1 and 20,000 rows' using errcode = '22023';
  end if;
  if exists (select 1 from public.cemetery_import_batches where org_id = v_org and kind = 'sales' and file_sha256 = p_file_sha256) then
    raise exception 'cemetery_import_duplicate_file: this file has already been imported' using errcode = '22023';
  end if;
  for v_row in select * from jsonb_array_elements(p_rows) loop
    v_n := v_n + 1;
    select * into v_site from public.cemetery_sites
     where cemetery_id = p_cemetery_id and reference = upper(btrim(coalesce(v_row ->> 'site_reference', '')));
    if not found then
      raise exception 'cemetery_import_row_invalid: row % — grave % does not exist (import the graves first)', v_n, v_row ->> 'site_reference'
        using errcode = '22023';
    end if;
    v_price := nullif(v_row ->> 'price', '')::numeric;
    v_paid := coalesce(nullif(v_row ->> 'amount_paid', '')::numeric, 0);
    v_date := nullif(v_row ->> 'sale_date', '')::date;
    if v_price is null or v_price <= 0 or v_date is null or v_paid < 0 or v_paid > v_price then
      raise exception 'cemetery_import_row_invalid: row % needs a price above zero, a sale date and an amount paid between 0 and the price', v_n
        using errcode = '22023';
    end if;
    if coalesce(length(btrim(v_row ->> 'holder_name')), 0) = 0 then
      raise exception 'cemetery_import_row_invalid: row % has no holder name', v_n using errcode = '22023';
    end if;
    -- Matched by name (and phone when given). Two holders with the same name and no phone to tell them apart is
    -- refused rather than guessed: grave rights must never be attached to the wrong person.
    if nullif(btrim(v_row ->> 'holder_phone_e164'), '') is null
       and (select count(*) from public.cemetery_purchasers
             where org_id = v_org and lower(btrim(full_name)) = lower(btrim(v_row ->> 'holder_name'))) > 1 then
      raise exception 'cemetery_import_row_invalid: row % — more than one holder is called "%"; add holder_phone to say which',
        v_n, btrim(v_row ->> 'holder_name') using errcode = '22023';
    end if;
    select id into v_holder from public.cemetery_purchasers
     where org_id = v_org and lower(btrim(full_name)) = lower(btrim(v_row ->> 'holder_name'))
       and (nullif(btrim(v_row ->> 'holder_phone_e164'), '') is null or phone_e164 = btrim(v_row ->> 'holder_phone_e164'))
     order by created_at limit 1;
    if v_holder is null then
      insert into public.cemetery_purchasers (org_id, full_name, phone_e164, created_by)
      values (v_org, left(btrim(v_row ->> 'holder_name'), 200), nullif(btrim(v_row ->> 'holder_phone_e164'), ''), auth.uid())
      returning id into v_holder;
    end if;
    v_sale := public.cemetery_record_sale(v_site.id, v_holder, v_price, v_date, v_paid, 'other', 'Imported', 'Imported from ' || p_file_name);
    v_ids := v_ids || (v_sale ->> 'sale_id')::uuid;
  end loop;
  insert into public.cemetery_import_batches (org_id, cemetery_id, kind, file_name, file_sha256, row_count, created_ids, created_by)
  values (v_org, p_cemetery_id, 'sales', p_file_name, p_file_sha256, v_n, v_ids, auth.uid())
  returning id into v_batch;
  return jsonb_build_object('batch_id', v_batch, 'created', cardinality(v_ids));
end;
$$;

-- Roll back a holders or graves batch while nothing has used its records (manager+).
create or replace function public.cemetery_rollback_import(p_batch_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_b public.cemetery_import_batches%rowtype;
  v_removed integer;
begin
  select * into v_b from public.cemetery_import_batches where id = p_batch_id for update;
  if not found then
    raise exception 'cemetery_import_not_found' using errcode = 'P0002';
  end if;
  perform public.cemetery_require_role(v_b.org_id, 'manager');
  if v_b.status <> 'committed' then
    raise exception 'cemetery_import_rolled_back: this import has already been rolled back' using errcode = '22023';
  end if;
  if v_b.kind = 'sales' then
    raise exception 'cemetery_import_history_final: imported sales are part of the immutable history; cancel a wrong sale instead'
      using errcode = '22023';
  end if;
  if v_b.kind = 'holders' then
    if exists (select 1 from public.cemetery_sales where purchaser_id = any (v_b.created_ids) or holder_purchaser_id = any (v_b.created_ids))
       or exists (select 1 from public.cemetery_people where purchaser_id = any (v_b.created_ids))
       or exists (select 1 from public.cemetery_consents where purchaser_id = any (v_b.created_ids))
       or exists (select 1 from public.cemetery_invoices where purchaser_id = any (v_b.created_ids))
       or exists (select 1 from public.cemetery_ledger_payments where purchaser_id = any (v_b.created_ids))
       or exists (select 1 from public.cemetery_burial_bookings where purchaser_id = any (v_b.created_ids))
       or exists (select 1 from public.cemetery_conversations where purchaser_id = any (v_b.created_ids))
       or exists (select 1 from public.cemetery_documents where purchaser_id = any (v_b.created_ids))
       or exists (select 1 from public.cemetery_sites where reserved_for_purchaser_id = any (v_b.created_ids)) then
      raise exception 'cemetery_import_in_use: some imported holders are already used (sales, family, invoices, bookings…)'
        using errcode = '22023';
    end if;
    delete from public.cemetery_purchasers where id = any (v_b.created_ids) and org_id = v_b.org_id;
    get diagnostics v_removed = row_count;
  else
    if exists (select 1 from public.cemetery_sites s where s.id = any (v_b.created_ids)
                and (s.sale_status not in ('available', 'unavailable') or s.burial_status <> 'unused'))
       or exists (select 1 from public.cemetery_site_events where site_id = any (v_b.created_ids))
       or exists (select 1 from public.cemetery_burial_bookings where site_id = any (v_b.created_ids))
       or exists (select 1 from public.cemetery_documents d join public.cemetery_sales sa on sa.id = d.sale_id
                   where sa.site_id = any (v_b.created_ids)) then
      raise exception 'cemetery_import_in_use: some imported graves already have sales, history or bookings'
        using errcode = '22023';
    end if;
    delete from public.cemetery_sites where id = any (v_b.created_ids) and org_id = v_b.org_id;
    get diagnostics v_removed = row_count;
    delete from public.cemetery_sections sec
     where sec.id = any (v_b.created_section_ids)
       and not exists (select 1 from public.cemetery_sites s where s.section_id = sec.id);
  end if;
  update public.cemetery_import_batches set status = 'rolled_back', rolled_back_at = now(), rolled_back_by = auth.uid()
   where id = v_b.id;
  return jsonb_build_object('batch_id', v_b.id, 'removed', v_removed);
end;
$$;

create trigger cemetery_import_batches_audit_trigger after insert or update on public.cemetery_import_batches
  for each row execute function public.cemetery_audit_trigger('id', 'kind', 'file_name', 'row_count', 'status');

alter table public.cemetery_import_batches enable row level security;
create policy cemetery_import_batches_select_accountant_plus on public.cemetery_import_batches
  for select to authenticated using (org_id in (select public.cemetery_org_ids('accountant')));
revoke all on public.cemetery_import_batches from authenticated, anon;
grant select on public.cemetery_import_batches to authenticated;
grant all on public.cemetery_import_batches to service_role;

do $$
declare
  f text;
begin
  foreach f in array array[
    'public.cemetery_import_holders(uuid, text, text, jsonb)',
    'public.cemetery_import_graves(uuid, text, text, jsonb)',
    'public.cemetery_import_sales(uuid, text, text, jsonb)',
    'public.cemetery_rollback_import(uuid)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated, service_role', f);
  end loop;
end $$;
