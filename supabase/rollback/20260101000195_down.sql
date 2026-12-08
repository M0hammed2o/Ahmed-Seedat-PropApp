-- ROLLBACK of migration 195 (cemetery documents and rights documents). NOT a migration: run with psql together with
-- redeploying app code that does not use them. Opens its own transaction and stops at the first error.
--
-- REFUSES once any document has been uploaded or any rights document issued (legal records). Stored files are not
-- touched by this script.

\set ON_ERROR_STOP on
begin;

do $$
declare
  v_docs bigint;
  v_rights bigint;
begin
  select count(*) into v_docs from public.cemetery_documents;
  select count(*) into v_rights from public.cemetery_rights_documents;
  if v_docs > 0 or v_rights > 0 or exists (select 1 from public.cemetery_payment_evidence) then
    raise exception 'Rollback refused: % uploaded documents and % rights documents exist. Keep 195 in place.', v_docs, v_rights;
  end if;
end $$;

drop trigger if exists cemetery_payments_stamp_recorder on public.cemetery_payments;
drop function if exists public.cemetery_payments_stamp_recorder();
drop function if exists public.cemetery_verify_rights_token(text);
drop function if exists public.cemetery_sale_paid_with_evidence(uuid);
drop function if exists public.cemetery_attach_payment_evidence(uuid, text, text);
drop table if exists public.cemetery_payment_evidence;
drop function if exists public.cemetery_revoke_rights_document(uuid, text);
drop function if exists public.cemetery_issue_rights_document(uuid, text);
drop function if exists public.cemetery_final_document_blockers(uuid);
drop function if exists public.cemetery_set_rights_rules(uuid, boolean, text[], boolean, boolean, text);
drop function if exists public.cemetery_approve_template(uuid, text);
drop function if exists public.cemetery_save_template(uuid, text, text, text);
drop function if exists public.cemetery_verify_document(uuid, boolean, text);
drop function if exists public.cemetery_register_document(text, text, text, text, text, integer, text, uuid, uuid, uuid, uuid, uuid);

drop table if exists public.cemetery_rights_documents;
drop function if exists public.cemetery_rights_documents_guard();
drop table if exists public.cemetery_rights_rules;
drop table if exists public.cemetery_document_templates;
drop function if exists public.cemetery_templates_guard();
drop table if exists public.cemetery_documents;
drop function if exists public.cemetery_documents_guard();

delete from public.cemetery_numbering where kind = 'rights_document';
alter table public.cemetery_numbering drop constraint cemetery_numbering_kind_check;
alter table public.cemetery_numbering add constraint cemetery_numbering_kind_check
  check (kind in ('invoice', 'credit_note', 'receipt'));

commit;
