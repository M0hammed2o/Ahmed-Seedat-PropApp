-- Cemetery customers and families, consent records and transfers of burial rights
-- (docs/cemetery-v2/CUSTOMERS_AND_TRANSFERS.md).
--
-- * Rights holders (cemetery_purchasers, migration 184) gain contact preferences: an E.164 phone for messaging, a
--   preferred language and channel, and an optional date of birth used only for consented birthday messages.
-- * cemetery_people: family members, beneficiaries, authorised representatives and next of kin linked to a holder.
--   One person may carry several roles.
-- * cemetery_consents: an append-only ledger of consent decisions per holder or person, per channel and purpose. The
--   latest decision wins (view cemetery_consent_current). No row means no consent, except for 'transactional'
--   messages about the customer's own grave, booking or account, which later slices still send only to a known
--   number and never to an opted-out one.
-- * Transfers: the holder of a grave's rights can change (sale, inheritance, gift) without re-pointing the original
--   sale, which migration 184 keeps immutable. cemetery_sales.holder_purchaser_id is the CURRENT holder (it starts as
--   the purchaser), and changes only through an approved cemetery_rights_transfers row. Approval is four-eyes:
--   whoever requested a transfer cannot approve it. Every approval is logged in the site history
--   ('rights_transferred').
--
-- Same isolation model as 184: org_id everywhere, composite foreign keys, RLS through cemetery_org_ids()
-- (read accountant+, write manager+). Nothing is deleted: people are archived, consent is withdrawn by a new row.
-- Additive only. Rollback: supabase/rollback/20260101000192_down.sql.

-- ---------------------------------------------------------------------------------------------------------------
-- Holder contact preferences
-- ---------------------------------------------------------------------------------------------------------------

alter table public.cemetery_purchasers
  add column phone_e164 text check (phone_e164 is null or phone_e164 ~ '^\+[1-9][0-9]{7,14}$'),
  add column preferred_language text not null default 'en' check (preferred_language in ('en', 'zu')),
  add column preferred_channel text not null default 'none'
    check (preferred_channel in ('whatsapp', 'sms', 'email', 'none')),
  add column date_of_birth date check (date_of_birth is null or date_of_birth > date '1900-01-01'),
  add column archived_at timestamptz;

create index cemetery_purchasers_phone_idx on public.cemetery_purchasers (org_id, phone_e164) where phone_e164 is not null;

-- ---------------------------------------------------------------------------------------------------------------
-- Family members, beneficiaries, representatives
-- ---------------------------------------------------------------------------------------------------------------

