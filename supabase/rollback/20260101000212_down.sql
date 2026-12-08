-- ROLLBACK of migration 212 (assistant knowledge and escalation). NOT a migration: run by hand, as one transaction
-- (psql -1 -v ON_ERROR_STOP=1 -f ...), with the pre-212 app code. Refuses while approved answers exist (export first).
do $$
begin
  if exists (select 1 from public.cemetery_assistant_faq) then
    raise exception 'Rollback refused: approved assistant answers exist.';
  end if;
end $$;
drop function if exists public.cemetery_assistant_handover(uuid, text);
drop function if exists public.cemetery_assistant_availability(uuid);
drop function if exists public.cemetery_assistant_faq_answer(uuid, text, text);
drop function if exists public.cemetery_assistant_faq_topics(uuid);
drop function if exists public.cemetery_save_faq(uuid, text, text, text, text, boolean);
drop table if exists public.cemetery_assistant_faq;
alter table public.cemetery_conversations drop column if exists handover_at, drop column if exists handover_reason;
