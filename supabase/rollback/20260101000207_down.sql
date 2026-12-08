-- ROLLBACK of migration 207 (monthly statements). NOT a migration: run by hand, as one transaction
-- (psql -1 -v ON_ERROR_STOP=1 -f ...), with the pre-207 app code. Refuses while statements exist: they are the record
-- of what each customer was sent (export them first). Queued outbox messages are untouched.
do $$
begin
  if exists (select 1 from public.cemetery_statements) or exists (select 1 from public.cemetery_statement_runs) then
    raise exception 'Rollback refused: statements exist.';
  end if;
end $$;
drop function if exists public.cemetery_statement_delivery(uuid, date);
drop function if exists public.cemetery_queue_statement_fallbacks(uuid);
drop function if exists public.cemetery_run_statements(uuid, date, boolean);
drop function if exists public.cemetery_statement_text(public.cemetery_statements, text, text);
drop table if exists public.cemetery_statements;
drop table if exists public.cemetery_statement_runs;
drop function if exists public.cemetery_statements_guard();
drop function if exists public.cemetery_month_name(date, text);
drop function if exists public.cemetery_fmt_money(numeric);
