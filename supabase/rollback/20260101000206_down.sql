-- ROLLBACK of migration 206 (cemetery assistant, database side). NOT a migration: run by hand, as one transaction
-- (psql -1 -v ON_ERROR_STOP=1 -f ...), with the pre-206 app code. Refuses while data depends on 206 (a language other
-- than en/zu, or enquiries that arrived by message). Restores the 194 / 197 function bodies verbatim.
do $$
begin
  if exists (select 1 from public.cemetery_languages where code not in ('en', 'zu'))
     or exists (select 1 from public.cemetery_public_enquiries where source in ('whatsapp', 'sms')) then
    raise exception 'Rollback refused: extra languages or message enquiries exist.';
  end if;
end $$;

drop function if exists public.cemetery_assistant_maintenance(uuid);
drop function if exists public.cemetery_assistant_enquiry(uuid, text, text, text, text);
drop function if exists public.cemetery_assistant_verified_holder(uuid);
drop function if exists public.cemetery_assistant_verify(uuid, text);
drop function if exists public.cemetery_assistant_require_service();
drop trigger if exists cemetery_messaging_settings_guard on public.cemetery_messaging_settings;
drop function if exists public.cemetery_messaging_settings_guard();

-- Verbatim from 20260101000194_cemetery_burial_scheduling.sql:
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
                when v_s.scheduling_mode = 'automatic' and not p_urgent then 'confirmed'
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

-- Verbatim from 20260101000197_cemetery_messaging.sql:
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
  if p_language is not null and p_language not in ('en', 'zu') then
    raise exception 'cemetery_invalid_language: English or isiZulu' using errcode = '22023';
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

alter table public.cemetery_public_enquiries drop constraint if exists cemetery_public_enquiries_source_check,
  add constraint cemetery_public_enquiries_source_check check (source in ('website', 'hosted_form'));
alter table public.cemetery_conversations
  drop column if exists verify_locked_until, drop column if exists verify_failures, drop column if exists verified_at;
alter table public.cemetery_messaging_settings drop column if exists assistant_model, drop column if exists assistant_mode,
  add constraint cemetery_messaging_settings_assistant_languages_check check (assistant_languages <@ array['en', 'zu']::text[]);
alter table public.cemetery_people drop constraint if exists cemetery_people_preferred_language_fk,
  add constraint cemetery_people_preferred_language_check check (preferred_language in ('en', 'zu'));
alter table public.cemetery_purchasers drop constraint if exists cemetery_purchasers_preferred_language_fk,
  add constraint cemetery_purchasers_preferred_language_check check (preferred_language in ('en', 'zu'));
alter table public.cemetery_message_templates drop constraint if exists cemetery_message_templates_language_fk,
  add constraint cemetery_message_templates_language_check check (language in ('en', 'zu'));
alter table public.cemetery_conversations drop constraint if exists cemetery_conversations_language_fk,
  add constraint cemetery_conversations_language_check check (language in ('en', 'zu'));
drop table if exists public.cemetery_languages;
