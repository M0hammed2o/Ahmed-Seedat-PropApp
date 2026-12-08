-- Stronger customer verification for the assistant (owner instruction 2026-11-18, item 5). Before 213 a customer
-- was verified by writing from the number on record and naming a grave they hold. Assessment:
--   * the replies for "number not on record" and "wrong grave" differed (number enumeration) -- the app now gives
--     one identical reply, and the database keeps the distinction only for staff;
--   * a grave reference is short, often sequential and known to relatives, so it is a weak secret;
--   * an SMS "from" number can be spoofed.
-- 213 adds a second step (default for every organisation, which may relax it to grave-only): after the grave check,
-- a one-time 6-digit code is sent BY SMS to the number on record (directly by the server, never stored in message
-- history). It is stored only as a bcrypt hash, expires after
-- 10 minutes, allows 5 attempts, works once, and at most 3 codes are issued per conversation per hour. Only the code
-- unlocks account details. A spoofed SMS sender never receives the code; on WhatsApp it proves the person also holds
-- the registered SIM (number porting / SIM swap). A verification still lasts 30 minutes and ends at once if the number
-- on record changes (208).
-- Rollback: supabase/rollback/20260101000213_down.sql.

alter table public.cemetery_messaging_settings
  add column assistant_verification text not null default 'grave_reference_and_code'
    check (assistant_verification in ('grave_reference', 'grave_reference_and_code'));

create table public.cemetery_assistant_codes (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete restrict,
  conversation_id uuid not null,
  purchaser_id uuid not null,
  code_hash text not null,
  sent_to text not null,
  expires_at timestamptz not null,
  attempts integer not null default 0 check (attempts >= 0),
  used_at timestamptz,
  superseded_at timestamptz,
  created_at timestamptz not null default now(),
  foreign key (conversation_id, org_id) references public.cemetery_conversations(id, org_id) on delete restrict,
  foreign key (purchaser_id, org_id) references public.cemetery_purchasers(id, org_id) on delete restrict
);
create index cemetery_assistant_codes_conv_idx on public.cemetery_assistant_codes (conversation_id, created_at desc);
alter table public.cemetery_assistant_codes enable row level security;
-- No policy: nobody but the server reads codes (not even staff); hashes only.
revoke all on public.cemetery_assistant_codes from anon, authenticated;
grant all on public.cemetery_assistant_codes to service_role;

