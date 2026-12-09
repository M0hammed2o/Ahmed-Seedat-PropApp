-- Migration 245: an existing account that signs in with Google (no password) is added directly as an active member;
-- an unconfirmed or email-only passwordless account still gets an activation provision. Fictional data.
begin;
select plan(9);

insert into auth.users (id, email, email_confirmed_at) values
  ('a2450000-0000-0000-0000-000000000001', 'm245-principal@test.propertyvault.example', now()),
  ('a2450000-0000-0000-0000-000000000002', 'm245-google@test.propertyvault.example', now()),
  ('a2450000-0000-0000-0000-000000000003', 'm245-email-only@test.propertyvault.example', now());
-- The Google account: a google identity, no password (as GoTrue stores an OAuth sign-up).
insert into auth.identities (id, provider_id, user_id, identity_data, provider, created_at, updated_at)
values (gen_random_uuid(), 'google-sub-m245', 'a2450000-0000-0000-0000-000000000002',
        jsonb_build_object('sub', 'google-sub-m245', 'email', 'm245-google@test.propertyvault.example'), 'google', now(), now());
-- The email-only account: an email identity, no password (an invitee who never finished activation).
insert into auth.identities (id, provider_id, user_id, identity_data, provider, created_at, updated_at)
values (gen_random_uuid(), 'a2450000-0000-0000-0000-000000000003', 'a2450000-0000-0000-0000-000000000003',
        jsonb_build_object('sub', 'a2450000-0000-0000-0000-000000000003', 'email', 'm245-email-only@test.propertyvault.example'), 'email', now(), now());

insert into public.organizations (id, legal_name, org_type, status, commercial_setup_completed_at)
values ('a245a000-0000-0000-0000-00000000000a', 'M245 Org', 'agency', 'active', now());
insert into public.organization_members (org_id, user_id, role, status, joined_at)
values ('a245a000-0000-0000-0000-00000000000a', 'a2450000-0000-0000-0000-000000000001', 'principal', 'active', now());
insert into public.properties (org_id, nickname, address_line1, city)
select 'a245a000-0000-0000-0000-00000000000a', 'M245 Property ' || g, g || ' Example Road', 'Exampleville' from generate_series(1, 3) g;

set local role authenticated;
set local "request.jwt.claim.sub" = 'a2450000-0000-0000-0000-000000000001';

select results_eq(
  $$ select is_existing_active_user, membership_activated from public.provision_staff_member(
       'a245a000-0000-0000-0000-00000000000a'::uuid, 'm245-google@test.propertyvault.example'::citext, 'Google User',
       'manager'::public.organization_member_role, 'all'::public.property_access_mode) $$,
  $$ values (true, true) $$,
  'an existing Google account (no password) is recognised as an existing user and activated directly');

reset role;
select results_eq(
  $$ select role::text, status::text, property_access_mode::text from public.organization_members
     where org_id = 'a245a000-0000-0000-0000-00000000000a' and user_id = 'a2450000-0000-0000-0000-000000000002' $$,
  $$ values ('manager'::text, 'active'::text, 'all'::text) $$,
  'the Google user is an active manager with all-property access');
select is(
  (select count(*)::int from public.property_access pa join public.properties p on p.id = pa.property_id
   where p.org_id = 'a245a000-0000-0000-0000-00000000000a' and pa.user_id = 'a2450000-0000-0000-0000-000000000002' and pa.property_role = 'administrator'),
  3, 'the Google user is administrator on every property (all-property access)');
select results_eq(
  $$ select status::text from public.organization_staff_provisions
     where org_id = 'a245a000-0000-0000-0000-00000000000a' and email = 'm245-google@test.propertyvault.example' $$,
  $$ values ('activated'::text) $$,
  'the provision is recorded as activated, so no activation link is ever needed or sent');
select is(
  (select count(*)::int from public.audit_events where org_id = 'a245a000-0000-0000-0000-00000000000a' and action = 'staff.provisioned_existing_user'),
  1, 'the direct activation is audited');

set local role authenticated;
set local "request.jwt.claim.sub" = 'a2450000-0000-0000-0000-000000000001';
select results_eq(
  $$ select is_existing_active_user, membership_activated from public.provision_staff_member(
       'a245a000-0000-0000-0000-00000000000a'::uuid, 'm245-email-only@test.propertyvault.example'::citext, 'Email Only',
       'agent'::public.organization_member_role, 'all'::public.property_access_mode) $$,
  $$ values (false, false) $$,
  'a confirmed email-only account without a password still needs activation (unchanged)');
select results_eq(
  $$ select is_existing_active_user, membership_activated from public.provision_staff_member(
       'a245a000-0000-0000-0000-00000000000a'::uuid, 'm245-brand-new@test.propertyvault.example'::citext, 'Brand New',
       'agent'::public.organization_member_role, 'all'::public.property_access_mode) $$,
  $$ values (false, false) $$,
  'a brand-new email still gets an activation provision (unchanged)');
reset role;
select is(
  (select count(*)::int from public.organization_members where org_id = 'a245a000-0000-0000-0000-00000000000a'
     and user_id = 'a2450000-0000-0000-0000-000000000003'),
  0, 'the email-only account is not made a member before activation');
select is(
  (select count(*)::int from public.organization_members where org_id = 'a245a000-0000-0000-0000-00000000000a'), 2,
  'exactly the principal and the Google user are members (no duplicates)');

select * from finish();
rollback;
