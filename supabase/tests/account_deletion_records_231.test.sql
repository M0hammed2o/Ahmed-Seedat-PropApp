-- Account deletion (174 + 228/231) keeps the landlord's financial, maintenance and audit records.
--
-- A tenant with a lease, an invoice, a payment, an audit event, a maintenance ticket, WhatsApp history and a
-- STOP record deletes their portal account. The conversation step may change ONLY the four conversation
-- tables; this test fingerprints EVERY other table in public before and after, so a future change that
-- touches any other record (invoices, payments, journal, audit, leases, tickets, ...) fails here.
begin;
select plan(9);

insert into auth.users (id, email) values ('d2320000-0000-0000-0000-000000000001', 'c232-tenant@test.propertyvault.example');
insert into public.organizations (id, legal_name, org_type, status) values
  ('d2320000-0000-0000-0000-00000000000a', 'C232 Org', 'agency', 'active');
insert into public.properties (id, org_id, nickname, address_line1, city) values
  ('d2320000-0000-0000-0000-0000000000b1', 'd2320000-0000-0000-0000-00000000000a', 'C232 House', '1 Test Road', 'Durban');
insert into public.units (id, org_id, property_id, unit_label) values
  ('d2320000-0000-0000-0000-0000000000c1', 'd2320000-0000-0000-0000-00000000000a', 'd2320000-0000-0000-0000-0000000000b1', 'Unit 1');
insert into public.tenants (id, org_id, full_name, status, user_id, phone) values
  ('d2320000-0000-0000-0000-0000000000e1', 'd2320000-0000-0000-0000-00000000000a', 'C232 Tenant', 'active', 'd2320000-0000-0000-0000-000000000001', '+27840000001');
insert into public.leases (id, org_id, unit_id, start_date, rent_amount, status) values
  ('d2320000-0000-0000-0000-0000000000d1', 'd2320000-0000-0000-0000-00000000000a', 'd2320000-0000-0000-0000-0000000000c1', current_date - 200, 5000, 'active');
insert into public.lease_tenants (lease_id, tenant_id) values
  ('d2320000-0000-0000-0000-0000000000d1', 'd2320000-0000-0000-0000-0000000000e1');
insert into public.invoices (id, org_id, lease_id, tenant_id, period, amount, invoice_number) values
  ('d2320000-0000-0000-0000-0000000000a1', 'd2320000-0000-0000-0000-00000000000a', 'd2320000-0000-0000-0000-0000000000d1',
   'd2320000-0000-0000-0000-0000000000e1', date_trunc('month', current_date)::date, 5000, 'C232-0001');
insert into public.invoice_payments (invoice_id, org_id, tenant_id, amount, paid_at, method) values
  ('d2320000-0000-0000-0000-0000000000a1', 'd2320000-0000-0000-0000-00000000000a', 'd2320000-0000-0000-0000-0000000000e1', 2000, current_date - 3, 'eft');
insert into public.audit_events (org_id, actor_user_id, actor_type, action, entity_type, entity_id) values
  ('d2320000-0000-0000-0000-00000000000a', 'd2320000-0000-0000-0000-000000000001', 'user', 'c232.test_event', 'invoice', 'd2320000-0000-0000-0000-0000000000a1');
insert into public.maintenance_tickets (org_id, property_id, submitted_by_tenant_id, summary) values
  ('d2320000-0000-0000-0000-00000000000a', 'd2320000-0000-0000-0000-0000000000b1', 'd2320000-0000-0000-0000-0000000000e1', 'C232 geyser leak (reported on WhatsApp)');
insert into public.tenant_conversations (id, org_id, tenant_id, phone_e164) values
  ('d2320000-0000-0000-0000-0000000000f1', 'd2320000-0000-0000-0000-00000000000a', 'd2320000-0000-0000-0000-0000000000e1', '+27840000001');
insert into public.tenant_conversation_messages (org_id, conversation_id, direction, sender, body, intent, status) values
  ('d2320000-0000-0000-0000-00000000000a', 'd2320000-0000-0000-0000-0000000000f1', 'inbound', 'tenant', 'My geyser leaks', 'maintenance', 'received');
insert into public.whatsapp_messages (org_id, direction, to_number, from_number, body, status, created_at) values
  ('d2320000-0000-0000-0000-00000000000a', 'inbound', '27800000000', '27840000001', 'My geyser leaks', 'delivered', now() - interval '500 days');
insert into public.tenant_consent_events (org_id, tenant_id, channel, event, source, evidence) values
  ('d2320000-0000-0000-0000-00000000000a', 'd2320000-0000-0000-0000-0000000000e1', 'whatsapp', 'withdrawn', 'stop_keyword', 'STOP');

-- Fingerprint every public base table except the four the conversation step may change.
create temporary table c232_snap (tbl text primary key, fp text) on commit drop;
create or replace function pg_temp.c232_fingerprint() returns void language plpgsql as $$
declare t record; v text;
begin
  for t in select c.relname from pg_class c
            where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p')
              and c.relname not in ('tenant_conversations', 'tenant_conversation_messages', 'whatsapp_messages', 'tenant_consent_events')
  loop
    execute format('select md5(coalesce(string_agg(x::text, %L order by x::text), %L)) from public.%I x', chr(10), '', t.relname) into v;
    insert into c232_snap (tbl, fp) values (t.relname, v)
      on conflict (tbl) do update set fp = case when c232_snap.fp = excluded.fp then c232_snap.fp else 'CHANGED' end;
  end loop;
end $$;
select pg_temp.c232_fingerprint();

update auth.users set email = 'deleted-d2320000-0000-0000-0000-000000000001@deleted.proplyst.invalid', banned_until = now() + interval '100 years'
 where id = 'd2320000-0000-0000-0000-000000000001';
select lives_ok($$ select public.anonymise_deleted_account_conversations('d2320000-0000-0000-0000-000000000001') $$,
  'the conversation step of account deletion runs');
select pg_temp.c232_fingerprint();

select is((select string_agg(tbl, ', ') from c232_snap where fp = 'CHANGED'), null,
  'no table other than the four conversation tables changed (invoices, payments, journal, audit, leases, tickets, tenants ...)');
select is((select amount from public.invoices where id = 'd2320000-0000-0000-0000-0000000000a1'), 5000::numeric, 'the invoice is kept as it was');
select is((select sum(amount) from public.invoice_payments where invoice_id = 'd2320000-0000-0000-0000-0000000000a1'), 2000::numeric, 'the payment is kept');
select is((select count(*)::int from public.audit_events where action = 'c232.test_event' and actor_user_id = 'd2320000-0000-0000-0000-000000000001'), 1,
  'the audit event still names the (anonymised) actor');
select is((select summary from public.maintenance_tickets where property_id = 'd2320000-0000-0000-0000-0000000000b1'), 'C232 geyser leak (reported on WhatsApp)',
  'the maintenance ticket raised from the conversation is kept');
select is((select body from public.tenant_conversation_messages where conversation_id = 'd2320000-0000-0000-0000-0000000000f1'), '[removed: account deleted]',
  'the conversation text is removed');
select is((select body is null and from_number = 'redacted' from public.whatsapp_messages where org_id = 'd2320000-0000-0000-0000-00000000000a'), true,
  'the historical (500-day-old) WhatsApp log row is redacted');
select is((select event || '/' || evidence from public.tenant_consent_events where tenant_id = 'd2320000-0000-0000-0000-0000000000e1'), 'withdrawn/[redacted]',
  'the opt-out record is kept, its evidence redacted');

select * from finish();
rollback;
