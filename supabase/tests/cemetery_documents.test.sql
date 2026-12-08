-- Cemetery documents (migration 195): upload registration, versions, four-eyes verification, templates (approval
-- reference, no "title deed"), configurable final-document rules, provisional and final issuance, supersede, revoke,
-- token verification, immutability and isolation.

begin;
select plan(45);

insert into auth.users (id, email) values
  ('f1000000-0000-0000-0000-000000000001', 'docs-a-manager@test.propertyvault.example'),
  ('f1000000-0000-0000-0000-000000000002', 'docs-a-principal@test.propertyvault.example'),
  ('f1000000-0000-0000-0000-000000000003', 'docs-b-principal@test.propertyvault.example');
insert into public.organizations (id, legal_name, trading_name, org_type, status, cemetery_enabled) values
  ('f1f10000-0000-0000-0000-00000000000a', 'Docs Test A (Pty) Ltd', 'Docs Memorial Park', 'agency', 'active', true),
  ('f1f10000-0000-0000-0000-00000000000b', 'Docs Test B', null, 'agency', 'active', true);
insert into public.organization_members (org_id, user_id, role, status, joined_at) values
  ('f1f10000-0000-0000-0000-00000000000a', 'f1000000-0000-0000-0000-000000000001', 'manager', 'active', now()),
  ('f1f10000-0000-0000-0000-00000000000a', 'f1000000-0000-0000-0000-000000000002', 'principal', 'active', now()),
  ('f1f10000-0000-0000-0000-00000000000b', 'f1000000-0000-0000-0000-000000000003', 'principal', 'active', now());
insert into public.cemeteries (id, org_id, name) values
  ('f1f11000-0000-0000-0000-000000000001', 'f1f10000-0000-0000-0000-00000000000a', 'Docs Park');
insert into public.cemetery_sections (id, org_id, cemetery_id, code, name, sites_per_row) values
  ('f1f12000-0000-0000-0000-000000000001', 'f1f10000-0000-0000-0000-00000000000a', 'f1f11000-0000-0000-0000-000000000001', 'A', 'Section A', 5);
select public.cemetery_generate_sites('f1f12000-0000-0000-0000-000000000001', 2, 5000);
insert into public.cemetery_purchasers (id, org_id, full_name) values
  ('f1f13000-0000-0000-0000-000000000001', 'f1f10000-0000-0000-0000-00000000000a', 'Thandi Grace Mokoena');

set local role authenticated;
set local "request.jwt.claim.role" = 'authenticated';
set local "request.jwt.claim.sub" = 'f1000000-0000-0000-0000-000000000001';
select public.cemetery_record_sale((select id from public.cemetery_sites where reference = 'A-001'),
  'f1f13000-0000-0000-0000-000000000001', 5000, public.cemetery_today() - 30, 2000);

