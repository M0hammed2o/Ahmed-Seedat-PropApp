-- ROLLBACK of migration 214 (statement scheduling). NOT a migration: run by hand, as one transaction
-- (psql -1 -v ON_ERROR_STOP=1 -f ...), with the pre-214 app code. Refuses while proposals exist (they record what was
-- approved and sent). Statements themselves (207) are untouched.
do $$
begin
  if exists (select 1 from public.cemetery_statement_proposals) then
    raise exception 'Rollback refused: statement proposals exist.';
  end if;
end $$;
drop function if exists public.cemetery_decide_statement_proposal(uuid, boolean, text);
drop function if exists public.cemetery_propose_statements(uuid);
drop function if exists public.cemetery_save_statement_schedule(uuid, boolean, integer, boolean);
drop table if exists public.cemetery_statement_proposals;
drop table if exists public.cemetery_statement_schedules;
drop function if exists public.cemetery_statement_proposals_guard();
