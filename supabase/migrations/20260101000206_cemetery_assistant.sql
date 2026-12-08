-- Cemetery customer assistant, database side (owner brief 2026-11-18, item 4). The assistant answers only from these
-- service-role functions and the existing price, slot and ledger functions; it never writes facts of its own.
--   * Languages: a registry instead of hard-coded ('en', 'zu') checks, so another language is a row plus a reviewed
--     message catalogue in the app. isiZulu stays marked as needing a native speaker's review.
--   * Verification before account details: balances, graves and maintenance charges are shared only after the
--     customer has (1) written from the phone number on record for a current customer and (2) named a grave they hold.
--     A verification lasts 30 minutes; five wrong answers lock it for 24 hours. A number match alone is not enough.
--   * Enquiries from WhatsApp / SMS land in the same enquiry queue as the website's (source 'whatsapp' / 'sms').
--   * Burial bookings that arrive by message are always REQUESTS for staff to approve, even when the cemetery uses
--     automatic scheduling for its website: an assistant never confirms a burial.
--   * Assistant mode per organisation: 'rules' (deterministic keyword assistant, the default) or 'ai' (a language
--     model chooses which tool to call, metered and capped by migration 204). The model must be priced.
-- Rollback: supabase/rollback/20260101000206_down.sql.

-- ---------------------------------------------------------------------------------------------------------------
-- Languages
-- ---------------------------------------------------------------------------------------------------------------
create table public.cemetery_languages (
  code text primary key check (code ~ '^[a-z]{2,3}$'),
  name text not null check (length(btrim(name)) between 1 and 60),
  review_status text not null check (review_status in ('approved', 'needs_native_review')),
  created_at timestamptz not null default now()
);
insert into public.cemetery_languages (code, name, review_status) values
  ('en', 'English', 'approved'),
  ('zu', 'isiZulu', 'needs_native_review');
alter table public.cemetery_languages enable row level security;
create policy cemetery_languages_read on public.cemetery_languages for select to authenticated using (true);
revoke all on public.cemetery_languages from anon, authenticated;
grant select on public.cemetery_languages to authenticated;
grant all on public.cemetery_languages to service_role;

alter table public.cemetery_conversations drop constraint if exists cemetery_conversations_language_check,
  add constraint cemetery_conversations_language_fk foreign key (language) references public.cemetery_languages(code);
alter table public.cemetery_message_templates drop constraint if exists cemetery_message_templates_language_check,
  add constraint cemetery_message_templates_language_fk foreign key (language) references public.cemetery_languages(code);
alter table public.cemetery_purchasers drop constraint if exists cemetery_purchasers_preferred_language_check,
  add constraint cemetery_purchasers_preferred_language_fk foreign key (preferred_language) references public.cemetery_languages(code);
alter table public.cemetery_people drop constraint if exists cemetery_people_preferred_language_check,
  add constraint cemetery_people_preferred_language_fk foreign key (preferred_language) references public.cemetery_languages(code);
alter table public.cemetery_messaging_settings drop constraint if exists cemetery_messaging_settings_assistant_languages_check;

-- ---------------------------------------------------------------------------------------------------------------
-- Assistant settings
-- ---------------------------------------------------------------------------------------------------------------
alter table public.cemetery_messaging_settings
  add column assistant_mode text not null default 'rules' check (assistant_mode in ('rules', 'ai')),
  add column assistant_model text;

create or replace function public.cemetery_messaging_settings_guard()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if exists (select 1 from unnest(new.assistant_languages) l where l not in (select code from public.cemetery_languages)) then
    raise exception 'cemetery_invalid_language: the assistant can only use registered languages' using errcode = '22023';
  end if;
  if new.assistant_mode = 'ai' and (new.assistant_model is null
       or not exists (select 1 from public.ai_model_prices where model = new.assistant_model)) then
    raise exception 'cemetery_assistant_model_unpriced: choose a model with a recorded price before switching AI on'
      using errcode = '22023';
  end if;
  return new;
