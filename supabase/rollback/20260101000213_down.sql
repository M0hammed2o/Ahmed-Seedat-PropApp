-- ROLLBACK of migration 213. NOT a migration: run by hand, as one transaction (psql -1 -v ON_ERROR_STOP=1 -f ...),
-- with the pre-213 app code. Restores the 208 verification body verbatim (grave reference only).
drop function if exists public.cemetery_assistant_confirm_code(uuid, text);

-- Verbatim from 20260101000208_round2_verifier_fixes.sql:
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

drop table if exists public.cemetery_assistant_codes;
alter table public.cemetery_messaging_settings drop column if exists assistant_verification;
