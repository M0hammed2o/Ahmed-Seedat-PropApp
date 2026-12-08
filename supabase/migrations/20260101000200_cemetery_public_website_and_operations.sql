-- Cemetery public website foundation + staff operations summary (2026-11-09; owner brief priorities 2 and 3).
--
-- 1. Public website foundation. Everything is OFF until the organisation switches it on and the owner has approved
--    what may be published:
--    - cemetery_public_settings: one row per organisation holding an unguessable public key (the only identifier a
--      website ever sees), the publish switches, the published cemeteries and package codes, the exact enquiry
--      consent wording (client-approved; there is no default text) and the website origins allowed to call the API.
--    - cemetery_public_catalogue(key): published packages priced from each cemetery's ACTIVE price book plus
--      available-grave COUNTS per section. Never names, grave references, holders, burials or balances.
--    - cemetery_public_submit(key, …): stores an enquiry or a reservation REQUEST for staff to follow up. It never
--      reserves a grave, creates a holder or books a burial. Consent wording must match the published text exactly.
--      A database-level throttle (per hashed IP and per contact) backs up the route's rate limiter.
--    All three public functions are service-role only: the website talks to the Next.js route, which rate-limits,
--    hashes the IP and calls them. anon and authenticated cannot call them.
-- 2. Staff handling: cemetery_handle_enquiry (manager+) moves an enquiry through new → in_progress → converted /
--    closed / spam; cemetery_anonymise_enquiries removes personal details from finished enquiries older than the
--    organisation's retention period (none is set by default: the retention period is an owner decision).
-- 3. cemetery_operations_summary(org): one call returning the counts and short lists the operations dashboard needs.
--
-- Rollback: supabase/rollback/20260101000200_down.sql (refuses once any enquiry exists).

alter table public.cemetery_numbering drop constraint cemetery_numbering_kind_check;
alter table public.cemetery_numbering add constraint cemetery_numbering_kind_check
  check (kind in ('invoice', 'credit_note', 'receipt', 'rights_document', 'enquiry'));

create or replace function public.cemetery_valid_origins(p_origins text[])
returns boolean
language sql
immutable
set search_path = public
as $$
  select coalesce(bool_and(o ~ '^https://[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+(:[0-9]{2,5})?$'), true)
    from unnest(p_origins) o;
$$;

create table public.cemetery_public_settings (
  org_id uuid primary key references public.organizations(id) on delete restrict,
  id uuid not null default gen_random_uuid() unique,
  public_key text not null unique default encode(extensions.gen_random_bytes(18), 'hex')
    check (public_key ~ '^[0-9a-f]{36}$'),
  enabled boolean not null default false,
  publish_prices boolean not null default false,
  publish_availability boolean not null default false,
  accept_enquiries boolean not null default false,
  accept_reservation_requests boolean not null default false,
  published_cemetery_ids uuid[] not null default '{}' check (cardinality(published_cemetery_ids) <= 50),
  published_package_codes text[] not null default '{}' check (cardinality(published_package_codes) <= 50),
  -- The exact wording shown next to the consent tick box. Client-approved (POPIA); deliberately no default.
  enquiry_consent_text text check (enquiry_consent_text is null or length(btrim(enquiry_consent_text)) between 20 and 2000),
  allowed_origins text[] not null default '{}' check (cardinality(allowed_origins) <= 10),
  enquiry_retention_days integer check (enquiry_retention_days is null or enquiry_retention_days between 30 and 3650),
  portal_enabled boolean not null default false,
  portal_show_burials boolean not null default false,
  mock_payments_enabled boolean not null default false,
  updated_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (public.cemetery_valid_origins(allowed_origins)),
  check (not (accept_enquiries or accept_reservation_requests) or enquiry_consent_text is not null)
);

comment on table public.cemetery_public_settings is
  'Public website and holder-portal switches per organisation (migrations 200/201). Everything defaults to off.';

