-- Assistant knowledge and escalation (owner brief 2026-11-18 "complete the system", phase 2). The assistant still only
-- chooses an intent; every fact comes from these server-only functions or the existing price / slot / ledger tools.
--   * Approved answers (FAQ): opening hours, directions, documents needed, payment options and banking details,
--     tombstone rules ... written and approved by the organisation's staff, per language (falls back to English).
--     The assistant can only quote an approved, active answer; it never composes one.
--   * Availability: counts of plots open for sale per cemetery and section (no individual plot is promised; a
--     reservation is a staff-handled request).
--   * Escalation: when the assistant hands a conversation to staff it records why (requested, bereavement, complaint,
--     refund, transfer, legal, urgent, hardship, booking status, payment dispute, other), so staff can prioritise.
-- Rollback: supabase/rollback/20260101000212_down.sql.

create table public.cemetery_assistant_faq (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete restrict,
  topic text not null check (topic ~ '^[a-z][a-z0-9_]{2,40}$'),
  language text not null references public.cemetery_languages(code),
  question text not null check (length(btrim(question)) between 3 and 200),
  answer text not null check (length(btrim(answer)) between 3 and 700),
  active boolean not null default true,
  approved_by uuid references auth.users(id) on delete set null,
  approved_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, org_id),
  unique (org_id, topic, language),
  -- Only a signed-in staff member can publish an answer customers will see: no seed script, import or service-role
  -- write can make an answer active (owner instruction: never invent the cemetery client's hours, banking details, prices,
  -- policies or locations; test values must never become customer answers).
  check (not active or approved_by is not null)
);
alter table public.cemetery_assistant_faq enable row level security;
create policy cemetery_assistant_faq_select on public.cemetery_assistant_faq
  for select to authenticated using (org_id in (select public.cemetery_org_ids('accountant')));
revoke all on public.cemetery_assistant_faq from anon, authenticated;
grant select on public.cemetery_assistant_faq to authenticated;
grant all on public.cemetery_assistant_faq to service_role;
create trigger cemetery_assistant_faq_audit_trigger after insert or update on public.cemetery_assistant_faq
  for each row execute function public.cemetery_audit_trigger('id', 'topic', 'language', 'active');

-- Staff (manager+) write and approve an answer. Saving it is the approval.
create or replace function public.cemetery_save_faq(p_org_id uuid, p_topic text, p_language text, p_question text,
                                                   p_answer text, p_active boolean default true)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_id uuid;
begin
  perform public.cemetery_require_role(p_org_id, 'manager');
  if coalesce(p_active, true) and auth.uid() is null then
    raise exception 'cemetery_faq_needs_staff: an answer is published by a signed-in staff member' using errcode = '42501';
  end if;
  insert into public.cemetery_assistant_faq (org_id, topic, language, question, answer, active, approved_by, approved_at, updated_at)
  values (p_org_id, lower(btrim(p_topic)), p_language, btrim(p_question), btrim(p_answer), coalesce(p_active, true), auth.uid(), now(), now())
  on conflict (org_id, topic, language) do update
     set question = excluded.question, answer = excluded.answer, active = excluded.active,
         approved_by = excluded.approved_by, approved_at = now(), updated_at = now()
  returning id into v_id;
  return v_id;
end;
$$;

-- Topics the assistant may choose from (active answers in any language), for the model's instructions.
create or replace function public.cemetery_assistant_faq_topics(p_conversation_id uuid)
returns table (topic text, question text)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_org uuid;
begin
  perform public.cemetery_assistant_require_service();
  select org_id into v_org from public.cemetery_conversations where id = p_conversation_id;
  return query
    select distinct on (f.topic) f.topic, f.question
      from public.cemetery_assistant_faq f
     where f.org_id = v_org and f.active
     order by f.topic, (f.language = 'en') desc;
end;
$$;

-- The approved answer in the requested language, else English, else null.
create or replace function public.cemetery_assistant_faq_answer(p_conversation_id uuid, p_topic text, p_language text)
returns text
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_org uuid;
  v_answer text;
begin
  perform public.cemetery_assistant_require_service();
  select org_id into v_org from public.cemetery_conversations where id = p_conversation_id;
  select f.answer into v_answer from public.cemetery_assistant_faq f
   where f.org_id = v_org and f.topic = lower(btrim(p_topic)) and f.active
   order by (f.language = p_language) desc, (f.language = 'en') desc
   limit 1;
  return v_answer;
end;
$$;

-- Plots open for sale, per cemetery and section (counts only).
create or replace function public.cemetery_assistant_availability(p_conversation_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_org uuid;
begin
  perform public.cemetery_assistant_require_service();
  select org_id into v_org from public.cemetery_conversations where id = p_conversation_id;
  return coalesce((
    select jsonb_agg(jsonb_build_object('cemetery', c.name, 'section', sec.code, 'section_name', sec.name, 'available', n)
                     order by c.name, sec.code)
      from (select st.section_id, count(*)::int as n from public.cemetery_sites st
             where st.org_id = v_org and st.sale_status = 'available' and st.burial_status = 'unused'
             group by st.section_id) a
      join public.cemetery_sections sec on sec.id = a.section_id
      join public.cemeteries c on c.id = sec.cemetery_id
  ), '[]'::jsonb);
end;
$$;

-- Escalation reason (set by the assistant when it hands over; staff see it in the conversation list).
alter table public.cemetery_conversations
  add column handover_reason text check (handover_reason in ('requested', 'bereavement', 'complaint', 'refund', 'transfer',
                                                              'legal', 'urgent', 'hardship', 'booking_status',
                                                              'payment_dispute', 'other')),
  add column handover_at timestamptz;

create or replace function public.cemetery_assistant_handover(p_conversation_id uuid, p_reason text)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.cemetery_assistant_require_service();
  update public.cemetery_conversations
     set state = 'handover', handover_reason = coalesce(p_reason, 'requested'), handover_at = now()
   where id = p_conversation_id;
  if not found then
    raise exception 'cemetery_conversation_not_found' using errcode = 'P0002';
  end if;
end;
$$;

revoke all on function public.cemetery_save_faq(uuid, text, text, text, text, boolean) from public, anon;
grant execute on function public.cemetery_save_faq(uuid, text, text, text, text, boolean) to authenticated, service_role;
revoke all on function public.cemetery_assistant_faq_topics(uuid) from public, anon, authenticated;
revoke all on function public.cemetery_assistant_faq_answer(uuid, text, text) from public, anon, authenticated;
revoke all on function public.cemetery_assistant_availability(uuid) from public, anon, authenticated;
revoke all on function public.cemetery_assistant_handover(uuid, text) from public, anon, authenticated;
grant execute on function public.cemetery_assistant_faq_topics(uuid) to service_role;
grant execute on function public.cemetery_assistant_faq_answer(uuid, text, text) to service_role;
grant execute on function public.cemetery_assistant_availability(uuid) to service_role;
grant execute on function public.cemetery_assistant_handover(uuid, text) to service_role;
