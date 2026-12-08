-- Verified grave locations (owner brief 2026-11-19: "Actual grave locations must only be published once verified
-- survey data is provided").
--   * A grave's coordinates count as VERIFIED only when they come from a survey (gps_source = 'survey') and a signed-in
--     manager has verified them, with a note, in a recorded batch. The service role cannot verify.
--   * Any later change to the coordinates or their source clears the verification automatically.
--   * Each cemetery has its own switch, publish_verified_locations (off by default), set by a signed-in manager.
--   * The holder portal shows a grave's location only when the switch is on AND that grave is verified. No other
--     customer-facing surface returns coordinates.
--   * Clients keep INSERT/UPDATE on cemeteries and cemetery_sites (migration 184), so the new columns change only inside
--     the functions below (transaction-local flags), enforced by triggers for every caller.
-- Rollback: supabase/rollback/20260101000215_down.sql.

alter table public.cemetery_sites
  add column gps_verified_at timestamptz,
  add column gps_verified_by uuid references auth.users(id) on delete set null,
  add constraint cemetery_sites_gps_verified check (gps_verified_at is null or (latitude is not null and gps_source = 'survey'));

alter table public.cemeteries
  add column publish_verified_locations boolean not null default false;

create table public.cemetery_location_verifications (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete restrict,
  cemetery_id uuid not null references public.cemeteries(id) on delete restrict,
  site_count integer not null check (site_count > 0),
  note text not null check (length(btrim(note)) between 1 and 500),
  verified_by uuid not null references auth.users(id) on delete restrict,
  verified_at timestamptz not null default now()
);
create index cemetery_location_verifications_cemetery on public.cemetery_location_verifications (cemetery_id, verified_at desc);

create or replace function public.cemetery_location_verifications_guard()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  raise exception 'cemetery_history_immutable: location verifications are kept' using errcode = 'P0001';
end;
$$;
create trigger cemetery_location_verifications_guard before update or delete on public.cemetery_location_verifications
  for each row execute function public.cemetery_location_verifications_guard();
create trigger cemetery_location_verifications_no_truncate before truncate on public.cemetery_location_verifications
  for each statement execute function public.cemetery_location_verifications_guard();

alter table public.cemetery_location_verifications enable row level security;
create policy cemetery_location_verifications_select on public.cemetery_location_verifications
  for select to authenticated using (org_id in (select public.cemetery_org_ids('viewer')));
revoke all on public.cemetery_location_verifications from anon, authenticated;
grant select on public.cemetery_location_verifications to authenticated;
grant all on public.cemetery_location_verifications to service_role;

-- Sites: a coordinate change clears the verification; setting it is possible only inside the verify function.
create or replace function public.cemetery_sites_gps_verify_guard()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if TG_OP = 'INSERT' then
    if new.gps_verified_at is not null or new.gps_verified_by is not null then
      raise exception 'cemetery_forbidden: grave locations are verified through the verification function only' using errcode = '42501';
    end if;
    return new;
  end if;
  if (new.latitude, new.longitude, new.gps_source) is distinct from (old.latitude, old.longitude, old.gps_source) then
    new.gps_verified_at := null;
    new.gps_verified_by := null;
  elsif (new.gps_verified_at, new.gps_verified_by) is distinct from (old.gps_verified_at, old.gps_verified_by)
        and new.gps_verified_at is not null
        and coalesce(current_setting('cemetery.gps_verify', true), '') <> new.cemetery_id::text then
    raise exception 'cemetery_forbidden: grave locations are verified through the verification function only' using errcode = '42501';
  end if;
  return new;
end;
$$;
create trigger cemetery_sites_gps_verify_guard before insert or update on public.cemetery_sites
  for each row execute function public.cemetery_sites_gps_verify_guard();

-- Cemeteries: the publishing switch changes only inside its function.
create or replace function public.cemeteries_publish_locations_guard()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if TG_OP = 'INSERT' then
    if new.publish_verified_locations then
      raise exception 'cemetery_forbidden: location publishing is switched on through its function only' using errcode = '42501';
    end if;
    return new;
  end if;
  if new.publish_verified_locations is distinct from old.publish_verified_locations
     and coalesce(current_setting('cemetery.publish_locations', true), '') <> new.id::text then
    raise exception 'cemetery_forbidden: location publishing is switched on through its function only' using errcode = '42501';
  end if;
  return new;
end;
$$;
create trigger cemeteries_publish_locations_guard before insert or update on public.cemeteries
  for each row execute function public.cemeteries_publish_locations_guard();

drop trigger if exists cemetery_sites_audit_trigger on public.cemetery_sites;
create trigger cemetery_sites_audit_trigger after update or delete on public.cemetery_sites
  for each row execute function public.cemetery_audit_trigger('id', 'reference', 'sale_status', 'burial_status', 'list_price',
                                                              'max_interments', 'reserved_until', 'latitude', 'longitude',
                                                              'gps_source', 'gps_verified_at');
drop trigger if exists cemeteries_audit_trigger on public.cemeteries;
create trigger cemeteries_audit_trigger after insert or update or delete on public.cemeteries
  for each row execute function public.cemetery_audit_trigger('id', 'name', 'tenure_model', 'is_demo', 'publish_verified_locations');
create trigger cemetery_location_verifications_audit_trigger after insert on public.cemetery_location_verifications
  for each row execute function public.cemetery_audit_trigger('id', 'cemetery_id', 'site_count', 'verified_by');

-- Manager+, signed in: verify survey coordinates for the named graves of one cemetery. All or nothing.
create or replace function public.cemetery_verify_site_locations(p_cemetery_id uuid, p_site_references text[], p_note text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_org uuid;
  v_refs text[];
  v_found integer;
  v_bad integer;
  v_n integer;
  v_id uuid;
begin
  select org_id into v_org from public.cemeteries where id = p_cemetery_id;
  if v_org is null then
    raise exception 'cemetery_not_found' using errcode = 'P0002';
  end if;
  perform public.cemetery_require_role(v_org, 'manager');
  if auth.uid() is null then
    raise exception 'cemetery_forbidden: grave locations are verified by a signed-in manager' using errcode = '42501';
  end if;
  if p_note is null or length(btrim(p_note)) = 0 then
    raise exception 'cemetery_reason_required' using errcode = '22023';
  end if;
  select coalesce(array_agg(distinct upper(btrim(r))), '{}') into v_refs
    from unnest(coalesce(p_site_references, '{}')) r where btrim(r) <> '';
  if cardinality(v_refs) = 0 or cardinality(v_refs) > 5000 then
    raise exception 'cemetery_invalid_input: name between 1 and 5000 graves' using errcode = '22023';
  end if;
  select count(*), count(*) filter (where s.latitude is null or s.gps_source is distinct from 'survey')
    into v_found, v_bad
    from public.cemetery_sites s
   where s.cemetery_id = p_cemetery_id and upper(s.reference) = any (v_refs);
  if v_found <> cardinality(v_refs) then
    raise exception 'cemetery_site_not_found: % of % graves were not found in this cemetery',
      cardinality(v_refs) - v_found, cardinality(v_refs) using errcode = 'P0002';
  end if;
  if v_bad > 0 then
    raise exception 'cemetery_location_not_survey: % graves have no survey coordinates', v_bad using errcode = '22023';
  end if;
  perform set_config('cemetery.gps_verify', p_cemetery_id::text, true);
  update public.cemetery_sites s
     set gps_verified_at = now(), gps_verified_by = auth.uid()
   where s.cemetery_id = p_cemetery_id and upper(s.reference) = any (v_refs);
  get diagnostics v_n = row_count;
  perform set_config('cemetery.gps_verify', '', true);
  insert into public.cemetery_location_verifications (org_id, cemetery_id, site_count, note, verified_by)
  values (v_org, p_cemetery_id, v_n, left(btrim(p_note), 500), auth.uid()) returning id into v_id;
  return jsonb_build_object('verified', v_n, 'verification_id', v_id);
end;
$$;

-- Manager+, signed in: show verified locations in the holder portal for this cemetery, or stop showing them.
create or replace function public.cemetery_set_location_publishing(p_cemetery_id uuid, p_publish boolean)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_org uuid;
begin
  select org_id into v_org from public.cemeteries where id = p_cemetery_id;
  if v_org is null then
    raise exception 'cemetery_not_found' using errcode = 'P0002';
  end if;
  perform public.cemetery_require_role(v_org, 'manager');
  if auth.uid() is null then
    raise exception 'cemetery_forbidden: location publishing is changed by a signed-in manager' using errcode = '42501';
  end if;
  perform set_config('cemetery.publish_locations', p_cemetery_id::text, true);
  update public.cemeteries set publish_verified_locations = coalesce(p_publish, false) where id = p_cemetery_id;
  perform set_config('cemetery.publish_locations', '', true);
end;
$$;

-- Holder portal (migration 201 body, plus a grave's location when published and verified).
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
                  'cemetery', c.name, 'section', sec.name, 'price', sa.price, 'balance_due', b.balance_due,
                  'location', case when c.publish_verified_locations and si.gps_verified_at is not null
                                   then jsonb_build_object('latitude', si.latitude, 'longitude', si.longitude) end)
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

revoke all on function public.cemetery_location_verifications_guard() from public, anon, authenticated;
revoke all on function public.cemetery_sites_gps_verify_guard() from public, anon, authenticated;
revoke all on function public.cemeteries_publish_locations_guard() from public, anon, authenticated;
revoke all on function public.cemetery_verify_site_locations(uuid, text[], text) from public, anon;
revoke all on function public.cemetery_set_location_publishing(uuid, boolean) from public, anon;
grant execute on function public.cemetery_verify_site_locations(uuid, text[], text) to authenticated, service_role;
grant execute on function public.cemetery_set_location_publishing(uuid, boolean) to authenticated, service_role;