create table public.cemetery_public_enquiries (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete restrict,
  reference text not null,
  kind text not null check (kind in ('enquiry', 'reservation_request')),
  cemetery_id uuid,
  section_id uuid,
  package_code text check (package_code is null or package_code ~ '^[A-Z0-9][A-Z0-9_-]{0,29}$'),
  graves_wanted integer check (graves_wanted is null or graves_wanted between 1 and 20),
  full_name text not null check (length(btrim(full_name)) between 1 and 200),
  phone_e164 text check (phone_e164 is null or phone_e164 ~ '^\+[1-9][0-9]{7,14}$'),
  email text check (email is null or (length(email) <= 254 and email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$')),
  preferred_channel text not null default 'phone' check (preferred_channel in ('phone', 'whatsapp', 'sms', 'email')),
  message text check (message is null or length(message) <= 2000),
  consent_text text not null,
  consent_given_at timestamptz not null default now(),
  source text not null default 'website' check (source in ('website', 'hosted_form')),
  ip_hash text check (ip_hash is null or ip_hash ~ '^[0-9a-f]{64}$'),
  status text not null default 'new' check (status in ('new', 'in_progress', 'converted', 'closed', 'spam')),
  staff_note text check (staff_note is null or length(staff_note) <= 2000),
  purchaser_id uuid,
  handled_by uuid references auth.users(id) on delete set null,
  handled_at timestamptz,
  anonymised_at timestamptz,
  created_at timestamptz not null default now(),
  unique (id, org_id),
  unique (org_id, reference),
  foreign key (cemetery_id, org_id) references public.cemeteries(id, org_id) on delete restrict,
  foreign key (section_id, org_id) references public.cemetery_sections(id, org_id) on delete restrict,
  foreign key (purchaser_id, org_id) references public.cemetery_purchasers(id, org_id) on delete restrict,
  check (phone_e164 is not null or email is not null or anonymised_at is not null),
  check (status <> 'converted' or purchaser_id is not null),
  check (section_id is null or cemetery_id is not null)
);

create index cemetery_public_enquiries_status_idx on public.cemetery_public_enquiries (org_id, status, created_at desc);
create index cemetery_public_enquiries_ip_idx on public.cemetery_public_enquiries (org_id, ip_hash, created_at)
  where ip_hash is not null;

alter table public.cemetery_public_settings enable row level security;
alter table public.cemetery_public_enquiries enable row level security;

-- Staff read; every write goes through the definer functions below.
create policy cemetery_public_settings_select on public.cemetery_public_settings
  for select to authenticated using (org_id in (select public.cemetery_org_ids('accountant')));
create policy cemetery_public_enquiries_select on public.cemetery_public_enquiries
  for select to authenticated using (org_id in (select public.cemetery_org_ids('accountant')));

revoke all on public.cemetery_public_settings, public.cemetery_public_enquiries from anon, authenticated;
grant select on public.cemetery_public_settings, public.cemetery_public_enquiries to authenticated;

create trigger cemetery_public_settings_audit_trigger after insert or update on public.cemetery_public_settings
  for each row execute function public.cemetery_audit_trigger('id', 'enabled', 'publish_prices', 'publish_availability',
    'accept_enquiries', 'accept_reservation_requests', 'published_cemetery_ids', 'published_package_codes',
    'allowed_origins', 'enquiry_retention_days', 'portal_enabled', 'portal_show_burials', 'mock_payments_enabled');
-- PII-free: the enquirer's name, contact details and message never enter audit_events.
create trigger cemetery_public_enquiries_audit_trigger after insert or update on public.cemetery_public_enquiries
  for each row execute function public.cemetery_audit_trigger('id', 'reference', 'kind', 'status', 'purchaser_id',
    'anonymised_at');

-- The consent record and the request itself never change after submission (only status/handling and anonymisation).
create or replace function public.cemetery_public_enquiries_guard()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.org_id <> old.org_id or new.reference <> old.reference or new.kind <> old.kind
     or new.consent_text <> old.consent_text or new.consent_given_at <> old.consent_given_at
     or new.created_at <> old.created_at or new.source <> old.source
     or new.cemetery_id is distinct from old.cemetery_id or new.section_id is distinct from old.section_id
     or new.package_code is distinct from old.package_code or new.graves_wanted is distinct from old.graves_wanted then
    raise exception 'cemetery_enquiry_immutable: a submitted enquiry cannot be rewritten' using errcode = '42501';
  end if;
  if old.anonymised_at is not null and new.anonymised_at is null then
    raise exception 'cemetery_enquiry_immutable: anonymisation cannot be undone' using errcode = '42501';
  end if;
  if old.anonymised_at is not null
     and (new.full_name <> old.full_name or new.phone_e164 is distinct from old.phone_e164
          or new.email is distinct from old.email or new.message is distinct from old.message
          or new.ip_hash is distinct from old.ip_hash or new.staff_note is distinct from old.staff_note) then
    raise exception 'cemetery_enquiry_immutable: an anonymised enquiry cannot be given personal details again' using errcode = '42501';
  end if;
  if old.anonymised_at is null and new.anonymised_at is null
     and (new.full_name <> old.full_name or new.phone_e164 is distinct from old.phone_e164
          or new.email is distinct from old.email or new.message is distinct from old.message
          or new.ip_hash is distinct from old.ip_hash) then
    raise exception 'cemetery_enquiry_immutable: contact details are only removed by anonymisation' using errcode = '42501';
  end if;
  return new;
end;
$$;

create trigger cemetery_public_enquiries_guard before update on public.cemetery_public_enquiries
  for each row execute function public.cemetery_public_enquiries_guard();

create trigger cemetery_public_enquiries_no_delete before delete on public.cemetery_public_enquiries
  for each row execute function public.cemetery_ledger_immutable();

-- ---------------------------------------------------------------------------------------------------------------
-- Settings (manager+)
-- ---------------------------------------------------------------------------------------------------------------

create or replace function public.cemetery_save_public_settings(p_org_id uuid, p_settings jsonb)
returns public.cemetery_public_settings
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.cemetery_public_settings;
  v_cemeteries uuid[];
  v_codes text[];
  v_origins text[];
begin
  perform public.cemetery_require_role(p_org_id, 'manager');
  if p_settings is null or jsonb_typeof(p_settings) <> 'object' then
    raise exception 'cemetery_invalid_settings: settings must be an object' using errcode = '22023';
  end if;

  v_cemeteries := coalesce(array(select jsonb_array_elements_text(p_settings -> 'published_cemetery_ids'))::uuid[], '{}');
  if exists (select 1 from unnest(v_cemeteries) c
              where not exists (select 1 from public.cemeteries x where x.id = c and x.org_id = p_org_id)) then
    raise exception 'cemetery_invalid_settings: a published cemetery does not belong to this organisation'
      using errcode = '22023';
  end if;
  v_codes := coalesce(array(select upper(btrim(jsonb_array_elements_text(p_settings -> 'published_package_codes')))), '{}');
  if exists (select 1 from unnest(v_codes) c where c !~ '^[A-Z0-9][A-Z0-9_-]{0,29}$') then
    raise exception 'cemetery_invalid_settings: package codes are letters, digits, _ and -' using errcode = '22023';
  end if;
  v_origins := coalesce(array(select lower(rtrim(btrim(jsonb_array_elements_text(p_settings -> 'allowed_origins')), '/'))), '{}');
  if not public.cemetery_valid_origins(v_origins) then
    raise exception 'cemetery_invalid_settings: website origins must look like https://www.example.co.za'
      using errcode = '22023';
  end if;

  insert into public.cemetery_public_settings as s (
    org_id, enabled, publish_prices, publish_availability, accept_enquiries, accept_reservation_requests,
    published_cemetery_ids, published_package_codes, enquiry_consent_text, allowed_origins, enquiry_retention_days,
    portal_enabled, portal_show_burials, mock_payments_enabled, updated_by)
  values (
    p_org_id,
    coalesce((p_settings ->> 'enabled')::boolean, false),
    coalesce((p_settings ->> 'publish_prices')::boolean, false),
    coalesce((p_settings ->> 'publish_availability')::boolean, false),
    coalesce((p_settings ->> 'accept_enquiries')::boolean, false),
    coalesce((p_settings ->> 'accept_reservation_requests')::boolean, false),
    v_cemeteries, v_codes,
    nullif(btrim(p_settings ->> 'enquiry_consent_text'), ''),
    v_origins,
    (p_settings ->> 'enquiry_retention_days')::integer,
    coalesce((p_settings ->> 'portal_enabled')::boolean, false),
    coalesce((p_settings ->> 'portal_show_burials')::boolean, false),
    coalesce((p_settings ->> 'mock_payments_enabled')::boolean, false),
    auth.uid())
  on conflict (org_id) do update set
    enabled = excluded.enabled,
    publish_prices = excluded.publish_prices,
    publish_availability = excluded.publish_availability,
    accept_enquiries = excluded.accept_enquiries,
    accept_reservation_requests = excluded.accept_reservation_requests,
    published_cemetery_ids = excluded.published_cemetery_ids,
    published_package_codes = excluded.published_package_codes,
    enquiry_consent_text = excluded.enquiry_consent_text,
    allowed_origins = excluded.allowed_origins,
    enquiry_retention_days = excluded.enquiry_retention_days,
    portal_enabled = excluded.portal_enabled,
    portal_show_burials = excluded.portal_show_burials,
    mock_payments_enabled = excluded.mock_payments_enabled,
    updated_by = excluded.updated_by,
    updated_at = now()
  returning * into v_row;
  return v_row;
end;
$$;

-- A leaked key is replaced; the old one stops working immediately.
create or replace function public.cemetery_rotate_public_key(p_org_id uuid)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_key text;
begin
  perform public.cemetery_require_role(p_org_id, 'manager');
  update public.cemetery_public_settings
     set public_key = encode(extensions.gen_random_bytes(18), 'hex'), updated_by = auth.uid(), updated_at = now()
   where org_id = p_org_id
  returning public_key into v_key;
  if v_key is null then
    raise exception 'cemetery_public_not_configured: save the website settings first' using errcode = 'P0002';
  end if;
  return v_key;
end;
$$;

-- ---------------------------------------------------------------------------------------------------------------
-- Public functions (service role only; called by the rate-limited Next.js routes)
-- ---------------------------------------------------------------------------------------------------------------

create or replace function public.cemetery_public_settings_for_key(p_public_key text)
returns public.cemetery_public_settings
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_row public.cemetery_public_settings;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'cemetery_forbidden: public functions are called by the server only' using errcode = '42501';
  end if;
  select s.* into v_row
    from public.cemetery_public_settings s
    join public.organizations o on o.id = s.org_id
   where s.public_key = p_public_key and s.enabled and o.cemetery_enabled;
  if not found then
    -- Same answer for an unknown key, a disabled site and a module that is switched off.
    raise exception 'cemetery_public_not_found' using errcode = 'P0002';
  end if;
  return v_row;
end;
$$;

create or replace function public.cemetery_public_catalogue(p_public_key text)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_s public.cemetery_public_settings;
  v_c record;
  v_book uuid;
  v_code text;
  v_quote jsonb;
  v_packages jsonb;
  v_sections jsonb;
  v_out jsonb := '[]'::jsonb;
begin
  v_s := public.cemetery_public_settings_for_key(p_public_key);
  for v_c in
    select c.id, c.name, c.city, c.province
      from public.cemeteries c
     where c.org_id = v_s.org_id and c.id = any (v_s.published_cemetery_ids)
     order by c.name
  loop
    v_packages := null;
    if v_s.publish_prices then
      v_packages := '[]'::jsonb;
      v_book := public.cemetery_active_price_book(v_c.id, null);
      if v_book is not null then
        foreach v_code in array v_s.published_package_codes loop
          continue when not exists (select 1 from public.cemetery_packages p where p.price_book_id = v_book and p.code = v_code);
          v_quote := public.cemetery_price_quote(v_book, jsonb_build_object('packages', jsonb_build_array(jsonb_build_object('code', v_code))));
          v_packages := v_packages || jsonb_build_object(
            'code', v_code,
            'name', (select p.name from public.cemetery_packages p where p.price_book_id = v_book and p.code = v_code),
            'description', (select p.description from public.cemetery_packages p where p.price_book_id = v_book and p.code = v_code),
            'currency', 'ZAR',
            'total', v_quote -> 'gross_total',
            'vat_included', (v_quote ->> 'vat_registered')::boolean,
            'lines', (select coalesce(jsonb_agg(jsonb_build_object('name', l ->> 'name', 'amount', l -> 'gross_amount')), '[]'::jsonb)
                        from jsonb_array_elements(v_quote -> 'lines') l));
        end loop;
      end if;
    end if;

    v_sections := null;
    if v_s.publish_availability then
      select coalesce(jsonb_agg(jsonb_build_object('code', sec.code, 'name', sec.name,
                                                   'available', coalesce(t.total, 0),
                                                   'by_type', coalesce(t.by_type, '{}'::jsonb))
                                order by sec.sort_order, sec.code), '[]'::jsonb)
        into v_sections
        from public.cemetery_sections sec
        left join lateral (select sum(q.n)::integer as total, jsonb_object_agg(q.site_type, q.n) as by_type
                             from (select s2.site_type, count(*) as n
                                     from public.cemetery_sites s2
                                    where s2.section_id = sec.id and s2.sale_status = 'available'
                                      and s2.burial_status = 'unused'
                                    group by s2.site_type) q) t on true
       where sec.cemetery_id = v_c.id;
    end if;

    v_out := v_out || jsonb_build_object('id', v_c.id, 'name', v_c.name, 'city', v_c.city, 'province', v_c.province,
                                         'packages', v_packages, 'sections', v_sections);
  end loop;

  return jsonb_build_object(
    'cemeteries', v_out,
    'accepts_enquiries', v_s.accept_enquiries,
    'accepts_reservation_requests', v_s.accept_reservation_requests,
    'consent_text', case when v_s.accept_enquiries or v_s.accept_reservation_requests then v_s.enquiry_consent_text end,
    'portal_enabled', v_s.portal_enabled);
end;
$$;

create or replace function public.cemetery_public_submit(p_public_key text, p_kind text, p_payload jsonb, p_ip_hash text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_s public.cemetery_public_settings;
  v_cemetery uuid;
  v_section uuid;
  v_code text;
  v_phone text;
  v_email text;
  v_ref text;
begin
  v_s := public.cemetery_public_settings_for_key(p_public_key);
  if p_kind not in ('enquiry', 'reservation_request') then
    raise exception 'cemetery_public_invalid: unknown request type' using errcode = '22023';
  end if;
  if (p_kind = 'enquiry' and not v_s.accept_enquiries)
     or (p_kind = 'reservation_request' and not v_s.accept_reservation_requests) then
    raise exception 'cemetery_public_closed: this cemetery is not accepting these requests online' using errcode = '42501';
  end if;
  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
    raise exception 'cemetery_public_invalid: the request must be an object' using errcode = '22023';
  end if;
  if coalesce((p_payload ->> 'consent')::boolean, false) is not true
     or p_payload ->> 'consent_text' is distinct from v_s.enquiry_consent_text then
    -- The wording the person agreed to must be the wording currently published, word for word.
    raise exception 'cemetery_public_consent: consent to the published wording is required' using errcode = '22023';
  end if;

  v_cemetery := nullif(p_payload ->> 'cemetery_id', '')::uuid;
  if v_cemetery is not null and not (v_cemetery = any (v_s.published_cemetery_ids)) then
    raise exception 'cemetery_public_invalid: unknown cemetery' using errcode = '22023';
  end if;
  if nullif(p_payload ->> 'section_code', '') is not null then
    if v_cemetery is null then
      raise exception 'cemetery_public_invalid: choose the cemetery for that section' using errcode = '22023';
    end if;
    select id into v_section from public.cemetery_sections
     where cemetery_id = v_cemetery and code = upper(p_payload ->> 'section_code');
    if v_section is null then
      raise exception 'cemetery_public_invalid: unknown section' using errcode = '22023';
    end if;
  end if;
  v_code := nullif(upper(btrim(p_payload ->> 'package_code')), '');
  if v_code is not null and not (v_code = any (v_s.published_package_codes)) then
    raise exception 'cemetery_public_invalid: unknown package' using errcode = '22023';
  end if;
  v_phone := nullif(btrim(p_payload ->> 'phone_e164'), '');
  v_email := nullif(lower(btrim(p_payload ->> 'email')), '');
  if v_phone is null and v_email is null then
    raise exception 'cemetery_public_invalid: a phone number or an e-mail address is required' using errcode = '22023';
  end if;

  -- Defence in depth behind the route's rate limiter: per hashed source address and per contact. Concurrent
  -- submissions for one organisation are serialised so the counts cannot be raced.
  perform pg_advisory_xact_lock(hashtextextended('cemetery_public_submit:' || v_s.org_id::text, 0));
  if p_ip_hash is not null and (select count(*) from public.cemetery_public_enquiries
                                  where org_id = v_s.org_id and ip_hash = p_ip_hash
                                    and created_at > now() - interval '1 hour') >= 5 then
    raise exception 'cemetery_public_rate_limited: too many requests, please try again later' using errcode = '53400';
  end if;
  if (select count(*) from public.cemetery_public_enquiries
       where org_id = v_s.org_id and created_at > now() - interval '1 day'
         and ((v_phone is not null and phone_e164 = v_phone) or (v_email is not null and email = v_email))) >= 3 then
    raise exception 'cemetery_public_rate_limited: too many requests, please try again later' using errcode = '53400';
  end if;

  insert into public.cemetery_numbering (org_id, kind, prefix) values (v_s.org_id, 'enquiry', 'ENQ-')
  on conflict (org_id, kind) do nothing;
  v_ref := public.cemetery_next_number(v_s.org_id, 'enquiry');
  insert into public.cemetery_public_enquiries (
    org_id, reference, kind, cemetery_id, section_id, package_code, graves_wanted, full_name, phone_e164, email,
    preferred_channel, message, consent_text, source, ip_hash)
  values (
    v_s.org_id, v_ref, p_kind, v_cemetery, v_section, v_code,
    case when p_kind = 'reservation_request' then coalesce(nullif(p_payload ->> 'graves_wanted', '')::integer, 1) end,
    btrim(p_payload ->> 'full_name'), v_phone, v_email,
    coalesce(nullif(p_payload ->> 'preferred_channel', ''), case when v_phone is null then 'email' else 'phone' end),
    nullif(btrim(p_payload ->> 'message'), ''),
    v_s.enquiry_consent_text,
    coalesce(nullif(p_payload ->> 'source', ''), 'website'),
    p_ip_hash);
  return jsonb_build_object('reference', v_ref, 'kind', p_kind);
end;
$$;

-- ---------------------------------------------------------------------------------------------------------------
-- Staff handling
-- ---------------------------------------------------------------------------------------------------------------

create or replace function public.cemetery_handle_enquiry(p_enquiry_id uuid, p_status text, p_note text default null,
                                                         p_purchaser_id uuid default null)
returns public.cemetery_public_enquiries
language plpgsql
security definer
set search_path = public
as $$
declare
  v_e public.cemetery_public_enquiries;
begin
  select * into v_e from public.cemetery_public_enquiries where id = p_enquiry_id for update;
  if not found then
    raise exception 'cemetery_not_found' using errcode = 'P0002';
  end if;
  perform public.cemetery_require_role(v_e.org_id, 'manager');
  if v_e.status in ('converted', 'closed', 'spam') then
    raise exception 'cemetery_enquiry_finished: this enquiry is already %', v_e.status using errcode = '22023';
  end if;
  if p_status not in ('in_progress', 'converted', 'closed', 'spam') then
    raise exception 'cemetery_enquiry_invalid: unknown status' using errcode = '22023';
  end if;
  if p_status = 'converted' then
    if p_purchaser_id is null or not exists (select 1 from public.cemetery_purchasers
                                              where id = p_purchaser_id and org_id = v_e.org_id) then
      raise exception 'cemetery_enquiry_invalid: name the rights holder this enquiry became' using errcode = '22023';
    end if;
  end if;
  update public.cemetery_public_enquiries
     set status = p_status,
         -- An anonymised enquiry keeps no notes (personal details may not come back).
         staff_note = case when v_e.anonymised_at is null then coalesce(nullif(btrim(p_note), ''), staff_note) end,
         purchaser_id = case when p_status = 'converted' then p_purchaser_id else purchaser_id end,
         handled_by = auth.uid(),
         handled_at = now()
   where id = p_enquiry_id
  returning * into v_e;
  return v_e;
end;
$$;

create or replace function public.cemetery_anonymise_enquiries(p_org_id uuid)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_days integer;
  v_n integer;
begin
  perform public.cemetery_require_role(p_org_id, 'manager');
  select enquiry_retention_days into v_days from public.cemetery_public_settings where org_id = p_org_id;
  if v_days is null then
    return 0; -- no retention period chosen yet: keep everything
  end if;
  update public.cemetery_public_enquiries
     set full_name = '(removed)', phone_e164 = null, email = null, message = null, ip_hash = null, staff_note = null,
         anonymised_at = now()
   where org_id = p_org_id and anonymised_at is null
     -- Finished enquiries after the retention period; enquiries nobody ever handled after the same period too.
     and created_at < now() - make_interval(days => v_days);
  get diagnostics v_n = row_count;
  return v_n;
end;
$$;

-- ---------------------------------------------------------------------------------------------------------------
-- Operations summary (accountant+: everyone who can read the cemetery module)
-- ---------------------------------------------------------------------------------------------------------------

create or replace function public.cemetery_operations_summary(p_org_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_today date := public.cemetery_today();
begin
  perform public.cemetery_require_role(p_org_id, 'accountant');
  return jsonb_build_object(
    'today', v_today,
    'bookings_requested', (select count(*) from public.cemetery_burial_bookings
                            where org_id = p_org_id and status = 'requested'),
    'burials_today', (select coalesce(jsonb_agg(jsonb_build_object(
                         'id', b.id, 'reference', b.reference, 'deceased_name', b.deceased_name, 'starts_at', b.starts_at,
                         'status', b.status, 'site_id', b.site_id, 'site_reference', s.reference) order by b.starts_at), '[]'::jsonb)
                       from public.cemetery_burial_bookings b
                       left join public.cemetery_sites s on s.id = b.site_id
                      where b.org_id = p_org_id and b.status in ('requested', 'confirmed')
                        and (b.starts_at at time zone 'Africa/Johannesburg')::date = v_today),
    'upcoming_bookings', (select coalesce(jsonb_agg(x order by x ->> 'starts_at'), '[]'::jsonb) from (
                            select jsonb_build_object('id', b.id, 'reference', b.reference, 'deceased_name', b.deceased_name,
                                     'starts_at', b.starts_at, 'status', b.status, 'urgent', b.urgent,
                                     'site_id', b.site_id, 'site_reference', s.reference) x
                              from public.cemetery_burial_bookings b
                              left join public.cemetery_sites s on s.id = b.site_id
                             where b.org_id = p_org_id and b.status in ('requested', 'confirmed')
                               and (b.starts_at at time zone 'Africa/Johannesburg')::date between v_today + 1 and v_today + 7
                             order by b.starts_at limit 8) u),
    'tasks_overdue', (select count(*) from public.cemetery_tasks
                       where org_id = p_org_id and status = 'open' and due_at < now()),
    'tasks_due_today', (select count(*) from public.cemetery_tasks
                         where org_id = p_org_id and status = 'open'
                           and (due_at at time zone 'Africa/Johannesburg')::date = v_today),
    'transfers_requested', (select count(*) from public.cemetery_rights_transfers
                             where org_id = p_org_id and status = 'requested'),
    'documents_unverified', (select count(*) from public.cemetery_documents
                              where org_id = p_org_id and verification_status = 'unverified' and not superseded),
    'payments_without_evidence', (select count(*) from public.cemetery_payments p
                                   join public.cemetery_sales s on s.id = p.sale_id
                                  where p.org_id = p_org_id and s.status = 'active'
                                    and not exists (select 1 from public.cemetery_payment_evidence e where e.payment_id = p.id)),
    'bank_lines_unmatched', (select count(*) from public.cemetery_bank_transactions
                              where org_id = p_org_id and status = 'unmatched' and amount > 0),
    'bank_lines_suggested', (select count(*) from public.cemetery_bank_transactions
                              where org_id = p_org_id and status = 'unmatched' and amount > 0
                                and suggested_purchaser_id is not null),
    'invoices_overdue', (select jsonb_build_object('count', count(*), 'amount', coalesce(sum(outstanding), 0))
                          from public.cemetery_invoice_balances
                         where org_id = p_org_id and kind = 'invoice' and status = 'issued'
                           and outstanding > 0 and due_date < v_today),
    'overdue_list', (select coalesce(jsonb_agg(x order by (x ->> 'due_date')), '[]'::jsonb) from (
                       select jsonb_build_object('invoice_id', ib.invoice_id, 'number', ib.number,
                                'purchaser_id', ib.purchaser_id, 'holder', h.full_name, 'due_date', ib.due_date,
                                'outstanding', ib.outstanding, 'days_overdue', v_today - ib.due_date) x
                         from public.cemetery_invoice_balances ib
                         join public.cemetery_purchasers h on h.id = ib.purchaser_id
                        where ib.org_id = p_org_id and ib.kind = 'invoice' and ib.status = 'issued'
                          and ib.outstanding > 0 and ib.due_date < v_today
                        order by ib.due_date limit 8) o),
    'reservations_expiring', (select count(*) from public.cemetery_sites
                               where org_id = p_org_id and sale_status = 'reserved' and reserved_until is not null
                                 and reserved_until between v_today and v_today + 14),
    'reservations_lapsed', (select count(*) from public.cemetery_sites
                             where org_id = p_org_id and sale_status = 'reserved' and reserved_until < v_today),
    'conversations_handover', (select count(*) from public.cemetery_conversations
                                where org_id = p_org_id and state = 'handover'),
    'messages_failed_7d', (select count(*) from public.cemetery_messages
                            where org_id = p_org_id and status = 'failed' and created_at > now() - interval '7 days'),
    'messages_queued', (select count(*) from public.cemetery_messages
                         where org_id = p_org_id and status in ('queued', 'sending')),
    'enquiries_new', (select count(*) from public.cemetery_public_enquiries
                       where org_id = p_org_id and status = 'new' and kind = 'enquiry'),
    'reservation_requests_new', (select count(*) from public.cemetery_public_enquiries
                                  where org_id = p_org_id and status = 'new' and kind = 'reservation_request'),
    'maintenance_plans_active', (select count(*) from public.cemetery_maintenance_plans
                                  where org_id = p_org_id and status = 'active'),
    'last_billing_run', (select max(created_at) from public.cemetery_billing_runs where org_id = p_org_id),
    'available_sites', (select count(*) from public.cemetery_sites
                         where org_id = p_org_id and sale_status = 'available' and burial_status = 'unused')
  );
end;
$$;

-- ---------------------------------------------------------------------------------------------------------------
-- Grants
-- ---------------------------------------------------------------------------------------------------------------

revoke all on function public.cemetery_valid_origins(text[]) from public, anon;
grant execute on function public.cemetery_valid_origins(text[]) to authenticated, service_role;

do $$
declare
  f text;
begin
  foreach f in array array[
    'public.cemetery_public_settings_for_key(text)',
    'public.cemetery_public_catalogue(text)',
    'public.cemetery_public_submit(text, text, jsonb, text)'] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
  foreach f in array array[
    'public.cemetery_save_public_settings(uuid, jsonb)',
    'public.cemetery_rotate_public_key(uuid)',
    'public.cemetery_handle_enquiry(uuid, text, text, uuid)',
    'public.cemetery_anonymise_enquiries(uuid)',
    'public.cemetery_operations_summary(uuid)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated, service_role', f);
  end loop;
end $$;