create or replace function public.cemetery_assistant_verify(p_conversation_id uuid, p_site_reference text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_c public.cemetery_conversations%rowtype;
  v_ok boolean;
  v_mode text;
  v_phone text;
  v_code text;
begin
  perform public.cemetery_assistant_require_service();
  select * into v_c from public.cemetery_conversations where id = p_conversation_id for update;
  if not found then
    raise exception 'cemetery_conversation_not_found' using errcode = 'P0002';
  end if;
  if v_c.verify_locked_until is not null and v_c.verify_locked_until > now() then
    return jsonb_build_object('verified', false, 'reason', 'locked');
  end if;
  if v_c.purchaser_id is null or not exists (select 1 from public.cemetery_purchasers
                                              where id = v_c.purchaser_id and archived_at is null and phone_e164 = v_c.address) then
    return jsonb_build_object('verified', false, 'reason', 'no_customer_record');
  end if;
  select exists (
    select 1 from public.cemetery_sales s join public.cemetery_sites t on t.id = s.site_id
     where s.org_id = v_c.org_id and s.status = 'active' and s.holder_purchaser_id = v_c.purchaser_id
       and upper(t.reference) = upper(btrim(coalesce(p_site_reference, '')))
  ) into v_ok;
  if v_ok then
    select coalesce(assistant_verification, 'grave_reference_and_code') into v_mode
      from public.cemetery_messaging_settings where org_id = v_c.org_id;
    if coalesce(v_mode, 'grave_reference_and_code') = 'grave_reference' then
      update public.cemetery_conversations
         set verified_holder_id = v_c.purchaser_id, verified_at = now(), verify_failures = 0, verify_locked_until = null
       where id = v_c.id;
      return jsonb_build_object('verified', true, 'reason', 'verified');
    end if;
    -- (213) second step: a one-time code by SMS to the number on record.
    if (select count(*) from public.cemetery_assistant_codes
         where conversation_id = v_c.id and created_at > now() - interval '1 hour') >= 3 then
      return jsonb_build_object('verified', false, 'reason', 'locked');
    end if;
    select phone_e164 into v_phone from public.cemetery_purchasers where id = v_c.purchaser_id;
    v_code := lpad(((('x' || encode(extensions.gen_random_bytes(4), 'hex'))::bit(32)::bigint) % 1000000)::text, 6, '0');
    update public.cemetery_assistant_codes set superseded_at = now()
     where conversation_id = v_c.id and used_at is null and superseded_at is null;
    insert into public.cemetery_assistant_codes (org_id, conversation_id, purchaser_id, code_hash, sent_to, expires_at)
    values (v_c.org_id, v_c.id, v_c.purchaser_id, extensions.crypt(v_code, extensions.gen_salt('bf', 8)), v_phone, now() + interval '10 minutes');
    -- The code is handed ONCE to the calling server (service role only), which sends it straight through the SMS
    -- provider. It is never written to message history (which staff can read and which is permanent); only its hash
    -- is kept.
    return jsonb_build_object('verified', false, 'reason', 'code_sent', 'code', v_code, 'send_to', v_phone);
  end if;
  update public.cemetery_conversations
     set verify_failures = verify_failures + 1,
         verify_locked_until = case when verify_failures + 1 >= 5 then now() + interval '24 hours' end,
         verified_holder_id = null, verified_at = null
   where id = v_c.id;
  return jsonb_build_object('verified', false, 'reason', 'not_a_grave_you_hold');
end;
$$;

-- The customer types the code back. {verified, reason}: verified | no_code | expired | wrong_code | too_many_attempts.
create or replace function public.cemetery_assistant_confirm_code(p_conversation_id uuid, p_code text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_c public.cemetery_conversations%rowtype;
  v_k public.cemetery_assistant_codes%rowtype;
begin
  perform public.cemetery_assistant_require_service();
  select * into v_c from public.cemetery_conversations where id = p_conversation_id for update;
  if not found then
    raise exception 'cemetery_conversation_not_found' using errcode = 'P0002';
  end if;
  select * into v_k from public.cemetery_assistant_codes
   where conversation_id = v_c.id and used_at is null and superseded_at is null
   order by created_at desc limit 1 for update;
  if not found then
    return jsonb_build_object('verified', false, 'reason', 'no_code');
  end if;
  if v_k.expires_at < now() then
    return jsonb_build_object('verified', false, 'reason', 'expired');
  end if;
  if v_k.attempts >= 5 then
    return jsonb_build_object('verified', false, 'reason', 'too_many_attempts');
  end if;
  -- The customer record must still be the one the code was issued for, with the same number on record.
  if v_c.purchaser_id is distinct from v_k.purchaser_id
     or not exists (select 1 from public.cemetery_purchasers
                     where id = v_k.purchaser_id and archived_at is null and phone_e164 = v_c.address and phone_e164 = v_k.sent_to) then
    return jsonb_build_object('verified', false, 'reason', 'no_code');
  end if;
  if extensions.crypt(btrim(coalesce(p_code, '')), v_k.code_hash) <> v_k.code_hash then
    update public.cemetery_assistant_codes set attempts = attempts + 1 where id = v_k.id;
    return jsonb_build_object('verified', false,
                              'reason', case when v_k.attempts + 1 >= 5 then 'too_many_attempts' else 'wrong_code' end);
  end if;
  update public.cemetery_assistant_codes set used_at = now() where id = v_k.id;
  update public.cemetery_conversations
     set verified_holder_id = v_k.purchaser_id, verified_at = now(), verify_failures = 0, verify_locked_until = null
   where id = v_c.id;
  return jsonb_build_object('verified', true, 'reason', 'verified');
end;
$$;

revoke all on function public.cemetery_assistant_confirm_code(uuid, text) from public, anon, authenticated;
grant execute on function public.cemetery_assistant_confirm_code(uuid, text) to service_role;
