-- Cemetery pricing catalogue (docs/cemetery-v2/PRICING_CATALOGUE.md).
--
-- Per-organisation, per-cemetery price books holding the operator's own charges: grave rights, grave opening, area
-- preparation, burial services, maintenance, products, administration, discounts and percentage-based fees, plus
-- packages that bundle them. A server-side quote function prices a selection, including VAT, from the catalogue.
--
-- Design rules:
--   * No client-specific rule is hard-coded. Every amount, percentage, VAT setting and package is data owned by the
--     organisation. Defaults are deliberately neutral: an organisation without settings is treated as NOT VAT
--     registered, so no VAT is ever added unless someone configured it.
--   * A price book is a dated version. Drafts are freely editable; an ACTIVE book is frozen (its items, packages,
--     package lines and VAT treatment can no longer change), so the price that applied on a date can always be
--     reproduced. History cannot be rewritten: a book can only be activated from today onwards, an active book's end
--     date can only move earlier (never into the past), and active and retired books of one cemetery may not overlap
--     (exclusion constraint), so a retired book keeps owning the dates it covered. A price increase is a new book
--     (cemetery_copy_price_book) starting after the current one is closed. An active book that has not started yet
--     may go back to draft; one that has started can only be closed or retired. Retired is terminal.
--   * VAT treatment is copied from cemetery_pricing_settings onto the book when it is activated. Drafts quote with the
--     current settings; active and retired books always quote with their own frozen copy.
--   * Percentage fees reference fixed-price items by code and never other percentage items, so there is no chain or
--     cycle and a quote is a single deterministic pass. Validated whenever a book is activated (the trigger does it,
--     so a direct UPDATE gets the same checks as the function) and on every quote.
--   * Quotes compute only; nothing is recorded, invoiced or charged. Later slices (invoicing) must snapshot the
--     quote lines they bill, so a later catalogue change can never alter an issued document.
--   * Same isolation model as migration 184: org_id on every row, composite (id, org_id) foreign keys, RLS through
--     cemetery_org_ids() (module switch + role). Read: accountant+. Write: manager+. Price books are never deleted;
--     only draft contents (items, packages, package lines) can be deleted.
--
-- Additive only: new types, tables, functions, triggers and policies. No existing object is changed.
-- Rollback: supabase/rollback/20260101000191_down.sql.

-- ---------------------------------------------------------------------------------------------------------------
-- Types
-- ---------------------------------------------------------------------------------------------------------------

create type public.cemetery_price_book_status as enum ('draft', 'active', 'retired');
create type public.cemetery_price_category as enum (
  'grave', 'opening', 'preparation', 'burial_service', 'maintenance', 'product', 'administration', 'other'
);
create type public.cemetery_price_basis as enum ('fixed', 'percent');
create type public.cemetery_tax_treatment as enum ('standard', 'zero_rated', 'exempt');

-- ---------------------------------------------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------------------------------------------

-- VAT treatment per organisation. No row = not VAT registered (see the design rules).
create table public.cemetery_pricing_settings (
  org_id uuid primary key references public.organizations(id) on delete restrict,
  -- Row identity for audit_events.entity_id (the audit trigger keys on "id").
  id uuid not null default gen_random_uuid() unique,
  vat_registered boolean not null default false,
  vat_rate numeric(5, 2) not null default 15 check (vat_rate between 0 and 100),
  -- true: catalogue prices already include VAT (VAT is extracted); false: VAT is added on top.
  prices_include_vat boolean not null default true,
  updated_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.cemetery_price_books (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete restrict,
  cemetery_id uuid not null,
  name text not null check (length(btrim(name)) between 1 and 120),
  status public.cemetery_price_book_status not null default 'draft',
  valid_from date not null,
  valid_to date,
  notes text check (notes is null or length(notes) <= 2000),
  -- VAT treatment frozen at activation (null while a draft).
  vat_registered boolean,
  vat_rate numeric(5, 2) check (vat_rate is null or vat_rate between 0 and 100),
  prices_include_vat boolean,
  activated_at timestamptz,
  activated_by uuid references auth.users(id) on delete set null,
  retired_at timestamptz,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, org_id),
  unique (org_id, cemetery_id, name),
  foreign key (cemetery_id, org_id) references public.cemeteries(id, org_id) on delete restrict,
  check (valid_to is null or valid_to >= valid_from),
  check (status = 'draft' or (vat_registered is not null and vat_rate is not null and prices_include_vat is not null)),
  -- Retired books keep their dates, so nothing can later be activated over a period they priced.
  constraint cemetery_price_books_no_overlap exclude using gist (
    cemetery_id with =,
    daterange(valid_from, valid_to, '[]') with &&
  ) where (status in ('active', 'retired'))
);

create index cemetery_price_books_org_idx on public.cemetery_price_books (org_id, cemetery_id, status);