-- ============ uploads ============
select throws_ok(
  $$select public.cemetery_register_document('death_certificate', 'Death certificate', 'f1f10000-0000-0000-0000-00000000000b/cemetery/x.pdf', 'x.pdf', 'application/pdf', 1000, repeat('a', 64),
      'f1f13000-0000-0000-0000-000000000001')$$,
  '23514', null, 'a document path must sit inside the organisation''s own folder'
);
select throws_ok(
  $$select public.cemetery_register_document('death_certificate', 'Death certificate', 'f1f10000-0000-0000-0000-00000000000a/other/x.pdf', 'x.pdf', 'application/pdf', 1000, repeat('a', 64),
      'f1f13000-0000-0000-0000-000000000001')$$,
  '23514', null, 'and inside its cemetery folder'
);
select throws_ok(
  $$select public.cemetery_register_document('death_certificate', 'Death certificate', 'f1f10000-0000-0000-0000-00000000000a/cemetery/x.exe', 'x.exe', 'application/x-msdownload', 1000, repeat('a', 64),
      'f1f13000-0000-0000-0000-000000000001')$$,
  '23514', null, 'only PDF and image files are accepted'
);
select lives_ok(
  $$select public.cemetery_register_document('death_certificate', 'Death certificate', 'f1f10000-0000-0000-0000-00000000000a/cemetery/dc-1.pdf', 'dc.pdf', 'application/pdf', 1000, repeat('a', 64),
      'f1f13000-0000-0000-0000-000000000001', (select id from public.cemetery_sales limit 1))$$,
  'a manager registers a scanned death certificate'
);
select throws_ok(
  $$select public.cemetery_verify_document((select id from public.cemetery_documents where storage_path like '%dc-1.pdf'), true)$$,
  '22023', null, 'the uploader cannot verify their own upload'
);
select throws_ok(
  $$delete from public.cemetery_documents$$,
  '42501', null, 'clients cannot delete documents'
);
select lives_ok(
  $$select public.cemetery_register_document('death_certificate', 'Death certificate (clearer scan)', 'f1f10000-0000-0000-0000-00000000000a/cemetery/dc-2.pdf', 'dc2.pdf', 'application/pdf', 2000, repeat('b', 64),
      'f1f13000-0000-0000-0000-000000000001', (select id from public.cemetery_sales limit 1), null, null,
      (select id from public.cemetery_documents where storage_path like '%dc-1.pdf'))$$,
  'a new version can replace a document'
);
select is(
  (select jsonb_agg(jsonb_build_array(version, superseded) order by version) from public.cemetery_documents),
  '[[1, true], [2, false]]'::jsonb, 'versions are kept; the old one is marked superseded'
);

-- ============ templates ============
select lives_ok(
  $$select public.cemetery_save_template('f1f10000-0000-0000-0000-00000000000a', 'provisional_rights', 'Provisional grant',
      'Provisional grant {{document_number}}: {{holder_name}} for grave {{grave_reference}} at {{cemetery_name}}. Paid R{{paid}} of R{{price}}.')$$,
  'a manager drafts a provisional template'
);
select throws_ok(
  $$select public.cemetery_issue_rights_document((select id from public.cemetery_sales limit 1), 'provisional')$$,
  '22023', null, 'nothing is issued from an unapproved template'
);
select throws_ok(
  $$select public.cemetery_approve_template((select id from public.cemetery_document_templates where kind = 'provisional_rights'), '')$$,
  '22023', null, 'approval needs a reference (who approved the wording)'
);
select lives_ok(
  $$select public.cemetery_approve_template((select id from public.cemetery_document_templates where kind = 'provisional_rights'), 'Attorney letter ref TEST-1')$$,
  'the template is approved with a reference'
);
update public.cemetery_document_templates set body = 'changed' where kind = 'provisional_rights';
select isnt(
  (select body from public.cemetery_document_templates where kind = 'provisional_rights'),
  'changed', 'an approved template cannot be edited (the update reaches no row)'
);
select lives_ok(
  $$select public.cemetery_save_template('f1f10000-0000-0000-0000-00000000000a', 'final_rights', 'Final', 'This title deed confirms {{holder_name}}')$$,
  'a final draft mentioning a title deed can be drafted'
);
select throws_ok(
  $$select public.cemetery_approve_template((select id from public.cemetery_document_templates where kind = 'final_rights'), 'Attorney ref')$$,
  '22023', null, 'but wording that calls it a title deed cannot be approved'
);
update public.cemetery_document_templates set title = 'Title-Deed', body = 'Grant to {{holder_name}}' where kind = 'final_rights';
select throws_ok(
  $$select public.cemetery_approve_template((select id from public.cemetery_document_templates where kind = 'final_rights'), 'Attorney ref')$$,
  '22023', null, 'the title-deed check also covers the title and variants like "Title-Deed"'
);
update public.cemetery_document_templates set title = 'Final', body = 'TITLE  DEED for {{holder_name}}' where kind = 'final_rights';
select throws_ok(
  $$select public.cemetery_approve_template((select id from public.cemetery_document_templates where kind = 'final_rights'), 'Attorney ref')$$,
  '22023', null, 'and spacing variants'
);

