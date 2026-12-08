-- Cemetery rights-holder portal foundation + mock payments (2026-11-09; owner brief priority 3).
--
-- Sign-in proves two things before anything is shown:
--   1. Knowledge: the holder names a grave they hold (its reference, e.g. A-012) together with their recorded phone
--      number or e-mail address.
--   2. Possession: a one-time 6-digit code is sent to that RECORDED contact (never to an address typed in that differs
--      from the record). The code is stored only as a bcrypt hash, expires after 10 minutes, allows 5 attempts and
--      works once.
-- A request that matches nobody still creates a (decoy) challenge and gets the same answer, so the endpoint cannot be
-- used to find out who holds which grave. Requests are throttled per contact and per hashed IP in the database as
-- well as by the route's rate limiter.
--
-- A successful code opens a session: a random 256-bit token returned once and stored only as its SHA-256. Sessions
-- last 30 minutes from last use, never more than 12 hours, and are scoped to ONE holder in ONE organisation. Every
-- portal read goes through cemetery_portal_overview(token): the holder's own graves, invoices, payments and issued
-- rights documents. Co-holders' and other holders' data is never returned; burial details only when the organisation
-- has switched portal_show_burials on (a POPIA decision for the owner).
--
-- Payments: there is NO real checkout. cemetery_portal_mock_pay records a clearly labelled TEST payment
-- (is_mock is always true) when the organisation has mock payments switched on. It never creates a ledger payment,
-- never allocates anything and never changes a balance.
--
-- Delivery of the code is the server's job (lib/cemetery/portal): until a real SMS/WhatsApp/e-mail provider is
-- approved only the mock sender exists. All functions here are service-role only.
--
-- Rollback: supabase/rollback/20260101000201_down.sql.

create table public.cemetery_portal_challenges (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete restrict,
  purchaser_id uuid, -- null: nobody matched (decoy); verification always fails
  channel text check (channel is null or channel in ('sms', 'whatsapp', 'email')),
  code_hash text not null,
  contact_hash text not null check (contact_hash ~ '^[0-9a-f]{64}$'),
  ip_hash text check (ip_hash is null or ip_hash ~ '^[0-9a-f]{64}$'),
  attempts integer not null default 0 check (attempts between 0 and 5),
  expires_at timestamptz not null,
  consumed_at timestamptz,
  created_at timestamptz not null default now(),
  foreign key (purchaser_id, org_id) references public.cemetery_purchasers(id, org_id) on delete restrict
);

create index cemetery_portal_challenges_contact_idx on public.cemetery_portal_challenges (org_id, contact_hash, created_at);
create index cemetery_portal_challenges_ip_idx on public.cemetery_portal_challenges (org_id, ip_hash, created_at)
  where ip_hash is not null;

create table public.cemetery_portal_sessions (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete restrict,
  purchaser_id uuid not null,
  challenge_id uuid not null unique references public.cemetery_portal_challenges(id) on delete restrict,
  token_hash text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  expires_at timestamptz not null,
  hard_expires_at timestamptz not null,
  revoked_at timestamptz,
  last_seen_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  unique (id, org_id),
  foreign key (purchaser_id, org_id) references public.cemetery_purchasers(id, org_id) on delete restrict,
  check (expires_at <= hard_expires_at)
);

create table public.cemetery_portal_mock_payments (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete restrict,
  purchaser_id uuid not null,
  invoice_id uuid not null,
  session_id uuid not null,
  reference text not null unique check (reference ~ '^TEST-[0-9A-F]{12}$'),
  amount numeric(12, 2) not null check (amount > 0),
  outcome text not null check (outcome in ('mock_succeeded', 'mock_failed')),
  is_mock boolean not null default true check (is_mock),
  created_at timestamptz not null default now(),
  foreign key (purchaser_id, org_id) references public.cemetery_purchasers(id, org_id) on delete restrict,
  foreign key (invoice_id, org_id) references public.cemetery_invoices(id, org_id) on delete restrict,
  foreign key (session_id, org_id) references public.cemetery_portal_sessions(id, org_id) on delete restrict
);

comment on table public.cemetery_portal_mock_payments is
  'TEST payments from the holder portal demo. No money moves; never a ledger payment; never changes a balance.';

alter table public.cemetery_portal_challenges enable row level security;
alter table public.cemetery_portal_sessions enable row level security;
alter table public.cemetery_portal_mock_payments enable row level security;

revoke all on public.cemetery_portal_challenges, public.cemetery_portal_sessions, public.cemetery_portal_mock_payments
  from anon, authenticated;