end;
$$;
create trigger cemetery_messaging_settings_guard before insert or update on public.cemetery_messaging_settings
  for each row execute function public.cemetery_messaging_settings_guard();

-- Conversation language: any registered language (replaces 197's en/zu check in the function).
create or replace function public.cemetery_set_conversation(
  p_conversation_id uuid, p_state text default null, p_assigned_to uuid default null, p_language text default null
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_c public.cemetery_conversations%rowtype;
begin
  select * into v_c from public.cemetery_conversations where id = p_conversation_id for update;
  if not found then
    raise exception 'cemetery_conversation_not_found' using errcode = 'P0002';
  end if;
  perform public.cemetery_require_role(v_c.org_id, 'manager');
  if p_state is not null and p_state not in ('assistant', 'handover', 'closed') then
    raise exception 'cemetery_invalid_conversation_state: unknown state' using errcode = '22023';
  end if;
  if p_language is not null and not exists (select 1 from public.cemetery_languages where code = p_language) then
    raise exception 'cemetery_invalid_language: not a registered language' using errcode = '22023';
  end if;
  if p_assigned_to is not null and not exists (
       select 1 from public.organization_members where org_id = v_c.org_id and user_id = p_assigned_to and status = 'active') then
    raise exception 'cemetery_assignee_not_member: conversations can only be assigned to staff of this organisation' using errcode = '22023';
  end if;
  update public.cemetery_conversations
     set state = coalesce(p_state, state), assigned_to = coalesce(p_assigned_to, assigned_to), language = coalesce(p_language, language)
   where id = v_c.id;
end;
$$;

-- ---------------------------------------------------------------------------------------------------------------
-- Verification before account details
-- ---------------------------------------------------------------------------------------------------------------
alter table public.cemetery_conversations
  add column verified_at timestamptz,
  add column verify_failures integer not null default 0 check (verify_failures >= 0),
  add column verify_locked_until timestamptz;

create or replace function public.cemetery_assistant_require_service()
returns void
language plpgsql
set search_path = public
as $$
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'cemetery_forbidden: assistant functions are for the server only' using errcode = '42501';
  end if;
end;
$$;

-- {verified, reason}: reason in ('verified', 'no_customer_record', 'locked', 'not_a_grave_you_hold').
create or replace function public.cemetery_assistant_verify(p_conversation_id uuid, p_site_reference text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_c public.cemetery_conversations%rowtype;
  v_ok boolean;
begin
  perform public.cemetery_assistant_require_service();
  select * into v_c from public.cemetery_conversations where id = p_conversation_id for update;
  if not found then
    raise exception 'cemetery_conversation_not_found' using errcode = 'P0002';
  end if;
  if v_c.verify_locked_until is not null and v_c.verify_locked_until > now() then
    return jsonb_build_object('verified', false, 'reason', 'locked');
  end if;
  if v_c.purchaser_id is null or exists (select 1 from public.cemetery_purchasers where id = v_c.purchaser_id and archived_at is not null) then
    return jsonb_build_object('verified', false, 'reason', 'no_customer_record');
  end if;
  select exists (
    select 1 from public.cemetery_sales s join public.cemetery_sites t on t.id = s.site_id
     where s.org_id = v_c.org_id and s.status = 'active' and s.holder_purchaser_id = v_c.purchaser_id
       and upper(t.reference) = upper(btrim(coalesce(p_site_reference, '')))
  ) into v_ok;
  if v_ok then
    update public.cemetery_conversations
       set verified_holder_id = v_c.purchaser_id, verified_at = now(), verify_failures = 0, verify_locked_until = null
     where id = v_c.id;
    return jsonb_build_object('verified', true, 'reason', 'verified');
  end if;
  update public.cemetery_conversations
     set verify_failures = verify_failures + 1,
         verify_locked_until = case when verify_failures + 1 >= 5 then now() + interval '24 hours' end,
         verified_holder_id = null, verified_at = null
   where id = v_c.id;
  return jsonb_build_object('verified', false, 'reason', 'not_a_grave_you_hold');
end;
$$;

-- The verified customer for this conversation, or null (expired after 30 minutes, or the number no longer matches).
create or replace function public.cemetery_assistant_verified_holder(p_conversation_id uuid)
returns uuid
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_c public.cemetery_conversations%rowtype;
begin
  perform public.cemetery_assistant_require_service();
  select * into v_c from public.cemetery_conversations where id = p_conversation_id;
  if not found or v_c.verified_holder_id is null or v_c.verified_at < now() - interval '30 minutes'
     or v_c.verified_holder_id is distinct from v_c.purchaser_id
     or exists (select 1 from public.cemetery_purchasers where id = v_c.verified_holder_id and archived_at is not null) then
    return null;
  end if;
  return v_c.verified_holder_id;
end;
$$;

-- ---------------------------------------------------------------------------------------------------------------
-- Enquiries by message
-- ---------------------------------------------------------------------------------------------------------------
alter table public.cemetery_public_enquiries drop constraint if exists cemetery_public_enquiries_source_check,
  add constraint cemetery_public_enquiries_source_check check (source in ('website', 'hosted_form', 'whatsapp', 'sms'));

create or replace function public.cemetery_assistant_enquiry(
  p_conversation_id uuid, p_kind text, p_full_name text, p_message text, p_package_code text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_c public.cemetery_conversations%rowtype;
  v_ref text;
  v_code text := nullif(upper(btrim(coalesce(p_package_code, ''))), '');
begin
  perform public.cemetery_assistant_require_service();
  select * into v_c from public.cemetery_conversations where id = p_conversation_id;
  if not found then
    raise exception 'cemetery_conversation_not_found' using errcode = 'P0002';
  end if;
  if v_c.channel not in ('whatsapp', 'sms') or v_c.address !~ '^\+[1-9][0-9]{7,14}$' then
    raise exception 'cemetery_public_invalid: enquiries by message need a phone number' using errcode = '22023';
  end if;
  if p_kind not in ('enquiry', 'reservation_request') or length(btrim(coalesce(p_full_name, ''))) not between 1 and 200
     or length(coalesce(p_message, '')) > 2000 then
    raise exception 'cemetery_public_invalid: give a name and a short message' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('cemetery_public_submit:' || v_c.org_id::text, 0));
  if (select count(*) from public.cemetery_public_enquiries
       where org_id = v_c.org_id and phone_e164 = v_c.address and created_at > now() - interval '1 day') >= 3 then
    raise exception 'cemetery_public_rate_limited: too many requests, please try again later' using errcode = '53400';
  end if;
  insert into public.cemetery_numbering (org_id, kind, prefix) values (v_c.org_id, 'enquiry', 'ENQ-')
  on conflict (org_id, kind) do nothing;
  v_ref := public.cemetery_next_number(v_c.org_id, 'enquiry');
  insert into public.cemetery_public_enquiries (org_id, reference, kind, package_code, graves_wanted, full_name, phone_e164,
                                                preferred_channel, message, consent_text, source, purchaser_id)
  values (v_c.org_id, v_ref, p_kind, v_code, case when p_kind = 'reservation_request' then 1 end, btrim(p_full_name),
          v_c.address, v_c.channel, nullif(btrim(coalesce(p_message, '')), ''),
          'The customer messaged us on ' || v_c.channel || ' and asked to be contacted about this enquiry.',
          v_c.channel, v_c.purchaser_id);
  return jsonb_build_object('reference', v_ref, 'kind', p_kind);
end;
$$;

-- ---------------------------------------------------------------------------------------------------------------
-- Maintenance explanation: the published standard amount; the customer's own charges only when verified.
-- ---------------------------------------------------------------------------------------------------------------
create or replace function public.cemetery_assistant_maintenance(p_conversation_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_c public.cemetery_conversations%rowtype;
  v_holder uuid;
begin
  perform public.cemetery_assistant_require_service();
  select * into v_c from public.cemetery_conversations where id = p_conversation_id;
  if not found then
    raise exception 'cemetery_conversation_not_found' using errcode = 'P0002';
  end if;
  v_holder := public.cemetery_assistant_verified_holder(p_conversation_id);
  return jsonb_build_object(
    'standard_amounts', coalesce((
      select jsonb_agg(jsonb_build_object('cemetery', c.name, 'monthly', ms.standard_monthly_amount) order by c.name)
        from public.cemetery_maintenance_settings ms join public.cemeteries c on c.id = ms.cemetery_id
       where c.org_id = v_c.org_id and ms.standard_monthly_amount is not null), '[]'::jsonb),
    'verified', v_holder is not null,
    'charges', case when v_holder is null then null else coalesce((
      select jsonb_agg(jsonb_build_object('plot', t.reference, 'status', m.status, 'amount', m.amount,
                                          'frequency', m.frequency, 'you_pay', m.purchaser_id = v_holder) order by t.reference)
        from public.cemetery_maintenance_plans m join public.cemetery_sites t on t.id = m.site_id
        left join public.cemetery_sales s on s.id = m.sale_id
       where m.org_id = v_c.org_id and m.status <> 'ended'
         and (m.purchaser_id = v_holder or (s.status = 'active' and s.holder_purchaser_id = v_holder))), '[]'::jsonb) end
  );
end;
$$;

-- ---------------------------------------------------------------------------------------------------------------
-- Bookings by message are always requests (194's function with one change: automatic confirmation applies to the
-- website only, never to WhatsApp / SMS, where the assistant takes the request).
-- ---------------------------------------------------------------------------------------------------------------
create or replace function public.cemetery_create_booking(
  p_cemetery_id uuid,
  p_starts_at timestamptz,
  p_deceased_name text,
  p_contact_name text,
  p_source text,
  p_contact_phone text default null,
  p_site_id uuid default null,
  p_sale_id uuid default null,
  p_purchaser_id uuid default null,
  p_date_of_death date default null,
  p_funeral_undertaker text default null,
  p_urgent boolean default false,
  p_urgent_reason text default null,
  p_price_book_id uuid default null,
  p_price_selection jsonb default null,
  p_notes text default null,
  p_resource_ids uuid[] default null,
  p_idempotency_key text default null,
  p_duration_minutes integer default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_org uuid;
  v_s public.cemetery_schedule_settings%rowtype;
  v_existing public.cemetery_burial_bookings%rowtype;
  v_end timestamptz;
  v_status text;
  v_id uuid;
  v_ref text;
  r uuid;
begin
  select org_id into v_org from public.cemeteries where id = p_cemetery_id for update;
  if v_org is null then
    raise exception 'cemetery_not_found: cemetery not found' using errcode = 'P0002';
  end if;
  if p_source = 'staff' then
    perform public.cemetery_require_role(v_org, 'manager');
  elsif p_source in ('web', 'whatsapp', 'sms') then
    if auth.role() is distinct from 'service_role' then
      raise exception 'cemetery_forbidden: customer-channel bookings are accepted only through the channel service'
        using errcode = '42501';
    end if;
    perform public.cemetery_require_role(v_org, 'manager'); -- service role: module must be enabled
  else
    raise exception 'cemetery_invalid_source: unknown booking source' using errcode = '22023';
  end if;
  if p_idempotency_key is not null then
    select * into v_existing from public.cemetery_burial_bookings where org_id = v_org and idempotency_key = p_idempotency_key;
    if found then
      return jsonb_build_object('booking_id', v_existing.id, 'reference', v_existing.reference, 'status', v_existing.status,
                                'replayed', true);
    end if;
  end if;
  select * into v_s from public.cemetery_schedule_settings where cemetery_id = p_cemetery_id;
  if not found then
    raise exception 'cemetery_schedule_not_configured: this cemetery has no booking settings yet' using errcode = '22023';
  end if;
  if p_urgent and (p_urgent_reason is null or length(btrim(p_urgent_reason)) < 3) then
    raise exception 'cemetery_urgent_reason_required: give the reason the burial is urgent' using errcode = '22023';
  end if;
  v_end := p_starts_at + make_interval(mins => coalesce(p_duration_minutes, v_s.slot_minutes));
  perform public.cemetery_check_slot(p_cemetery_id, p_starts_at, v_end, p_source = 'staff' and p_urgent, null);
  if p_site_id is not null and not exists (select 1 from public.cemetery_sites where id = p_site_id and cemetery_id = p_cemetery_id) then
    raise exception 'cemetery_site_not_found' using errcode = 'P0002';
  end if;
  if p_purchaser_id is not null and not exists (select 1 from public.cemetery_purchasers where id = p_purchaser_id and org_id = v_org) then
    raise exception 'cemetery_purchaser_not_found' using errcode = 'P0002';
  end if;

  v_status := case
                when p_source = 'staff' then 'confirmed'
                when v_s.scheduling_mode = 'automatic' and not p_urgent and p_source = 'web' then 'confirmed'
                else 'requested'
              end;
  v_ref := 'BK-' || lpad(nextval('public.cemetery_booking_reference_seq')::text, 6, '0');
  begin
    insert into public.cemetery_burial_bookings (org_id, cemetery_id, reference, site_id, sale_id, purchaser_id, deceased_name,
                                                 date_of_death, contact_name, contact_phone_e164, funeral_undertaker,
                                                 starts_at, ends_at, status, source, urgent, urgent_reason, price_book_id,
                                                 price_selection, notes, idempotency_key, requested_by, decided_at, decided_by)
    values (v_org, p_cemetery_id, v_ref, p_site_id, p_sale_id, p_purchaser_id, p_deceased_name, p_date_of_death, p_contact_name,
            p_contact_phone, p_funeral_undertaker, p_starts_at, v_end, v_status, p_source, coalesce(p_urgent, false),
            p_urgent_reason, p_price_book_id, p_price_selection, p_notes, p_idempotency_key, auth.uid(),
            case when v_status = 'confirmed' then now() end, case when v_status = 'confirmed' then auth.uid() end)
    returning id into v_id;
    foreach r in array coalesce(p_resource_ids, '{}'::uuid[]) loop
      if not exists (select 1 from public.cemetery_resources where id = r and cemetery_id = p_cemetery_id and active) then
        raise exception 'cemetery_resource_unavailable: a chosen crew / resource is inactive or belongs to another cemetery'
          using errcode = '22023';
      end if;
      insert into public.cemetery_booking_resources (org_id, booking_id, resource_id, starts_at, ends_at)
      values (v_org, v_id, r, p_starts_at, v_end);
    end loop;
  exception when exclusion_violation then
    raise exception 'cemetery_booking_conflict: that grave site or a chosen crew / resource is already booked at that time'
      using errcode = '23P01';
  end;
  if v_status = 'confirmed' then
    perform public.cemetery_on_booking_confirmed(v_id);
  end if;
  return jsonb_build_object('booking_id', v_id, 'reference', v_ref, 'status', v_status, 'replayed', false);
end;
$$;

-- ---------------------------------------------------------------------------------------------------------------
-- Privileges: assistant functions are server-only (each also checks the role itself).
-- ---------------------------------------------------------------------------------------------------------------
revoke all on function public.cemetery_messaging_settings_guard() from public, anon, authenticated;
revoke all on function public.cemetery_assistant_require_service() from public, anon, authenticated;
revoke all on function public.cemetery_assistant_verify(uuid, text) from public, anon, authenticated;
revoke all on function public.cemetery_assistant_verified_holder(uuid) from public, anon, authenticated;
revoke all on function public.cemetery_assistant_enquiry(uuid, text, text, text, text) from public, anon, authenticated;
revoke all on function public.cemetery_assistant_maintenance(uuid) from public, anon, authenticated;
grant execute on function public.cemetery_assistant_require_service() to service_role;
grant execute on function public.cemetery_assistant_verify(uuid, text) to service_role;
grant execute on function public.cemetery_assistant_verified_holder(uuid) to service_role;
grant execute on function public.cemetery_assistant_enquiry(uuid, text, text, text, text) to service_role;
grant execute on function public.cemetery_assistant_maintenance(uuid) to service_role;