-- ============ provisional issuance ============
select is(
  (select left(r ->> 'number', 3) from public.cemetery_issue_rights_document((select id from public.cemetery_sales limit 1), 'provisional') r),
  'RD-', 'a provisional document is issued (numbered in its own RD- series)'
);
select is(
  (select rendered_body from public.cemetery_rights_documents where kind = 'provisional'),
  (select 'Provisional grant ' || number || ': Thandi Grace Mokoena for grave A-001 at Docs Park. Paid R2,000.00 of R5,000.00.' from public.cemetery_rights_documents where kind = 'provisional'),
  'the wording is filled from a snapshot of the holder, grave and payments'
);
select lives_ok(
  $$select public.cemetery_issue_rights_document((select id from public.cemetery_sales limit 1), 'provisional')$$,
  're-issuing is allowed'
);
select is(
  (select jsonb_agg(status order by issued_at, number) from public.cemetery_rights_documents),
  '["superseded", "issued"]'::jsonb, 'and supersedes the previous provisional document'
);
select throws_ok(
  $$update public.cemetery_rights_documents set rendered_body = 'forged'$$,
  '42501', null, 'issued documents cannot be edited by clients'
);

-- ============ final issuance and rules ============
update public.cemetery_document_templates set body = 'Grant of right of interment {{document_number}} to {{holder_name}}, grave {{grave_reference}}.'
 where kind = 'final_rights';
select lives_ok(
  $$select public.cemetery_approve_template((select id from public.cemetery_document_templates where kind = 'final_rights'), 'Attorney letter ref TEST-2')$$,
  'corrected final wording is approved'
);
select ok(
  'The organisation has not confirmed its rules for final documents.' = any (public.cemetery_final_document_blockers((select id from public.cemetery_sales limit 1))),
  'without confirmed rules, a final document is blocked'
);
select throws_ok(
  $$select public.cemetery_issue_rights_document((select id from public.cemetery_sales limit 1), 'final')$$,
  '22023', null, 'and cannot be issued'
);
select throws_ok(
  $$select public.cemetery_set_rights_rules('f1f10000-0000-0000-0000-00000000000a', true, '{death_certificate}', false, true, '')$$,
  '22023', null, 'confirming the rules needs a reference to where they come from'
);
select lives_ok(
  $$select public.cemetery_set_rights_rules('f1f10000-0000-0000-0000-00000000000a', true, '{death_certificate}', false, true, 'Client policy v1 (test)')$$,
  'the organisation records its rules: full payment and a verified death certificate'
);
select is(
  public.cemetery_final_document_blockers((select id from public.cemetery_sales limit 1)),
  array['Not fully paid with evidence (balance R5000.00).', 'No verified death certificate.'],
  'both unmet requirements are listed (the R2,000 deposit has no evidence, so it does not count yet)'
);
-- a different manager-level user verifies the certificate; the balance is paid
reset role;
set local role authenticated;
set local "request.jwt.claim.role" = 'authenticated';
set local "request.jwt.claim.sub" = 'f1000000-0000-0000-0000-000000000002';
select lives_ok(
  $$select public.cemetery_verify_document((select id from public.cemetery_documents where version = 2), true, 'Checked against DHA format')$$,
  'another manager-level user verifies the death certificate'
);
select throws_ok(
  $$select public.cemetery_verify_document((select id from public.cemetery_documents where version = 1), false, '')$$,
  '22023', null, 'rejecting needs a reason'
);
savepoint spoof_recorder;
insert into public.cemetery_payments (org_id, sale_id, amount, paid_on, method, recorded_by)
  select org_id, id, 1, public.cemetery_today(), 'cash', 'f1000000-0000-0000-0000-000000000001' from public.cemetery_sales limit 1;