create table public.cemetery_people (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete restrict,
  purchaser_id uuid not null,
  full_name text not null check (length(btrim(full_name)) between 1 and 200),
  relationship text check (relationship is null or length(relationship) <= 80),
  roles text[] not null default '{family}'
    check (cardinality(roles) between 1 and 4
           and roles <@ array['family', 'beneficiary', 'authorised_representative', 'next_of_kin']::text[]),
  phone_e164 text check (phone_e164 is null or phone_e164 ~ '^\+[1-9][0-9]{7,14}$'),
  email text check (email is null or (length(email) <= 254 and email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$')),
  preferred_language text not null default 'en' check (preferred_language in ('en', 'zu')),
  date_of_birth date check (date_of_birth is null or date_of_birth > date '1900-01-01'),
  notes text check (notes is null or length(notes) <= 2000),
  archived_at timestamptz,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, org_id),
  foreign key (purchaser_id, org_id) references public.cemetery_purchasers(id, org_id) on delete restrict
);

create index cemetery_people_purchaser_idx on public.cemetery_people (purchaser_id);

create trigger set_cemetery_people_updated_at before update on public.cemetery_people
  for each row execute function public.set_updated_at();

-- A person cannot move to another holder (create a new person instead): keeps the audit trail meaningful.
create or replace function public.cemetery_people_guard()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.purchaser_id <> old.purchaser_id or new.org_id <> old.org_id then
    raise exception 'cemetery_person_immutable: a family member cannot move to another rights holder' using errcode = '22023';
  end if;
  return new;
end;
$$;

create trigger cemetery_people_guard before update on public.cemetery_people
  for each row execute function public.cemetery_people_guard();

-- ---------------------------------------------------------------------------------------------------------------
-- Consent ledger
-- ---------------------------------------------------------------------------------------------------------------

create table public.cemetery_consents (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete restrict,
  purchaser_id uuid,
  person_id uuid,
  channel text not null check (channel in ('sms', 'whatsapp', 'email')),
  purpose text not null check (purpose in ('reminders', 'remembrance', 'birthday', 'marketing', 'surveys')),
  granted boolean not null,
  source text not null check (source in ('staff', 'paper_form', 'web', 'whatsapp', 'sms', 'import', 'opt_out_keyword')),
  evidence text check (evidence is null or length(evidence) <= 500),
  recorded_by uuid references auth.users(id) on delete set null,
  -- clock time (not transaction time) plus an always-increasing sequence: decisions recorded in the same
  -- transaction (e.g. a grant then a STOP) still have a strict order.
  recorded_at timestamptz not null default clock_timestamp(),
  seq bigint generated always as identity,
  foreign key (purchaser_id, org_id) references public.cemetery_purchasers(id, org_id) on delete restrict,
  foreign key (person_id, org_id) references public.cemetery_people(id, org_id) on delete restrict,
  check ((purchaser_id is null) <> (person_id is null))
);

create index cemetery_consents_subject_idx on public.cemetery_consents (org_id, purchaser_id, person_id, channel, purpose, recorded_at desc);

-- Who recorded a decision and when are set by the server, never by the client (a future-dated grant must not be able
-- to outrank a later opt-out).
create or replace function public.cemetery_consents_stamp()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  new.recorded_at := clock_timestamp();
  new.recorded_by := auth.uid();
  return new;
end;
$$;

create trigger cemetery_consents_stamp before insert on public.cemetery_consents
  for each row execute function public.cemetery_consents_stamp();

-- Consent is a ledger: rows are never edited or removed.
create or replace function public.cemetery_consents_immutable()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  raise exception 'cemetery_consent_immutable: consent records cannot be changed; record a new decision instead'
    using errcode = '22023';
end;
$$;

create trigger cemetery_consents_immutable before update or delete on public.cemetery_consents
  for each row execute function public.cemetery_consents_immutable();

-- The current decision per subject, channel and purpose (security_invoker: the caller's RLS applies).
create view public.cemetery_consent_current with (security_invoker = true) as
select distinct on (org_id, coalesce(purchaser_id, person_id), channel, purpose)
       org_id, purchaser_id, person_id, channel, purpose, granted, source, recorded_at
  from public.cemetery_consents
 order by org_id, coalesce(purchaser_id, person_id), channel, purpose, seq desc;

-- True when the subject's latest decision for this channel and purpose is a grant.
create or replace function public.cemetery_has_consent(
  p_purchaser_id uuid,
  p_person_id uuid,
  p_channel text,
  p_purpose text
)
returns boolean
language sql
stable
security invoker
set search_path = public
as $$
  select coalesce((
    select c.granted
      from public.cemetery_consents c
     where c.channel = p_channel and c.purpose = p_purpose
       and ((p_purchaser_id is not null and c.purchaser_id = p_purchaser_id)
            or (p_person_id is not null and c.person_id = p_person_id))
     order by c.seq desc
     limit 1), false);
$$;

-- ---------------------------------------------------------------------------------------------------------------
-- Current rights holder and transfers
-- ---------------------------------------------------------------------------------------------------------------

alter table public.cemetery_sales add column holder_purchaser_id uuid;
update public.cemetery_sales set holder_purchaser_id = purchaser_id where holder_purchaser_id is null;
alter table public.cemetery_sales alter column holder_purchaser_id set not null;
alter table public.cemetery_sales
  add constraint cemetery_sales_holder_fk foreign key (holder_purchaser_id, org_id)
    references public.cemetery_purchasers(id, org_id) on delete restrict;
create index cemetery_sales_holder_idx on public.cemetery_sales (holder_purchaser_id);

-- New sales start with the purchaser as holder; afterwards only an approved transfer may change the holder.
create or replace function public.cemetery_sales_holder_guard()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if TG_OP = 'INSERT' then
    new.holder_purchaser_id := new.purchaser_id;
    return new;
  end if;
  -- The setting names the transfer being applied; it must be a real approved transfer of this sale to this holder,
  -- so a forged setting cannot change the holder.
  if new.holder_purchaser_id is distinct from old.holder_purchaser_id and not exists (
       select 1 from public.cemetery_rights_transfers t
        where t.id::text = coalesce(current_setting('cemetery.transfer_id', true), '')
          and t.sale_id = new.id and t.status = 'approved'
          and t.from_purchaser_id = old.holder_purchaser_id and t.to_purchaser_id = new.holder_purchaser_id
          and t.id = (select l.id from public.cemetery_rights_transfers l
                       where l.sale_id = new.id and l.status = 'approved'
                       order by l.decided_at desc, l.id desc limit 1)) then
    raise exception 'cemetery_holder_requires_transfer: the rights holder changes only through an approved transfer'
      using errcode = '22023';
  end if;
  return new;
end;
$$;

create trigger cemetery_sales_holder_guard before insert or update on public.cemetery_sales
  for each row execute function public.cemetery_sales_holder_guard();

create table public.cemetery_rights_transfers (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete restrict,
  sale_id uuid not null,
  from_purchaser_id uuid not null,
  to_purchaser_id uuid not null,
  reason text not null check (reason in ('sale', 'inheritance', 'gift', 'correction', 'other')),
  effective_date date not null,
  notes text check (notes is null or length(notes) <= 2000),
  status text not null default 'requested' check (status in ('requested', 'approved', 'rejected', 'cancelled')),
  requested_by uuid references auth.users(id) on delete set null,
  requested_at timestamptz not null default now(),
  decided_by uuid references auth.users(id) on delete set null,
  decided_at timestamptz,
  decision_note text check (decision_note is null or length(decision_note) <= 2000),
  unique (id, org_id),
  foreign key (sale_id, org_id) references public.cemetery_sales(id, org_id) on delete restrict,
  foreign key (from_purchaser_id, org_id) references public.cemetery_purchasers(id, org_id) on delete restrict,
  foreign key (to_purchaser_id, org_id) references public.cemetery_purchasers(id, org_id) on delete restrict,
  check (from_purchaser_id <> to_purchaser_id),
  check ((status = 'requested') = (decided_at is null))
);

-- At most one open request per sale.
create unique index cemetery_rights_transfers_one_open on public.cemetery_rights_transfers (sale_id) where status = 'requested';

-- Transfers are written only by the functions below (no direct INSERT/UPDATE grant), so every rule holds.
alter table public.cemetery_site_events drop constraint cemetery_site_events_event_type_check;
alter table public.cemetery_site_events add constraint cemetery_site_events_event_type_check
  check (event_type in ('reserved', 'reservation_released', 'reservation_expired', 'reservation_extended',
                        'reservation_hold_set', 'reservation_hold_cleared', 'sold', 'sale_cancelled', 'withdrawn',
                        'returned_to_sale', 'burial', 'rights_transferred'));

create or replace function public.cemetery_request_transfer(
  p_sale_id uuid,
  p_to_purchaser_id uuid,
  p_reason text,
  p_effective_date date default null,
  p_notes text default null
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_sale public.cemetery_sales%rowtype;
  v_id uuid;
begin
  select * into v_sale from public.cemetery_sales where id = p_sale_id;
  if not found or v_sale.org_id not in (select public.cemetery_org_ids('manager')) then
    raise exception 'cemetery_sale_not_found' using errcode = 'P0002';
  end if;
  if v_sale.status <> 'active' then
    raise exception 'cemetery_sale_not_active: only the rights of an active sale can be transferred' using errcode = '22023';
  end if;
  if not exists (select 1 from public.cemetery_purchasers where id = p_to_purchaser_id and org_id = v_sale.org_id) then
    raise exception 'cemetery_purchaser_not_found' using errcode = 'P0002';
  end if;
  if coalesce(p_effective_date, public.cemetery_today()) > public.cemetery_today() then
    raise exception 'cemetery_future_date: a transfer can only be recorded once it has happened' using errcode = '22023';
  end if;
  if p_to_purchaser_id = v_sale.holder_purchaser_id then
    raise exception 'cemetery_transfer_same_holder: this person already holds the rights' using errcode = '22023';
  end if;
  insert into public.cemetery_rights_transfers (org_id, sale_id, from_purchaser_id, to_purchaser_id, reason,
                                                effective_date, notes, requested_by)
  values (v_sale.org_id, v_sale.id, v_sale.holder_purchaser_id, p_to_purchaser_id, p_reason,
          coalesce(p_effective_date, public.cemetery_today()), p_notes, auth.uid())
  returning id into v_id;
  return v_id;
exception when unique_violation then
  raise exception 'cemetery_transfer_already_open: this grave already has a transfer waiting for a decision'
    using errcode = '22023';
end;
$$;

create or replace function public.cemetery_decide_transfer(p_transfer_id uuid, p_approve boolean, p_note text default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_t public.cemetery_rights_transfers%rowtype;
  v_sale public.cemetery_sales%rowtype;
begin
  select * into v_t from public.cemetery_rights_transfers where id = p_transfer_id for update;
  if not found or v_t.org_id not in (select public.cemetery_org_ids('manager')) then
    raise exception 'cemetery_transfer_not_found' using errcode = 'P0002';
  end if;
  if v_t.status <> 'requested' then
    raise exception 'cemetery_transfer_decided: this transfer has already been decided' using errcode = '22023';
  end if;
  if p_approve and v_t.requested_by is not distinct from auth.uid() then
    raise exception 'cemetery_transfer_four_eyes: a transfer must be approved by someone other than the person who requested it'
      using errcode = '22023';
  end if;
  select * into v_sale from public.cemetery_sales where id = v_t.sale_id for update;
  if p_approve and (v_sale.status <> 'active' or v_sale.holder_purchaser_id <> v_t.from_purchaser_id) then
    raise exception 'cemetery_transfer_stale: the grave''s rights changed since this transfer was requested'
      using errcode = '22023';
  end if;

  update public.cemetery_rights_transfers
     set status = case when p_approve then 'approved' else 'rejected' end,
         decided_by = auth.uid(), decided_at = now(), decision_note = p_note
   where id = v_t.id;

  if p_approve then
    perform set_config('cemetery.transfer_id', v_t.id::text, true);
    update public.cemetery_sales set holder_purchaser_id = v_t.to_purchaser_id where id = v_sale.id;
    perform set_config('cemetery.transfer_id', '', true);
    insert into public.cemetery_site_events (org_id, site_id, event_type, event_date, sale_id, purchaser_id, notes, actor_user_id)
    values (v_sale.org_id, v_sale.site_id, 'rights_transferred',
            greatest(v_t.effective_date,
                     coalesce((select max(e.event_date) from public.cemetery_site_events e where e.site_id = v_sale.site_id),
                              v_t.effective_date)),
            v_sale.id, v_t.to_purchaser_id, 'Rights transferred (' || v_t.reason || ')', auth.uid());
  end if;
  return jsonb_build_object('transfer_id', v_t.id, 'status', case when p_approve then 'approved' else 'rejected' end);
end;
$$;

create or replace function public.cemetery_cancel_transfer(p_transfer_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_t public.cemetery_rights_transfers%rowtype;
begin
  select * into v_t from public.cemetery_rights_transfers where id = p_transfer_id for update;
  if not found or v_t.org_id not in (select public.cemetery_org_ids('manager')) then
    raise exception 'cemetery_transfer_not_found' using errcode = 'P0002';
  end if;
  if v_t.status <> 'requested' then
    raise exception 'cemetery_transfer_decided: this transfer has already been decided' using errcode = '22023';
  end if;
  update public.cemetery_rights_transfers set status = 'cancelled', decided_by = auth.uid(), decided_at = now()
   where id = v_t.id;
end;
$$;

-- ---------------------------------------------------------------------------------------------------------------
-- Audit, RLS, privileges
-- ---------------------------------------------------------------------------------------------------------------

create trigger cemetery_people_audit_trigger after insert or update on public.cemetery_people
  for each row execute function public.cemetery_audit_trigger('id', 'purchaser_id', 'roles', 'archived_at');
create trigger cemetery_consents_audit_trigger after insert on public.cemetery_consents
  for each row execute function public.cemetery_audit_trigger('id', 'purchaser_id', 'person_id', 'channel', 'purpose', 'granted', 'source');
create trigger cemetery_rights_transfers_audit_trigger after insert or update on public.cemetery_rights_transfers
  for each row execute function public.cemetery_audit_trigger('id', 'sale_id', 'from_purchaser_id', 'to_purchaser_id', 'reason', 'status', 'effective_date');
drop trigger if exists cemetery_sales_audit_trigger on public.cemetery_sales;
create trigger cemetery_sales_audit_trigger after insert or update or delete on public.cemetery_sales
  for each row execute function public.cemetery_audit_trigger('id', 'sale_number', 'site_id', 'purchaser_id', 'holder_purchaser_id', 'price', 'status', 'is_demo');

alter table public.cemetery_people enable row level security;
alter table public.cemetery_consents enable row level security;
alter table public.cemetery_rights_transfers enable row level security;

create policy cemetery_people_select_accountant_plus on public.cemetery_people
  for select to authenticated using (org_id in (select public.cemetery_org_ids('accountant')));
create policy cemetery_people_insert_manager_plus on public.cemetery_people
  for insert to authenticated with check (org_id in (select public.cemetery_org_ids('manager')));
create policy cemetery_people_update_manager_plus on public.cemetery_people
  for update to authenticated using (org_id in (select public.cemetery_org_ids('manager')))
  with check (org_id in (select public.cemetery_org_ids('manager')));

create policy cemetery_consents_select_accountant_plus on public.cemetery_consents
  for select to authenticated using (org_id in (select public.cemetery_org_ids('accountant')));
create policy cemetery_consents_insert_manager_plus on public.cemetery_consents
  for insert to authenticated with check (org_id in (select public.cemetery_org_ids('manager')));

create policy cemetery_rights_transfers_select_accountant_plus on public.cemetery_rights_transfers
  for select to authenticated using (org_id in (select public.cemetery_org_ids('accountant')));

revoke all on public.cemetery_people, public.cemetery_consents, public.cemetery_rights_transfers,
  public.cemetery_consent_current from authenticated, anon;
grant select, insert, update on public.cemetery_people to authenticated;
grant select, insert on public.cemetery_consents to authenticated;
grant select on public.cemetery_rights_transfers, public.cemetery_consent_current to authenticated;
grant all on public.cemetery_people, public.cemetery_consents, public.cemetery_rights_transfers,
  public.cemetery_consent_current to service_role;

revoke all on function public.cemetery_has_consent(uuid, uuid, text, text) from public, anon;
revoke all on function public.cemetery_request_transfer(uuid, uuid, text, date, text) from public, anon;
revoke all on function public.cemetery_decide_transfer(uuid, boolean, text) from public, anon;
revoke all on function public.cemetery_cancel_transfer(uuid) from public, anon;
grant execute on function public.cemetery_has_consent(uuid, uuid, text, text) to authenticated, service_role;
grant execute on function public.cemetery_request_transfer(uuid, uuid, text, date, text) to authenticated, service_role;
grant execute on function public.cemetery_decide_transfer(uuid, boolean, text) to authenticated, service_role;
grant execute on function public.cemetery_cancel_transfer(uuid) to authenticated, service_role;