-- Staff may see that a holder used the portal and any test payments; never code or token hashes.
grant select (id, org_id, purchaser_id, expires_at, hard_expires_at, revoked_at, last_seen_at, created_at)
  on public.cemetery_portal_sessions to authenticated;
grant select on public.cemetery_portal_mock_payments to authenticated;
create policy cemetery_portal_sessions_select on public.cemetery_portal_sessions
  for select to authenticated using (org_id in (select public.cemetery_org_ids('accountant')));
create policy cemetery_portal_mock_payments_select on public.cemetery_portal_mock_payments
  for select to authenticated using (org_id in (select public.cemetery_org_ids('accountant')));

create trigger cemetery_portal_mock_payments_immutable before update or delete on public.cemetery_portal_mock_payments
  for each row execute function public.cemetery_ledger_immutable();
-- Sign-in and sign-out are audited; the sliding-expiry touch on every request is not (UPDATE OF revoked_at only).
create trigger cemetery_portal_sessions_audit_trigger after insert or update of revoked_at on public.cemetery_portal_sessions
  for each row execute function public.cemetery_audit_trigger('id', 'purchaser_id', 'hard_expires_at', 'revoked_at');
create trigger cemetery_portal_mock_payments_audit_trigger after insert on public.cemetery_portal_mock_payments
  for each row execute function public.cemetery_audit_trigger('id', 'purchaser_id', 'invoice_id', 'reference', 'amount',
                                                                'outcome', 'is_mock');

-- ---------------------------------------------------------------------------------------------------------------
-- Sign-in
-- ---------------------------------------------------------------------------------------------------------------

create or replace function public.cemetery_portal_settings(p_public_key text)
returns public.cemetery_public_settings
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_s public.cemetery_public_settings;
begin
  v_s := public.cemetery_public_settings_for_key(p_public_key);
  if not v_s.portal_enabled then
    raise exception 'cemetery_public_not_found' using errcode = 'P0002';
  end if;
  return v_s;
end;
$$;