select is(
  (select recorded_by from public.cemetery_payments where amount = 1),
  'f1000000-0000-0000-0000-000000000002'::uuid,
  'a payment inserted directly is stamped with the signed-in recorder (naming a colleague cannot defeat four-eyes)'
);
rollback to savepoint spoof_recorder;
select public.cemetery_record_payment((select id from public.cemetery_sales limit 1), 3000, public.cemetery_today(), 'eft', 'BAL');
select is(
  public.cemetery_final_document_blockers((select id from public.cemetery_sales limit 1)),
  array['Not fully paid with evidence (balance R5000.00).'],
  'payments without evidence do not count toward the final document'
);
select throws_ok(
  $$insert into public.cemetery_payment_evidence (payment_id, org_id, evidence_type, evidence_ref)
    select id, org_id, 'cash_receipt', 'forged' from public.cemetery_payments limit 1$$,
  '42501', null, 'evidence cannot be written directly'
);
select throws_ok(
  $$select public.cemetery_attach_payment_evidence((select id from public.cemetery_payments order by receipt_number limit 1), 'bank_statement_line', 'FNB line typed by hand')$$,
  '22023', null, 'bank-statement evidence cannot be typed in for a sale payment'
);
select throws_ok(
  $$select public.cemetery_attach_payment_evidence((select id from public.cemetery_payments order by receipt_number limit 1), 'cash_receipt', 'nothing real')$$,
  '22023', null, 'a receipt reference must contain its number'
);
select throws_ok(
  $$select public.cemetery_attach_payment_evidence((select id from public.cemetery_payments where recorded_by = 'f1000000-0000-0000-0000-000000000002'), 'card_slip', 'Slip 3000-1')$$,
  '22023', null, 'whoever recorded a payment cannot vouch for it (four-eyes)'
);
select lives_ok(
  $$select public.cemetery_attach_payment_evidence((select id from public.cemetery_payments where recorded_by = 'f1000000-0000-0000-0000-000000000001'), 'card_slip', 'Slip 2000-1')$$,
  'another staff member attaches evidence to the deposit'
);
reset role;
set local role authenticated;
set local "request.jwt.claim.sub" = 'f1000000-0000-0000-0000-000000000001';
select lives_ok(
  $$select public.cemetery_attach_payment_evidence((select id from public.cemetery_payments where recorded_by = 'f1000000-0000-0000-0000-000000000002'), 'card_slip', 'Slip 3000-1')$$,
  'and the manager attaches evidence to the payment the principal recorded'
);
select throws_ok(
  $$select public.cemetery_attach_payment_evidence((select id from public.cemetery_payments order by receipt_number limit 1), 'card_slip', 'Another slip')$$,
  '22023', null, 'a payment carries one piece of evidence'
);
select is(
  public.cemetery_final_document_blockers((select id from public.cemetery_sales limit 1)),
  '{}'::text[], 'with evidence-backed full payment and a verified certificate nothing blocks the final document'
);
create temporary table t_tok as
  select (public.cemetery_issue_rights_document((select id from public.cemetery_sales limit 1), 'final')) ->> 'verification_token' as token;
select is(
  (select status from public.cemetery_rights_documents where kind = 'final'),
  'issued', 'the final document is issued'
);

-- ============ verification token and revocation ============
reset role;
select is(
  (select jsonb_build_array(v ->> 'kind', v ->> 'status', v ->> 'grave_reference', v ->> 'holder_initials')
     from public.cemetery_verify_rights_token((select token from t_tok)) v),
  '["final", "issued", "A-001", "TGM"]'::jsonb,
  'the public check shows only minimal details (initials, not the name)'
);
select is(public.cemetery_verify_rights_token('not-a-real-token'), null, 'an unknown token reveals nothing');
set local role authenticated;
set local "request.jwt.claim.sub" = 'f1000000-0000-0000-0000-000000000002';
select lives_ok(
  $$select public.cemetery_revoke_rights_document((select id from public.cemetery_rights_documents where kind = 'final'), 'Issued on wrong grave (test)')$$,
  'a document can be revoked with a reason'
);

-- ============ isolation ============
reset role;
set local role authenticated;
set local "request.jwt.claim.sub" = 'f1000000-0000-0000-0000-000000000003';
select is((select count(*)::int from public.cemetery_documents) + (select count(*)::int from public.cemetery_rights_documents)
          + (select count(*)::int from public.cemetery_document_templates), 0,
  'another organisation sees no documents, rights documents or templates');

reset role;
select * from finish();
rollback;
