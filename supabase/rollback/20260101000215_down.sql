-- ROLLBACK of migration 215 (verified grave locations). NOT a migration: run by hand, as one transaction
-- (psql -1 -v ON_ERROR_STOP=1 -f ...), with the pre-215 app code. Refuses while location verifications exist (they are
-- the record of who verified which survey data). Coordinates themselves (199) are untouched.
do $$
begin
  if exists (select 1 from public.cemetery_location_verifications) then
    raise exception 'Rollback refused: location verifications exist.';
  end if;
end $$;

drop function if exists public.cemetery_set_location_publishing(uuid, boolean);
drop function if exists public.cemetery_verify_site_locations(uuid, text[], text);
drop trigger if exists cemetery_sites_gps_verify_guard on public.cemetery_sites;
drop trigger if exists cemeteries_publish_locations_guard on public.cemeteries;
drop function if exists public.cemetery_sites_gps_verify_guard();
drop function if exists public.cemeteries_publish_locations_guard();
drop table if exists public.cemetery_location_verifications;
drop function if exists public.cemetery_location_verifications_guard();

drop trigger if exists cemetery_sites_audit_trigger on public.cemetery_sites;
create trigger cemetery_sites_audit_trigger after update or delete on public.cemetery_sites
  for each row execute function public.cemetery_audit_trigger('id', 'reference', 'sale_status', 'burial_status', 'list_price',
                                                              'max_interments', 'reserved_until', 'latitude', 'longitude', 'gps_source');
drop trigger if exists cemeteries_audit_trigger on public.cemeteries;
create trigger cemeteries_audit_trigger after insert or update or delete on public.cemeteries
  for each row execute function public.cemetery_audit_trigger('id', 'name', 'tenure_model', 'is_demo');

alter table public.cemetery_sites drop constraint if exists cemetery_sites_gps_verified;
alter table public.cemetery_sites drop column if exists gps_verified_at, drop column if exists gps_verified_by;
alter table public.cemeteries drop column if exists publish_verified_locations;

-- Holder portal: the migration 201 body, verbatim.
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