create or replace function public.cemetery_portal_start(p_public_key text, p_contact text, p_site_reference text,
                                                       p_ip_hash text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_s public.cemetery_public_settings;
  v_contact text := lower(btrim(coalesce(p_contact, '')));
  v_is_email boolean;
  v_contact_hash text;
  v_holder public.cemetery_purchasers;
  v_code text;
  v_channel text;
  v_id uuid;
begin
  v_s := public.cemetery_portal_settings(p_public_key);
  v_is_email := position('@' in v_contact) > 0;
  if not (v_is_email and v_contact ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$') and not (v_contact ~ '^\+[1-9][0-9]{7,14}$') then
    raise exception 'cemetery_portal_invalid: enter your phone number or e-mail address' using errcode = '22023';
  end if;
  if length(btrim(coalesce(p_site_reference, ''))) not between 1 and 40 then
    raise exception 'cemetery_portal_invalid: enter the reference of a grave you hold' using errcode = '22023';
  end if;
  v_contact_hash := encode(extensions.digest(v_s.org_id::text || ':' || v_contact, 'sha256'), 'hex');
  -- Serialise concurrent requests for the same contact so the throttle counts cannot be raced.
  perform pg_advisory_xact_lock(hashtextextended('cemetery_portal:' || v_contact_hash, 0));

  if (select count(*) from public.cemetery_portal_challenges
       where org_id = v_s.org_id and contact_hash = v_contact_hash and created_at > now() - interval '15 minutes') >= 3
     or (p_ip_hash is not null and (select count(*) from public.cemetery_portal_challenges
                                     where org_id = v_s.org_id and ip_hash = p_ip_hash
                                       and created_at > now() - interval '15 minutes') >= 10) then
    raise exception 'cemetery_public_rate_limited: too many sign-in attempts, please wait 15 minutes' using errcode = '53400';
  end if;

  select h.* into v_holder
    from public.cemetery_purchasers h
   where h.org_id = v_s.org_id and h.archived_at is null
     and ((v_is_email and lower(h.email) = v_contact) or (not v_is_email and h.phone_e164 = v_contact))
     and exists (select 1 from public.cemetery_sales sa
                   join public.cemetery_sites si on si.id = sa.site_id
                  where sa.holder_purchaser_id = h.id and sa.status = 'active'
                    and si.reference = upper(btrim(p_site_reference)))
   limit 1;

  -- Per-holder lockout: after 10 wrong codes in 24 hours across all challenges, no further code is sent (the answer
  -- stays the same, so this reveals nothing).
  if v_holder.id is not null and (select coalesce(sum(c.attempts), 0) from public.cemetery_portal_challenges c
                                  where c.purchaser_id = v_holder.id and c.consumed_at is null
                                    and c.created_at > now() - interval '24 hours') >= 10 then
    v_holder := null;
  end if;

  v_code := lpad(((('x' || encode(extensions.gen_random_bytes(4), 'hex'))::bit(32)::bigint) % 1000000)::text, 6, '0');
  if v_holder.id is not null then
    v_channel := case when v_is_email then 'email'
                      when v_holder.preferred_channel = 'whatsapp' then 'whatsapp'
                      else 'sms' end;
  end if;
  insert into public.cemetery_portal_challenges (org_id, purchaser_id, channel, code_hash, contact_hash, ip_hash, expires_at)
  values (v_s.org_id, v_holder.id, v_channel, extensions.crypt(v_code, extensions.gen_salt('bf', 8)), v_contact_hash,
          p_ip_hash, now() + interval '10 minutes')
  returning id into v_id;

  -- The code leaves the database only for delivery to the RECORDED contact, and only when someone matched.
  return jsonb_build_object(
    'challenge_id', v_id,
    'delivery', case when v_holder.id is null then null
                     else jsonb_build_object('channel', v_channel,
                                             'address', case when v_is_email then lower(v_holder.email) else v_holder.phone_e164 end,
                                             'code', v_code, 'org_id', v_s.org_id, 'purchaser_id', v_holder.id,
                                             'language', v_holder.preferred_language) end);
end;
$$;

-- Wrong codes are answered with ok=false (not an exception) so the attempt count is committed.
create or replace function public.cemetery_portal_verify(p_public_key text, p_challenge_id uuid, p_code text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_s public.cemetery_public_settings;
  v_c public.cemetery_portal_challenges;
  v_token text;
  v_expires timestamptz;
begin
  v_s := public.cemetery_portal_settings(p_public_key);
  select * into v_c from public.cemetery_portal_challenges
   where id = p_challenge_id and org_id = v_s.org_id for update;
  if not found or v_c.consumed_at is not null or v_c.expires_at <= now() or v_c.attempts >= 5 then
    return jsonb_build_object('ok', false, 'reason', 'expired');
  end if;
  update public.cemetery_portal_challenges set attempts = attempts + 1 where id = v_c.id;
  -- bcrypt runs for every attempt, decoy or real, so response time does not reveal whether anyone matched.
  if extensions.crypt(coalesce(p_code, ''), v_c.code_hash) <> v_c.code_hash or v_c.purchaser_id is null
     or coalesce(p_code, '') !~ '^[0-9]{6}$' then
    return jsonb_build_object('ok', false, 'reason', 'wrong_code', 'attempts_left', greatest(0, 4 - v_c.attempts));
  end if;

  update public.cemetery_portal_challenges set consumed_at = now() where id = v_c.id;
  v_token := encode(extensions.gen_random_bytes(32), 'hex');
  v_expires := now() + interval '30 minutes';
  insert into public.cemetery_portal_sessions (org_id, purchaser_id, challenge_id, token_hash, expires_at, hard_expires_at)
  values (v_s.org_id, v_c.purchaser_id, v_c.id, encode(extensions.digest(v_token, 'sha256'), 'hex'), v_expires,
          now() + interval '12 hours');
  return jsonb_build_object('ok', true, 'token', v_token, 'expires_at', v_expires);
end;
$$;

-- Resolves a token to its live session (sliding 30-minute expiry, 12-hour cap). Internal.
create or replace function public.cemetery_portal_session(p_public_key text, p_token text)
returns public.cemetery_portal_sessions
language plpgsql
security definer
set search_path = public
as $$
declare
  v_s public.cemetery_public_settings;
  v_row public.cemetery_portal_sessions;
begin
  v_s := public.cemetery_portal_settings(p_public_key);
  if coalesce(p_token, '') !~ '^[0-9a-f]{64}$' then
    raise exception 'cemetery_portal_session_invalid' using errcode = '28000';
  end if;
  update public.cemetery_portal_sessions ps
     set last_seen_at = now(), expires_at = least(now() + interval '30 minutes', ps.hard_expires_at)
   where ps.token_hash = encode(extensions.digest(p_token, 'sha256'), 'hex')
     and ps.org_id = v_s.org_id and ps.revoked_at is null and ps.expires_at > now()
     and exists (select 1 from public.cemetery_purchasers h where h.id = ps.purchaser_id and h.archived_at is null)
  returning ps.* into v_row;
  if v_row.id is null then
    raise exception 'cemetery_portal_session_invalid' using errcode = '28000';
  end if;
  return v_row;
end;
$$;

create or replace function public.cemetery_portal_logout(p_public_key text, p_token text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_s public.cemetery_public_settings;
begin
  v_s := public.cemetery_portal_settings(p_public_key);
  update public.cemetery_portal_sessions set revoked_at = now()
   where token_hash = encode(extensions.digest(coalesce(p_token, ''), 'sha256'), 'hex')
     and org_id = v_s.org_id and revoked_at is null;
end;
$$;

-- ---------------------------------------------------------------------------------------------------------------
-- Holder's own records
-- ---------------------------------------------------------------------------------------------------------------

create or replace function public.cemetery_portal_overview(p_public_key text, p_token text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_s public.cemetery_public_settings;
  v_sess public.cemetery_portal_sessions;
  v_h public.cemetery_purchasers;
begin
  v_s := public.cemetery_portal_settings(p_public_key);
  v_sess := public.cemetery_portal_session(p_public_key, p_token);
  select * into v_h from public.cemetery_purchasers where id = v_sess.purchaser_id and org_id = v_sess.org_id;

  return jsonb_build_object(
    'holder', jsonb_build_object(
      'full_name', v_h.full_name,
      'phone', case when v_h.phone_e164 is null then null else '•••• ' || right(v_h.phone_e164, 4) end,
      'email', case when v_h.email is null then null
                    else left(v_h.email, 1) || '•••@' || split_part(v_h.email, '@', 2) end),
    'session_expires_at', v_sess.expires_at,
    'graves', (select coalesce(jsonb_agg(jsonb_build_object(
                  'sale_number', sa.sale_number, 'sale_date', sa.sale_date, 'status', sa.status,
                  'tenure_model', sa.tenure_model, 'site_reference', si.reference, 'site_type', si.site_type,
                  'cemetery', c.name, 'section', sec.name, 'price', sa.price, 'balance_due', b.balance_due)
                  order by sa.sale_date, sa.sale_number), '[]'::jsonb)
                 from public.cemetery_sales sa
                 join public.cemetery_sites si on si.id = sa.site_id
                 join public.cemeteries c on c.id = sa.cemetery_id
                 join public.cemetery_sections sec on sec.id = si.section_id
                 join public.cemetery_sale_balances b on b.sale_id = sa.id
                where sa.org_id = v_sess.org_id and sa.holder_purchaser_id = v_h.id and sa.status = 'active'),
    'invoices', (select coalesce(jsonb_agg(jsonb_build_object(
                    'id', ib.invoice_id, 'number', ib.number, 'issue_date', ib.issue_date, 'due_date', ib.due_date,
                    'total', ib.gross_total, 'outstanding', ib.outstanding) order by ib.issue_date desc, ib.number desc), '[]'::jsonb)
                   from public.cemetery_invoice_balances ib
                  where ib.org_id = v_sess.org_id and ib.purchaser_id = v_h.id and ib.kind = 'invoice'
                    and ib.status = 'issued'),
    'payments', (select coalesce(jsonb_agg(x order by x ->> 'date' desc), '[]'::jsonb) from (
                   select jsonb_build_object('receipt', lp.receipt_number, 'date', lp.received_on, 'amount', lp.amount) x
                     from public.cemetery_ledger_payments lp
                    where lp.org_id = v_sess.org_id and lp.purchaser_id = v_h.id
                   union all
                   select jsonb_build_object('receipt', p.receipt_number, 'date', p.paid_on, 'amount', p.amount)
                     from public.cemetery_payments p
                     join public.cemetery_sales sa on sa.id = p.sale_id
                    -- Grave payments the holder made themselves on a grave they still hold (never a former or
                    -- later holder's payments).
                    where p.org_id = v_sess.org_id and sa.purchaser_id = v_h.id and sa.holder_purchaser_id = v_h.id) pay),
    'rights_documents', (select coalesce(jsonb_agg(jsonb_build_object(
                            'kind', rd.kind, 'number', rd.number, 'issued_at', rd.issued_at,
                            'site_reference', si.reference) order by rd.issued_at desc), '[]'::jsonb)
                           from public.cemetery_rights_documents rd
                           join public.cemetery_sales sa on sa.id = rd.sale_id
                           join public.cemetery_sites si on si.id = sa.site_id
                          where rd.org_id = v_sess.org_id and sa.holder_purchaser_id = v_h.id and sa.status = 'active'
                            and rd.status = 'issued'),
    'burials', case when v_s.portal_show_burials then
                 (select coalesce(jsonb_agg(jsonb_build_object('site_reference', si.reference,
                                   'deceased_name', bu.deceased_full_name, 'burial_date', bu.burial_date)
                                   order by bu.burial_date), '[]'::jsonb)
                    from public.cemetery_burials bu
                    join public.cemetery_sales sa on sa.id = bu.sale_id
                    join public.cemetery_sites si on si.id = bu.site_id
                   where bu.org_id = v_sess.org_id and sa.holder_purchaser_id = v_h.id and sa.status = 'active')
               end,
    'test_payments', (select coalesce(jsonb_agg(jsonb_build_object('reference', m.reference, 'amount', m.amount,
                         'outcome', m.outcome, 'created_at', m.created_at, 'invoice_number', i.number)
                         order by m.created_at desc), '[]'::jsonb)
                        from public.cemetery_portal_mock_payments m
                        join public.cemetery_invoices i on i.id = m.invoice_id
                       where m.org_id = v_sess.org_id and m.purchaser_id = v_h.id),
    'online_payments', jsonb_build_object('live', false, 'test_mode', v_s.mock_payments_enabled));
end;
$$;

create or replace function public.cemetery_portal_mock_pay(p_public_key text, p_token text, p_invoice_id uuid,
                                                          p_outcome text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_s public.cemetery_public_settings;
  v_sess public.cemetery_portal_sessions;
  v_outstanding numeric;
  v_ref text;
begin
  v_s := public.cemetery_portal_settings(p_public_key);
  v_sess := public.cemetery_portal_session(p_public_key, p_token);
  if not v_s.mock_payments_enabled then
    raise exception 'cemetery_payments_unavailable: online payment is not available' using errcode = '42501';
  end if;
  if p_outcome not in ('mock_succeeded', 'mock_failed') then
    raise exception 'cemetery_portal_invalid: unknown test outcome' using errcode = '22023';
  end if;
  select ib.outstanding into v_outstanding
    from public.cemetery_invoice_balances ib
   where ib.invoice_id = p_invoice_id and ib.org_id = v_sess.org_id and ib.purchaser_id = v_sess.purchaser_id
     and ib.kind = 'invoice' and ib.status = 'issued';
  if v_outstanding is null then
    raise exception 'cemetery_not_found' using errcode = 'P0002';
  end if;
  if v_outstanding <= 0 then
    raise exception 'cemetery_portal_invalid: this invoice has nothing outstanding' using errcode = '22023';
  end if;
  v_ref := 'TEST-' || upper(encode(extensions.gen_random_bytes(6), 'hex'));
  insert into public.cemetery_portal_mock_payments (org_id, purchaser_id, invoice_id, session_id, reference, amount, outcome)
  values (v_sess.org_id, v_sess.purchaser_id, p_invoice_id, v_sess.id, v_ref, v_outstanding, p_outcome);
  return jsonb_build_object('reference', v_ref, 'amount', v_outstanding, 'outcome', p_outcome, 'is_mock', true,
                            'balance_changed', false);
end;
$$;

-- Staff: sign a holder out everywhere (lost phone, changed contact details).
create or replace function public.cemetery_portal_revoke_sessions(p_purchaser_id uuid)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_org uuid;
  v_n integer;
begin
  select org_id into v_org from public.cemetery_purchasers where id = p_purchaser_id;
  if v_org is null then
    raise exception 'cemetery_not_found' using errcode = 'P0002';
  end if;
  perform public.cemetery_require_role(v_org, 'manager');
  update public.cemetery_portal_sessions set revoked_at = now()
   where purchaser_id = p_purchaser_id and revoked_at is null and expires_at > now();
  get diagnostics v_n = row_count;
  -- Codes already sent but not yet used stop working too (lost phone, changed contact details).
  -- Closing them also lifts a lockout: closed (consumed) codes no longer count towards it.
  update public.cemetery_portal_challenges set expires_at = now(), consumed_at = now()
   where purchaser_id = p_purchaser_id and consumed_at is null;
  return v_n;
end;
$$;

do $$
declare
  f text;
begin
  foreach f in array array[
    'public.cemetery_portal_settings(text)',
    'public.cemetery_portal_start(text, text, text, text)',
    'public.cemetery_portal_verify(text, uuid, text)',
    'public.cemetery_portal_session(text, text)',
    'public.cemetery_portal_logout(text, text)',
    'public.cemetery_portal_overview(text, text)',
    'public.cemetery_portal_mock_pay(text, text, uuid, text)'] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
  revoke all on function public.cemetery_portal_revoke_sessions(uuid) from public, anon;
  grant execute on function public.cemetery_portal_revoke_sessions(uuid) to authenticated, service_role;
end $$;
