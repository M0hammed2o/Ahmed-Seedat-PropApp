-- Monthly customer statements (owner brief 2026-11-18, item 5): payment history and balance per customer per month,
-- delivered through the existing outbox (consent / STOP / quiet hours / retries, migration 197).
--   * One statement per customer per month (unique), a frozen snapshot of cemetery_statement(): opening balance,
--     every invoice, credit note and payment in the month, closing balance. Re-running a month adds only customers
--     still missing; it never changes a statement already produced.
--   * Who gets one: every current customer with a non-zero balance or any activity in the month.
--   * Channel: the customer's preferred channel when its address is on record; with no preference, SMS when a phone
--     number is on record (works on any phone, no smartphone needed), else e-mail; with no contact at all, the
--     statement goes on the PRINT list for posting or collection. SMS text is short (balance and month totals);
--     WhatsApp / e-mail include the lines.
--   * Reliable delivery: the outbox retries with backoff; a statement whose message ends failed or blocked gets ONE
--     fallback (WhatsApp / e-mail -> SMS; SMS -> e-mail; otherwise print), and staff see the delivery state of every
--     statement. Statements are transactional messages (the customer's own account), so marketing consent does not
--     apply, but STOP on a channel is always respected.
--   * isiZulu text needs a native speaker's review (cemetery_languages).
-- Rollback: supabase/rollback/20260101000207_down.sql.

create table public.cemetery_statement_runs (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete restrict,
  period date not null check (period = date_trunc('month', period)::date),
  statements integer not null default 0,
  by_channel jsonb not null default '{}'::jsonb,
  started_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  unique (id, org_id)
);

create table public.cemetery_statements (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete restrict,
  run_id uuid not null,
  purchaser_id uuid not null,
  period date not null check (period = date_trunc('month', period)::date),
  opening_balance numeric(12, 2) not null,
  charges numeric(12, 2) not null,
  credits numeric(12, 2) not null,
  payments numeric(12, 2) not null,
  closing_balance numeric(12, 2) not null,
  lines jsonb not null,
  language text not null references public.cemetery_languages(code),
  channel text not null check (channel in ('sms', 'whatsapp', 'email', 'print')),
  address text,
  message_id uuid,
  fallback_channel text check (fallback_channel in ('sms', 'email', 'print')),
  fallback_message_id uuid,
  fallback_at timestamptz,
  created_at timestamptz not null default now(),
  unique (id, org_id),
  unique (org_id, purchaser_id, period),
  foreign key (run_id, org_id) references public.cemetery_statement_runs(id, org_id) on delete restrict,
  foreign key (purchaser_id, org_id) references public.cemetery_purchasers(id, org_id) on delete restrict,
  foreign key (message_id, org_id) references public.cemetery_messages(id, org_id) on delete restrict,
  foreign key (fallback_message_id, org_id) references public.cemetery_messages(id, org_id) on delete restrict,
  check ((channel = 'print') = (address is null)),
  check (closing_balance = opening_balance + charges - credits - payments)
);
create index cemetery_statements_period_idx on public.cemetery_statements (org_id, period);

create trigger cemetery_statements_audit_trigger after insert or update on public.cemetery_statements
  for each row execute function public.cemetery_audit_trigger('id', 'purchaser_id', 'period', 'closing_balance', 'channel', 'fallback_channel');

-- ---------------------------------------------------------------------------------------------------------------
-- Text
-- ---------------------------------------------------------------------------------------------------------------
create or replace function public.cemetery_fmt_money(p_amount numeric)
returns text
language sql
immutable
as $$ select 'R' || to_char(coalesce(p_amount, 0), 'FM9,999,999,990.00') $$;

create or replace function public.cemetery_month_name(p_period date, p_language text)
returns text
language sql
immutable
as $$
  select case p_language
           when 'zu' then (array['Januwari', 'Februwari', 'Mashi', 'Ephreli', 'Meyi', 'Juni', 'Julayi', 'Agasti',
                                 'Septhemba', 'Okthoba', 'Novemba', 'Disemba'])[extract(month from p_period)::int]
                          || ' ' || extract(year from p_period)::int
           else to_char(p_period, 'FMMonth YYYY')
         end
$$;

create or replace function public.cemetery_statement_text(p_statement public.cemetery_statements, p_org_name text, p_channel text)
returns text
language plpgsql
stable
set search_path = public
as $$
declare
  s public.cemetery_statements := p_statement;
  v_month text := public.cemetery_month_name(s.period, s.language);
  v_balance text;
  v_lines text;
begin
  if s.language = 'zu' then
    v_balance := case when s.closing_balance > 0 then 'imali okufanele uyikhokhe ' || public.cemetery_fmt_money(s.closing_balance)
                      when s.closing_balance < 0 then 'unemali eyeqile engu-' || public.cemetery_fmt_money(-s.closing_balance)
                      else 'awukweleti lutho' end;
  else
    v_balance := case when s.closing_balance > 0 then 'amount due ' || public.cemetery_fmt_money(s.closing_balance)
                      when s.closing_balance < 0 then 'in credit ' || public.cemetery_fmt_money(-s.closing_balance)
                      else 'nothing owing' end;
  end if;
  if p_channel = 'sms' then
    return left(case when s.language = 'zu'
      then p_org_name || ' isitatimende ' || v_month || ': ekuqaleni ' || public.cemetery_fmt_money(s.opening_balance)
           || ', izindleko ' || public.cemetery_fmt_money(s.charges - s.credits) || ', ukukhokha '
           || public.cemetery_fmt_money(s.payments) || ', ' || v_balance || '. Imibuzo: phendula STAFF.'
      else p_org_name || ' statement ' || v_month || ': opening ' || public.cemetery_fmt_money(s.opening_balance)
           || ', charges ' || public.cemetery_fmt_money(s.charges - s.credits) || ', paid '
           || public.cemetery_fmt_money(s.payments) || ', ' || v_balance || '. Queries: reply STAFF.'
      end, 306);
  end if;
  select string_agg(to_char((l ->> 'date')::date, 'DD Mon') || ' ' || (l ->> 'label') || ' ' || (l ->> 'ref') || ' '
                    || public.cemetery_fmt_money((l ->> 'amount')::numeric), E'\n' order by ord)
    into v_lines
    from jsonb_array_elements(s.lines) with ordinality as x(l, ord)
   where ord <= 15;
  return case when s.language = 'zu'
    then p_org_name || E' - isitatimende sika-' || v_month || E'\n'
         || 'Ibhalansi ekuqaleni: ' || public.cemetery_fmt_money(s.opening_balance) || E'\n'
         || coalesce(v_lines || E'\n', 'Akukho okwenzekile kule nyanga.' || E'\n')
         || case when jsonb_array_length(s.lines) > 15 then '(nokunye okungu-' || (jsonb_array_length(s.lines) - 15) || E')\n' else '' end
         || 'Ibhalansi ekugcineni: ' || v_balance || '.' || E'\n' || 'Imibuzo: phendula STAFF.'
    else p_org_name || ' - statement for ' || v_month || E'\n'
         || 'Opening balance: ' || public.cemetery_fmt_money(s.opening_balance) || E'\n'
         || coalesce(v_lines || E'\n', 'No transactions this month.' || E'\n')
         || case when jsonb_array_length(s.lines) > 15 then '(and ' || (jsonb_array_length(s.lines) - 15) || E' more)\n' else '' end
         || 'Closing balance: ' || v_balance || '.' || E'\n' || 'Queries: reply STAFF.'
    end;
end;
$$;

-- ---------------------------------------------------------------------------------------------------------------
-- Run a month (manager+ or the service role). Dry run by default: counts only.
-- ---------------------------------------------------------------------------------------------------------------
create or replace function public.cemetery_run_statements(p_org_id uuid, p_period date, p_dry_run boolean default true)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_period date := date_trunc('month', p_period)::date;
  v_end date := (date_trunc('month', p_period) + interval '1 month - 1 day')::date;
  v_org_name text;
  v_run uuid;
  p record;
  v_stmt jsonb;
  v_row public.cemetery_statements;
  v_channel text;
  v_address text;
  v_counts jsonb := '{}'::jsonb;
  v_total integer := 0;
  v_existing integer := 0;
  v_msg jsonb;
begin
  perform public.cemetery_require_role(p_org_id, 'manager');
  if v_end >= public.cemetery_today() then
    raise exception 'cemetery_period_open: a month can be stated once it has ended' using errcode = '22023';
  end if;
  select coalesce(nullif(btrim(trading_name), ''), legal_name) into v_org_name from public.organizations where id = p_org_id;
  perform pg_advisory_xact_lock(hashtextextended('cemetery_statements:' || p_org_id::text || v_period::text, 0));
  if not p_dry_run then
    insert into public.cemetery_statement_runs (org_id, period, started_by) values (p_org_id, v_period, auth.uid())
    returning id into v_run;
  end if;
  for p in
    select h.* from public.cemetery_purchasers h
     where h.org_id = p_org_id and h.archived_at is null
     order by h.full_name, h.id
  loop
    if exists (select 1 from public.cemetery_statements where org_id = p_org_id and purchaser_id = p.id and period = v_period) then
      v_existing := v_existing + 1;
      continue;
    end if;
    v_stmt := public.cemetery_statement(p.id, v_period, v_end);
    continue when (v_stmt ->> 'closing_balance')::numeric = 0 and jsonb_array_length(v_stmt -> 'lines') = 0;
    v_channel := case
      when p.preferred_channel = 'email' and p.email is not null then 'email'
      when p.preferred_channel = 'whatsapp' and p.phone_e164 is not null then 'whatsapp'
      when p.preferred_channel = 'sms' and p.phone_e164 is not null then 'sms'
      when p.phone_e164 is not null then 'sms'
      when p.email is not null then 'email'
      else 'print' end;
    v_address := case v_channel when 'email' then p.email when 'print' then null else p.phone_e164 end;
    v_counts := jsonb_set(v_counts, array[v_channel], to_jsonb(coalesce((v_counts ->> v_channel)::int, 0) + 1));
    v_total := v_total + 1;
    continue when p_dry_run;
    insert into public.cemetery_statements (org_id, run_id, purchaser_id, period, opening_balance, charges, credits, payments,
                                            closing_balance, lines, language, channel, address)
    select p_org_id, v_run, p.id, v_period, (v_stmt ->> 'opening_balance')::numeric,
           coalesce(sum((l ->> 'amount')::numeric) filter (where l ->> 'label' = 'Invoice'), 0),
           coalesce(-sum((l ->> 'amount')::numeric) filter (where l ->> 'label' = 'Credit note'), 0),
           coalesce(-sum((l ->> 'amount')::numeric) filter (where l ->> 'label' = 'Payment'), 0),
           (v_stmt ->> 'closing_balance')::numeric, v_stmt -> 'lines', p.preferred_language, v_channel, v_address
      from (select 1) one left join jsonb_array_elements(v_stmt -> 'lines') l on true
    returning * into v_row;
    if v_channel <> 'print' then
      v_msg := public.cemetery_enqueue_message(p_org_id, v_channel, v_address,
                 public.cemetery_statement_text(v_row, v_org_name, v_channel), 'transactional', p.id, null,
                 'monthly_statement', null, null, 'system', 'stmt-' || v_row.id::text);
      update public.cemetery_statements set message_id = (v_msg ->> 'message_id')::uuid where id = v_row.id;
    end if;
  end loop;
  if not p_dry_run then
    update public.cemetery_statement_runs set statements = v_total, by_channel = v_counts where id = v_run;
  end if;
  return jsonb_build_object('dry_run', p_dry_run, 'period', v_period, 'statements', v_total, 'by_channel', v_counts,
                            'already_produced', v_existing, 'run_id', v_run);
end;
$$;

-- A statement is a record of what was sent. Only message_id (set once, by the run that produced it) and the one-time
-- fallback fields may be filled in later; nothing is ever deleted.
create or replace function public.cemetery_statements_guard()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if TG_OP = 'DELETE' then
    raise exception 'cemetery_history_immutable: statements cannot be deleted' using errcode = 'P0001';
  end if;
  if (to_jsonb(new) - array['message_id', 'fallback_channel', 'fallback_message_id', 'fallback_at'])
     is distinct from (to_jsonb(old) - array['message_id', 'fallback_channel', 'fallback_message_id', 'fallback_at'])
     or (old.message_id is not null and new.message_id is distinct from old.message_id)
     or (old.fallback_channel is not null and (new.fallback_channel, new.fallback_message_id, new.fallback_at)
                                               is distinct from (old.fallback_channel, old.fallback_message_id, old.fallback_at)) then
    raise exception 'cemetery_history_immutable: a statement cannot be changed after it is produced' using errcode = 'P0001';
  end if;
  return new;
end;
$$;
create trigger cemetery_statements_guard before update or delete on public.cemetery_statements
  for each row execute function public.cemetery_statements_guard();

-- ---------------------------------------------------------------------------------------------------------------
-- Fallbacks (manager+ or service role; the daily job calls it): one alternative per statement whose message ended
-- failed or blocked.
-- ---------------------------------------------------------------------------------------------------------------
create or replace function public.cemetery_queue_statement_fallbacks(p_org_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  r record;
  v_channel text;
  v_address text;
  v_msg jsonb;
  v_org_name text;
  v_queued integer := 0;
  v_print integer := 0;
begin
  perform public.cemetery_require_role(p_org_id, 'manager');
  select coalesce(nullif(btrim(trading_name), ''), legal_name) into v_org_name from public.organizations where id = p_org_id;
  for r in
    select s.*, h.phone_e164, h.email
      from public.cemetery_statements s
      join public.cemetery_messages m on m.id = s.message_id
      join public.cemetery_purchasers h on h.id = s.purchaser_id
     where s.org_id = p_org_id and s.fallback_channel is null and m.status in ('failed', 'blocked')
     order by s.created_at
     for update of s
  loop
    v_channel := case
      when r.channel in ('whatsapp', 'email') and r.phone_e164 is not null
           and not exists (select 1 from public.cemetery_channel_blocks b where b.org_id = p_org_id and b.channel = 'sms' and b.address = r.phone_e164)
        then 'sms'
      when r.channel = 'sms' and r.email is not null then 'email'
      else 'print' end;
    v_address := case v_channel when 'sms' then r.phone_e164 when 'email' then r.email end;
    if v_channel = 'print' then
      update public.cemetery_statements set fallback_channel = 'print', fallback_at = now() where id = r.id;
      v_print := v_print + 1;
    else
      v_msg := public.cemetery_enqueue_message(p_org_id, v_channel, v_address,
                 public.cemetery_statement_text((select s from public.cemetery_statements s where s.id = r.id), v_org_name, v_channel),
                 'transactional', r.purchaser_id, null, 'monthly_statement', null, null, 'system', 'stmt-fb-' || r.id::text);
      update public.cemetery_statements
         set fallback_channel = v_channel, fallback_message_id = (v_msg ->> 'message_id')::uuid, fallback_at = now()
       where id = r.id;
      v_queued := v_queued + 1;
    end if;
  end loop;
  return jsonb_build_object('queued', v_queued, 'to_print', v_print);
end;
$$;

-- Delivery overview for a month (RLS: accountant+ of the organisation).
create or replace function public.cemetery_statement_delivery(p_org_id uuid, p_period date)
returns table (statement_id uuid, purchaser_id uuid, full_name text, closing_balance numeric, channel text, delivery text,
               fallback_channel text, fallback_delivery text, needs_print boolean)
language sql
stable
security invoker
set search_path = public
as $$
  select s.id, s.purchaser_id, h.full_name, s.closing_balance, s.channel, m.status, s.fallback_channel, fm.status,
         s.channel = 'print' or coalesce(s.fallback_channel = 'print', false)
    from public.cemetery_statements s
    join public.cemetery_purchasers h on h.id = s.purchaser_id
    left join public.cemetery_messages m on m.id = s.message_id
    left join public.cemetery_messages fm on fm.id = s.fallback_message_id
   where s.org_id = p_org_id and s.period = date_trunc('month', p_period)::date
   order by h.full_name;
$$;

-- ---------------------------------------------------------------------------------------------------------------
-- RLS and privileges
-- ---------------------------------------------------------------------------------------------------------------
alter table public.cemetery_statement_runs enable row level security;
alter table public.cemetery_statements enable row level security;
create policy cemetery_statement_runs_select on public.cemetery_statement_runs
  for select to authenticated using (org_id in (select public.cemetery_org_ids('accountant')));
create policy cemetery_statements_select on public.cemetery_statements
  for select to authenticated using (org_id in (select public.cemetery_org_ids('accountant')));
revoke all on public.cemetery_statement_runs, public.cemetery_statements from anon, authenticated;
grant select on public.cemetery_statement_runs, public.cemetery_statements to authenticated;
grant all on public.cemetery_statement_runs, public.cemetery_statements to service_role;

revoke all on function public.cemetery_statements_guard() from public, anon, authenticated;
revoke all on function public.cemetery_statement_text(public.cemetery_statements, text, text) from public, anon, authenticated;
revoke all on function public.cemetery_run_statements(uuid, date, boolean) from public, anon;
revoke all on function public.cemetery_queue_statement_fallbacks(uuid) from public, anon;
revoke all on function public.cemetery_statement_delivery(uuid, date) from public, anon;
grant execute on function public.cemetery_run_statements(uuid, date, boolean) to authenticated, service_role;
grant execute on function public.cemetery_queue_statement_fallbacks(uuid) to authenticated, service_role;
grant execute on function public.cemetery_statement_delivery(uuid, date) to authenticated, service_role;
grant execute on function public.cemetery_statement_text(public.cemetery_statements, text, text) to service_role;