create table public.cemetery_price_items (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete restrict,
  price_book_id uuid not null,
  code text not null check (code ~ '^[A-Z0-9][A-Z0-9_-]{0,29}$'),
  name text not null check (length(btrim(name)) between 1 and 160),
  description text check (description is null or length(description) <= 1000),
  category public.cemetery_price_category not null,
  basis public.cemetery_price_basis not null default 'fixed',
  -- basis = 'fixed': the unit price (in the book's VAT basis). basis = 'percent': null.
  amount numeric(12, 2) check (amount is null or amount between 0 and 100000000),
  -- basis = 'percent': the percentage of the listed prices of the items named in percent_of.
  percent numeric(7, 4) check (percent is null or (percent > 0 and percent <= 100)),
  percent_of text[],
  -- A discount reduces the total (its computed amount is negated in quotes).
  is_discount boolean not null default false,
  tax_treatment public.cemetery_tax_treatment not null default 'standard',
  unit_label text check (unit_label is null or length(unit_label) <= 40),
  sort_order integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, org_id),
  unique (price_book_id, code),
  foreign key (price_book_id, org_id) references public.cemetery_price_books(id, org_id) on delete restrict,
  constraint cemetery_price_items_basis_fields check (
    (basis = 'fixed' and amount is not null and percent is null and percent_of is null)
    or (basis = 'percent' and amount is null and percent is not null
        and percent_of is not null and cardinality(percent_of) between 1 and 20)
  )
);

create table public.cemetery_packages (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete restrict,
  price_book_id uuid not null,
  code text not null check (code ~ '^[A-Z0-9][A-Z0-9_-]{0,29}$'),
  name text not null check (length(btrim(name)) between 1 and 160),
  description text check (description is null or length(description) <= 2000),
  sort_order integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, org_id),
  unique (price_book_id, code),
  foreign key (price_book_id, org_id) references public.cemetery_price_books(id, org_id) on delete restrict
);

create table public.cemetery_package_items (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete restrict,
  package_id uuid not null,
  price_item_id uuid not null,
  quantity numeric(10, 2) not null default 1 check (quantity > 0 and quantity <= 10000),
  -- Optional lines are offered with the package but only priced when the customer chooses them.
  is_optional boolean not null default false,
  created_at timestamptz not null default now(),
  unique (package_id, price_item_id),
  foreign key (package_id, org_id) references public.cemetery_packages(id, org_id) on delete cascade,
  foreign key (price_item_id, org_id) references public.cemetery_price_items(id, org_id) on delete restrict
);

create trigger set_cemetery_pricing_settings_updated_at before update on public.cemetery_pricing_settings
  for each row execute function public.set_updated_at();
create trigger set_cemetery_price_books_updated_at before update on public.cemetery_price_books
  for each row execute function public.set_updated_at();
create trigger set_cemetery_price_items_updated_at before update on public.cemetery_price_items
  for each row execute function public.set_updated_at();
create trigger set_cemetery_packages_updated_at before update on public.cemetery_packages
  for each row execute function public.set_updated_at();

-- ---------------------------------------------------------------------------------------------------------------
-- Integrity triggers
-- ---------------------------------------------------------------------------------------------------------------

-- Problems that would make a book unpriceable or mis-priced, as text (null = valid). Used on activation and by quotes.
create or replace function public.cemetery_price_book_problem(p_book_id uuid)
returns text
language sql
stable
security invoker
set search_path = public
as $$
  select coalesce(
    (select 'cemetery_price_book_empty: the price book has no items'
      where not exists (select 1 from public.cemetery_price_items where price_book_id = p_book_id)),
    (select 'cemetery_percent_reference_invalid: ' || i.code || ' refers to ' || ref
                || ' which is not a fixed-price item in this book'
       from public.cemetery_price_items i
            cross join lateral unnest(i.percent_of) as ref
      where i.price_book_id = p_book_id and i.basis = 'percent'
        and not exists (select 1 from public.cemetery_price_items t
                         where t.price_book_id = p_book_id and t.code = ref and t.basis = 'fixed')
      order by i.code, ref
      limit 1),
    -- A percentage (fee or discount) taken only from discounts would have the wrong sign.
    (select 'cemetery_percent_reference_invalid: ' || i.code || ' is a percentage calculated only from discounts'
       from public.cemetery_price_items i
      where i.price_book_id = p_book_id and i.basis = 'percent'
        and not exists (select 1 from public.cemetery_price_items t
                         where t.price_book_id = p_book_id and t.code = any (i.percent_of) and not t.is_discount)
      order by i.code
      limit 1),
    (select 'cemetery_package_empty: package ' || p.code || ' has no items'
       from public.cemetery_packages p
      where p.price_book_id = p_book_id
        and not exists (select 1 from public.cemetery_package_items pi where pi.package_id = p.id)
      order by p.code
      limit 1),
    -- Every package must be quotable on its own: its percentage lines have quantity 1 and at least one of their base
    -- items among the package's non-optional lines.
    (select 'cemetery_package_invalid: package ' || p.code || ' line ' || i.code
                || case when pi.quantity <> 1 then ' is a percentage and its quantity must be 1'
                        else ' is a percentage of items the package does not include' end
       from public.cemetery_packages p
       join public.cemetery_package_items pi on pi.package_id = p.id
       join public.cemetery_price_items i on i.id = pi.price_item_id
      where p.price_book_id = p_book_id and i.basis = 'percent'
        and (pi.quantity <> 1
             or not exists (select 1 from public.cemetery_package_items bpi
                              join public.cemetery_price_items b on b.id = bpi.price_item_id
                             where bpi.package_id = p.id and not bpi.is_optional
                               and b.code = any (i.percent_of)))
      order by p.code, i.code
      limit 1)
  );
$$;

-- Lifecycle of a price book (see the design rules at the top). Activation is validated here so every path, including
-- a direct UPDATE, gets the same checks.
create or replace function public.cemetery_price_books_guard()
returns trigger
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_problem text;
  v_pkg record;
  v_today date := public.cemetery_today();
begin
  if TG_OP = 'INSERT' then
    if new.status <> 'draft' then
      raise exception 'cemetery_price_book_must_start_draft: a new price book starts as a draft' using errcode = '22023';
    end if;
    new.activated_at := null;
    new.activated_by := null;
    new.retired_at := null;
    new.vat_registered := null;
    new.vat_rate := null;
    new.prices_include_vat := null;
    return new;
  end if;

  if new.org_id <> old.org_id or new.cemetery_id <> old.cemetery_id then
    raise exception 'cemetery_price_book_locked: a price book cannot move to another cemetery' using errcode = '22023';
  end if;

  if old.status = 'retired' then
    raise exception 'cemetery_price_book_locked: a retired price book cannot change' using errcode = '22023';
  end if;

  if old.status = 'active' then
    if new.status = 'draft' then
      -- Only a book that has never applied may be withdrawn for editing.
      if old.valid_from <= v_today then
        raise exception 'cemetery_price_book_locked: this price book has already applied; close or retire it instead'
          using errcode = '22023';
      end if;
      new.activated_at := null;
      new.activated_by := null;
      new.vat_registered := null;
      new.vat_rate := null;
      new.prices_include_vat := null;
      return new;
    end if;
    if (new.name, new.valid_from, new.notes, new.activated_at, new.activated_by,
        new.vat_registered, new.vat_rate, new.prices_include_vat)
       is distinct from (old.name, old.valid_from, old.notes, old.activated_at, old.activated_by,
                         old.vat_registered, old.vat_rate, old.prices_include_vat) then
      raise exception 'cemetery_price_book_locked: an active price book can only be closed or retired' using errcode = '22023';
    end if;
    if new.status = 'retired' then
      if old.valid_from > v_today then
        raise exception 'cemetery_price_book_not_started: this price book has not started; return it to draft instead'
          using errcode = '22023';
      end if;
      -- Retiring ends the book today at the latest; it keeps the dates it covered.
      new.valid_to := least(coalesce(old.valid_to, v_today), v_today);
      new.retired_at := now();
      return new;
    end if;
    if new.valid_to is distinct from old.valid_to
       and (new.valid_to is null
            or new.valid_to < v_today
            or (old.valid_to is not null and new.valid_to > old.valid_to)) then
      raise exception 'cemetery_price_book_end_invalid: an active price book''s end date can only move earlier, and not into the past'
        using errcode = '22023';
    end if;
    return new;
  end if;

  -- old.status = 'draft'
  if new.status = 'retired' then
    raise exception 'cemetery_price_book_not_active: only an active price book can be retired' using errcode = '22023';
  end if;
  if new.status = 'active' then
    if new.valid_from < v_today then
      raise exception 'cemetery_price_book_backdated: a price book can only be activated from today onwards'
        using errcode = '22023';
    end if;
    v_problem := public.cemetery_price_book_problem(new.id);
    if v_problem is not null then
      raise exception '%', v_problem using errcode = '22023';
    end if;
    -- Every package must price on its own, without and with all its options: the quote function is the single
    -- definition of what is priceable, so any rule it enforces (negative fee or total, wrong-sign discount, missing
    -- base) is enforced here too.
    -- The whole-book check above already passed; tell the quote function not to repeat it per package (it is
    -- transaction-local and names this book only, and the quote's own line rules still run in full).
    perform set_config('cemetery.price_book_checked', new.id::text, true);
    for v_pkg in
      select p.code,
             coalesce((select jsonb_agg(i.code) from public.cemetery_package_items pi
                         join public.cemetery_price_items i on i.id = pi.price_item_id
                        where pi.package_id = p.id and pi.is_optional), '[]'::jsonb) as options
        from public.cemetery_packages p where p.price_book_id = new.id order by p.code
    loop
      begin
        perform public.cemetery_price_quote(new.id, jsonb_build_object('packages', jsonb_build_array(jsonb_build_object('code', v_pkg.code))));
        perform public.cemetery_price_quote(new.id, jsonb_build_object('packages', jsonb_build_array(jsonb_build_object('code', v_pkg.code, 'optional', v_pkg.options))));
      exception when sqlstate '22023' or sqlstate 'P0002' then
        raise exception 'cemetery_package_invalid: package % cannot be quoted (%)', v_pkg.code, split_part(sqlerrm, ':', 1)
          using errcode = '22023';
      end;
    end loop;
    perform set_config('cemetery.price_book_checked', '', true);
    -- Freeze the VAT treatment the book will always be priced with.
    select coalesce(s.vat_registered, false), coalesce(s.vat_rate, 15), coalesce(s.prices_include_vat, true)
      into new.vat_registered, new.vat_rate, new.prices_include_vat
      from (select 1) as one
      left join public.cemetery_pricing_settings s on s.org_id = new.org_id;
    new.activated_at := now();
    new.activated_by := auth.uid();
  else
    new.activated_at := null;
    new.activated_by := null;
    new.vat_registered := null;
    new.vat_rate := null;
    new.prices_include_vat := null;
  end if;
  new.retired_at := null;
  return new;
end;
$$;

create trigger cemetery_price_books_guard before insert or update on public.cemetery_price_books
  for each row execute function public.cemetery_price_books_guard();

-- Items, packages and package lines may change only while their book is a draft, and never move between books or
-- packages. Package lines must use items of the package's own book.
create or replace function public.cemetery_price_contents_guard()
returns trigger
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_row record := coalesce(new, old);
  v_book_id uuid;
  v_other_book uuid;
  v_status public.cemetery_price_book_status;
begin
  if TG_TABLE_NAME = 'cemetery_package_items' then
    if TG_OP = 'UPDATE' and (new.package_id <> old.package_id or new.price_item_id <> old.price_item_id) then
      raise exception 'cemetery_price_book_locked: a package line cannot move to another package or item; delete it and add a new one'
        using errcode = '22023';
    end if;
    select p.price_book_id into v_book_id from public.cemetery_packages p where p.id = v_row.package_id;
    if v_book_id is null and TG_OP = 'DELETE' then
      -- Cascade from deleting the package itself, which its own trigger already checked against a draft book.
      return old;
    end if;
    if TG_OP <> 'DELETE' then
      select i.price_book_id into v_other_book from public.cemetery_price_items i where i.id = new.price_item_id;
      if v_other_book is distinct from v_book_id then
        raise exception 'cemetery_package_item_other_book: a package can only contain items from its own price book'
          using errcode = '22023';
      end if;
    end if;
  else
    v_book_id := v_row.price_book_id;
    if TG_OP = 'UPDATE' and new.price_book_id <> old.price_book_id then
      raise exception 'cemetery_price_book_locked: items and packages cannot move between price books' using errcode = '22023';
    end if;
  end if;

  select b.status into v_status from public.cemetery_price_books b where b.id = v_book_id for share;
  if v_status is distinct from 'draft' then
    raise exception 'cemetery_price_book_locked: this price book is % and its contents cannot change', coalesce(v_status::text, 'missing')
      using errcode = '22023';
  end if;
  return v_row;
end;
$$;

create trigger cemetery_price_items_guard before insert or update or delete on public.cemetery_price_items
  for each row execute function public.cemetery_price_contents_guard();
create trigger cemetery_packages_guard before insert or update or delete on public.cemetery_packages
  for each row execute function public.cemetery_price_contents_guard();
create trigger cemetery_package_items_guard before insert or update or delete on public.cemetery_package_items
  for each row execute function public.cemetery_price_contents_guard();

-- Audit trail without personal information (the catalogue holds none, but the same column-subset trigger is used).
create trigger cemetery_pricing_settings_audit_trigger after insert or update on public.cemetery_pricing_settings
  for each row execute function public.cemetery_audit_trigger('id', 'org_id', 'vat_registered', 'vat_rate', 'prices_include_vat');
create trigger cemetery_price_books_audit_trigger after insert or update on public.cemetery_price_books
  for each row execute function public.cemetery_audit_trigger('id', 'cemetery_id', 'name', 'status', 'valid_from', 'valid_to', 'vat_registered', 'vat_rate', 'prices_include_vat');
create trigger cemetery_price_items_audit_trigger after insert or update or delete on public.cemetery_price_items
  for each row execute function public.cemetery_audit_trigger('id', 'price_book_id', 'code', 'category', 'basis', 'amount', 'percent', 'percent_of', 'is_discount', 'tax_treatment');
create trigger cemetery_packages_audit_trigger after insert or update or delete on public.cemetery_packages
  for each row execute function public.cemetery_audit_trigger('id', 'price_book_id', 'code');
create trigger cemetery_package_items_audit_trigger after insert or update or delete on public.cemetery_package_items
  for each row execute function public.cemetery_audit_trigger('id', 'package_id', 'price_item_id', 'quantity', 'is_optional');

-- ---------------------------------------------------------------------------------------------------------------
-- Row level security and privileges
-- ---------------------------------------------------------------------------------------------------------------

alter table public.cemetery_pricing_settings enable row level security;
alter table public.cemetery_price_books enable row level security;
alter table public.cemetery_price_items enable row level security;
alter table public.cemetery_packages enable row level security;
alter table public.cemetery_package_items enable row level security;

do $$
declare
  t text;
begin
  foreach t in array array['cemetery_pricing_settings', 'cemetery_price_books', 'cemetery_price_items',
                           'cemetery_packages', 'cemetery_package_items'] loop
    execute format('create policy %I on public.%I for select to authenticated using (org_id in (select public.cemetery_org_ids(''accountant'')))',
                   t || '_select_accountant_plus', t);
    execute format('create policy %I on public.%I for insert to authenticated with check (org_id in (select public.cemetery_org_ids(''manager'')))',
                   t || '_insert_manager_plus', t);
    execute format('create policy %I on public.%I for update to authenticated using (org_id in (select public.cemetery_org_ids(''manager''))) with check (org_id in (select public.cemetery_org_ids(''manager'')))',
                   t || '_update_manager_plus', t);
  end loop;
  -- Draft contents only (enforced by cemetery_price_contents_guard); books and settings are never deleted.
  foreach t in array array['cemetery_price_items', 'cemetery_packages', 'cemetery_package_items'] loop
    execute format('create policy %I on public.%I for delete to authenticated using (org_id in (select public.cemetery_org_ids(''manager'')))',
                   t || '_delete_manager_plus', t);
  end loop;
end $$;

revoke all on public.cemetery_pricing_settings, public.cemetery_price_books, public.cemetery_price_items,
  public.cemetery_packages, public.cemetery_package_items from authenticated, anon;
grant select, insert, update on public.cemetery_pricing_settings, public.cemetery_price_books to authenticated;
grant select, insert, update, delete on public.cemetery_price_items, public.cemetery_packages,
  public.cemetery_package_items to authenticated;
grant all on public.cemetery_pricing_settings, public.cemetery_price_books, public.cemetery_price_items,
  public.cemetery_packages, public.cemetery_package_items to service_role;

-- ---------------------------------------------------------------------------------------------------------------
-- Workflow functions (SECURITY INVOKER: they run under the caller's RLS, like migration 184's)
-- ---------------------------------------------------------------------------------------------------------------

create or replace function public.cemetery_activate_price_book(p_book_id uuid)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_book public.cemetery_price_books%rowtype;
begin
  select * into v_book from public.cemetery_price_books where id = p_book_id for update;
  if not found then
    raise exception 'cemetery_price_book_not_found' using errcode = 'P0002';
  end if;
  if v_book.status <> 'draft' then
    raise exception 'cemetery_price_book_not_draft: only a draft price book can be activated' using errcode = '22023';
  end if;
  begin
    update public.cemetery_price_books set status = 'active' where id = p_book_id returning * into v_book;
  exception when exclusion_violation then
    raise exception 'cemetery_price_book_overlap: another active or retired price book of this cemetery covers some of these dates'
      using errcode = '23P01';
  end;
  return jsonb_build_object('price_book_id', v_book.id, 'status', v_book.status, 'activated_at', v_book.activated_at);
end;
$$;

create or replace function public.cemetery_retire_price_book(p_book_id uuid)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_book public.cemetery_price_books%rowtype;
begin
  select * into v_book from public.cemetery_price_books where id = p_book_id for update;
  if not found then
    raise exception 'cemetery_price_book_not_found' using errcode = 'P0002';
  end if;
  update public.cemetery_price_books set status = 'retired' where id = p_book_id returning * into v_book;
  return jsonb_build_object('price_book_id', v_book.id, 'status', v_book.status, 'retired_at', v_book.retired_at);
end;
$$;

-- New DRAFT book with copies of every item, package and package line of an existing book (any status): the way to
-- prepare a price increase without touching the book in force.
create or replace function public.cemetery_copy_price_book(p_book_id uuid, p_name text, p_valid_from date)
returns uuid
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_src public.cemetery_price_books%rowtype;
  v_new_id uuid;
begin
  select * into v_src from public.cemetery_price_books where id = p_book_id;
  if not found then
    raise exception 'cemetery_price_book_not_found' using errcode = 'P0002';
  end if;
  if p_valid_from is null then
    raise exception 'cemetery_invalid_valid_from: give the date the new prices apply from' using errcode = '22023';
  end if;

  insert into public.cemetery_price_books (org_id, cemetery_id, name, valid_from, notes, created_by)
  values (v_src.org_id, v_src.cemetery_id, p_name, p_valid_from, v_src.notes, auth.uid())
  returning id into v_new_id;

  insert into public.cemetery_price_items (org_id, price_book_id, code, name, description, category, basis, amount,
                                           percent, percent_of, is_discount, tax_treatment, unit_label, sort_order)
  select org_id, v_new_id, code, name, description, category, basis, amount,
         percent, percent_of, is_discount, tax_treatment, unit_label, sort_order
    from public.cemetery_price_items where price_book_id = p_book_id;

  insert into public.cemetery_packages (org_id, price_book_id, code, name, description, sort_order)
  select org_id, v_new_id, code, name, description, sort_order
    from public.cemetery_packages where price_book_id = p_book_id;

  insert into public.cemetery_package_items (org_id, package_id, price_item_id, quantity, is_optional)
  select spi.org_id, np.id, ni.id, spi.quantity, spi.is_optional
    from public.cemetery_package_items spi
    join public.cemetery_packages sp on sp.id = spi.package_id
    join public.cemetery_price_items si on si.id = spi.price_item_id
    join public.cemetery_packages np on np.price_book_id = v_new_id and np.code = sp.code
    join public.cemetery_price_items ni on ni.price_book_id = v_new_id and ni.code = si.code
   where sp.price_book_id = p_book_id;

  return v_new_id;
end;
$$;

-- The active price book of a cemetery on a date (null when none applies).
create or replace function public.cemetery_active_price_book(p_cemetery_id uuid, p_on date default null)
returns uuid
language sql
stable
security invoker
set search_path = public
as $$
  select b.id
    from public.cemetery_price_books b
   where b.cemetery_id = p_cemetery_id
     and b.status in ('active', 'retired')
     and daterange(b.valid_from, b.valid_to, '[]') @> coalesce(p_on, public.cemetery_today())
   limit 1;
$$;

-- Prices a selection from one price book. Computes only; records nothing.
--
-- p_selection: {"items": [{"code": "OPENING", "quantity": 1}, ...],
--               "packages": [{"code": "STANDARD", "optional": ["TENT"]}, ...]}
-- A package contributes its non-optional lines plus the optional lines named in "optional". The same item may not
-- be selected twice (directly or through packages): that would double-charge, so it is refused.
--
-- Rules (documented in PRICING_CATALOGUE.md):
--   * fixed line   = unit amount x quantity
--   * percent line = percent x (sum of the selected fixed lines named in percent_of) / 100; quantity must be 1;
--                    refused when none of the referenced items is selected (no silent zero fee)
--   * a discount line is negated
--   * money is rounded to cents per line, half away from zero (numeric round)
--   * VAT per line, only when the organisation is VAT registered and the line's treatment is 'standard':
--       prices include VAT -> vat = gross x rate / (100 + rate); net = gross - vat
--       prices exclude VAT -> vat = net x rate / 100;           gross = net + vat
--   * a total below zero is refused
create or replace function public.cemetery_price_quote(p_price_book_id uuid, p_selection jsonb)
returns jsonb
language plpgsql
stable
security invoker
set search_path = public
as $$
declare
  v_book public.cemetery_price_books%rowtype;
  v_vat_registered boolean;
  v_rate numeric;
  v_inclusive boolean;
  v_problem text;
  v_pkg record;
  v_flat jsonb := '[]'::jsonb;
  v_code text;
  v_line record;
  v_amount numeric;
  v_base numeric;
  v_base_lines integer;
  v_vat numeric;
  v_net numeric;
  v_gross numeric;
  v_lines jsonb := '[]'::jsonb;
  v_net_total numeric := 0;
  v_vat_total numeric := 0;
  v_gross_total numeric := 0;
begin
  select * into v_book from public.cemetery_price_books where id = p_price_book_id;
  if not found then
    raise exception 'cemetery_price_book_not_found' using errcode = 'P0002';
  end if;
  if p_selection is null or jsonb_typeof(p_selection) <> 'object'
     or coalesce(jsonb_typeof(p_selection -> 'items'), 'array') <> 'array'
     or coalesce(jsonb_typeof(p_selection -> 'packages'), 'array') <> 'array' then
    raise exception 'cemetery_invalid_selection: the selection must be an object with "items" and/or "packages" lists'
      using errcode = '22023';
  end if;

  if coalesce(current_setting('cemetery.price_book_checked', true), '') <> p_price_book_id::text then
    v_problem := public.cemetery_price_book_problem(p_price_book_id);
    if v_problem is not null then
      raise exception '%', v_problem using errcode = '22023';
    end if;
  end if;

  if v_book.status = 'draft' then
    -- A draft previews with the organisation's current VAT settings.
    select s.vat_registered, s.vat_rate, s.prices_include_vat into v_vat_registered, v_rate, v_inclusive
      from public.cemetery_pricing_settings s where s.org_id = v_book.org_id;
  else
    -- Active and retired books always price with the VAT treatment frozen at activation.
    v_vat_registered := v_book.vat_registered;
    v_rate := v_book.vat_rate;
    v_inclusive := v_book.prices_include_vat;
  end if;
  v_vat_registered := coalesce(v_vat_registered, false);
  v_rate := coalesce(v_rate, 0);
  v_inclusive := coalesce(v_inclusive, true);

  -- Flatten the selection into [{code, quantity, source}]: direct items, then package lines.
  select coalesce(jsonb_agg(jsonb_build_object(
           'code', upper(btrim(coalesce(e ->> 'code', ''))),
           'quantity', coalesce(e -> 'quantity', '1'::jsonb),
           'source', 'item')), '[]'::jsonb)
    into v_flat
    from jsonb_array_elements(coalesce(p_selection -> 'items', '[]'::jsonb)) as e;

  for v_pkg in
    select upper(btrim(coalesce(e ->> 'code', ''))) as code,
           case when e -> 'optional' is null or jsonb_typeof(e -> 'optional') = 'null' then '{}'::text[]
                when jsonb_typeof(e -> 'optional') = 'array'
                  then array(select upper(btrim(o)) from jsonb_array_elements_text(e -> 'optional') as o)
           end as optional
      from jsonb_array_elements(coalesce(p_selection -> 'packages', '[]'::jsonb)) as e
  loop
    if v_pkg.optional is null then
      raise exception 'cemetery_invalid_selection: a package''s "optional" must be a list of item codes' using errcode = '22023';
    end if;
    if not exists (select 1 from public.cemetery_packages where price_book_id = p_price_book_id and code = v_pkg.code) then
      raise exception 'cemetery_package_not_found: %', v_pkg.code using errcode = 'P0002';
    end if;
    select o into v_code from unnest(v_pkg.optional) as o
     where not exists (
       select 1 from public.cemetery_package_items pi
         join public.cemetery_packages p on p.id = pi.package_id
         join public.cemetery_price_items i on i.id = pi.price_item_id
        where p.price_book_id = p_price_book_id and p.code = v_pkg.code and pi.is_optional and i.code = o)
     limit 1;
    if found then
      raise exception 'cemetery_package_option_invalid: package % does not offer % as an option', v_pkg.code, v_code
        using errcode = '22023';
    end if;
    select v_flat || coalesce(jsonb_agg(jsonb_build_object('code', i.code, 'quantity', pi.quantity,
                                                           'source', 'package:' || v_pkg.code)), '[]'::jsonb)
      into v_flat
      from public.cemetery_package_items pi
      join public.cemetery_packages p on p.id = pi.package_id
      join public.cemetery_price_items i on i.id = pi.price_item_id
     where p.price_book_id = p_price_book_id and p.code = v_pkg.code
       and (not pi.is_optional or i.code = any (v_pkg.optional));
  end loop;

  if jsonb_array_length(v_flat) = 0 then
    raise exception 'cemetery_invalid_selection: choose at least one item or package' using errcode = '22023';
  end if;
  if exists (select 1 from jsonb_array_elements(v_flat) f where f ->> 'code' = '') then
    raise exception 'cemetery_invalid_selection: every item needs a code' using errcode = '22023';
  end if;
  if exists (select 1 from jsonb_array_elements(v_flat) f where jsonb_typeof(f -> 'quantity') <> 'number') then
    raise exception 'cemetery_invalid_quantity: quantities must be numbers' using errcode = '22023';
  end if;
  if exists (select 1 from jsonb_array_elements(v_flat) f
              where (f ->> 'quantity')::numeric <= 0 or (f ->> 'quantity')::numeric > 10000) then
    raise exception 'cemetery_invalid_quantity: quantities must be greater than 0 and at most 10,000' using errcode = '22023';
  end if;
  select f ->> 'code' into v_code from jsonb_array_elements(v_flat) f
   group by f ->> 'code' having count(*) > 1 order by 1 limit 1;
  if found then
    raise exception 'cemetery_duplicate_line: % is selected more than once', v_code using errcode = '22023';
  end if;
  select f ->> 'code' into v_code from jsonb_array_elements(v_flat) f
   where not exists (select 1 from public.cemetery_price_items i
                      where i.price_book_id = p_price_book_id and i.code = f ->> 'code')
   order by 1 limit 1;
  if found then
    raise exception 'cemetery_price_item_not_found: %', v_code using errcode = 'P0002';
  end if;

  -- Fixed lines first (percentage lines are computed from them), then percentage lines; each in catalogue order.
  for v_line in
    select i.code, i.name, i.category, i.basis, i.amount, i.percent, i.percent_of, i.is_discount, i.tax_treatment,
           (f ->> 'quantity')::numeric as quantity, f ->> 'source' as source
      from jsonb_array_elements(v_flat) f
      join public.cemetery_price_items i on i.price_book_id = p_price_book_id and i.code = f ->> 'code'
     order by (i.basis = 'percent'), i.sort_order, i.code
  loop
    if v_line.basis = 'fixed' then
      v_amount := round(v_line.amount * v_line.quantity, 2);
    else
      if v_line.quantity <> 1 then
        raise exception 'cemetery_invalid_quantity: % is a percentage and its quantity must be 1', v_line.code
          using errcode = '22023';
      end if;
      -- Base: the selected fixed lines named in percent_of, discounts counted with their sign.
      select count(*),
             sum(case when i.is_discount then -1 else 1 end * round(i.amount * (f ->> 'quantity')::numeric, 2))
        into v_base_lines, v_base
        from jsonb_array_elements(v_flat) f
        join public.cemetery_price_items i on i.price_book_id = p_price_book_id and i.code = f ->> 'code'
       where i.code = any (v_line.percent_of) and i.basis = 'fixed';
      if v_base_lines = 0 then
        raise exception 'cemetery_percent_base_missing: % is a percentage of items that are not selected', v_line.code
          using errcode = '22023';
      end if;
      v_amount := round(v_base * v_line.percent / 100, 2);
    end if;
    if v_line.is_discount then
      v_amount := -v_amount;
      if v_amount > 0 then
        raise exception 'cemetery_positive_discount: % would add to the price because its base is below zero', v_line.code
          using errcode = '22023';
      end if;
    elsif v_amount < 0 then
      raise exception 'cemetery_negative_fee: % would be negative because the discounts in its base are larger than the charges', v_line.code
        using errcode = '22023';
    end if;

    if v_vat_registered and v_line.tax_treatment = 'standard' and v_rate > 0 then
      if v_inclusive then
        v_gross := v_amount;
        v_vat := round(v_gross * v_rate / (100 + v_rate), 2);
        v_net := v_gross - v_vat;
      else
        v_net := v_amount;
        v_vat := round(v_net * v_rate / 100, 2);
        v_gross := v_net + v_vat;
      end if;
    else
      v_net := v_amount;
      v_vat := 0;
      v_gross := v_amount;
    end if;

    v_lines := v_lines || jsonb_build_object(
      'code', v_line.code,
      'name', v_line.name,
      'category', v_line.category,
      'basis', v_line.basis,
      'source', v_line.source,
      'quantity', v_line.quantity,
      'unit_amount', v_line.amount,
      'percent', v_line.percent,
      'percent_of', to_jsonb(v_line.percent_of),
      'is_discount', v_line.is_discount,
      'tax_treatment', v_line.tax_treatment,
      'net_amount', v_net,
      'vat_amount', v_vat,
      'gross_amount', v_gross
    );
    v_net_total := v_net_total + v_net;
    v_vat_total := v_vat_total + v_vat;
    v_gross_total := v_gross_total + v_gross;
  end loop;

  if v_gross_total < 0 then
    raise exception 'cemetery_quote_negative: the discounts are larger than the charges' using errcode = '22023';
  end if;

  return jsonb_build_object(
    'price_book_id', v_book.id,
    'price_book_name', v_book.name,
    'price_book_status', v_book.status,
    'cemetery_id', v_book.cemetery_id,
    'currency', 'ZAR',
    'vat_registered', v_vat_registered,
    'vat_rate', case when v_vat_registered then v_rate else 0 end,
    'prices_include_vat', v_inclusive,
    'lines', v_lines,
    'net_total', v_net_total,
    'vat_total', v_vat_total,
    'gross_total', v_gross_total
  );
end;
$$;

revoke all on function public.cemetery_price_book_problem(uuid) from public, anon;
revoke all on function public.cemetery_activate_price_book(uuid) from public, anon;
revoke all on function public.cemetery_retire_price_book(uuid) from public, anon;
revoke all on function public.cemetery_copy_price_book(uuid, text, date) from public, anon;
revoke all on function public.cemetery_active_price_book(uuid, date) from public, anon;
revoke all on function public.cemetery_price_quote(uuid, jsonb) from public, anon;
grant execute on function public.cemetery_price_book_problem(uuid) to authenticated, service_role;
grant execute on function public.cemetery_activate_price_book(uuid) to authenticated, service_role;
grant execute on function public.cemetery_retire_price_book(uuid) to authenticated, service_role;
grant execute on function public.cemetery_copy_price_book(uuid, text, date) to authenticated, service_role;
grant execute on function public.cemetery_active_price_book(uuid, date) to authenticated, service_role;
grant execute on function public.cemetery_price_quote(uuid, jsonb) to authenticated, service_role;
