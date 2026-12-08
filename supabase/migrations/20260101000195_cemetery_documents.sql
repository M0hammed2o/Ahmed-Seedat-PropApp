-- Cemetery documents: uploaded files (death certificates, burial orders, IDs, agreements, proofs of payment) with
-- malware-scan and verification status and versions, plus provisional and final burial-rights documents generated
-- from approved templates (docs/cemetery-v2/DOCUMENTS.md).
--
-- Design rules:
--   * Files live in the existing protected `documents` bucket under {org_id}/cemetery/...; only server routes write
--     them, after a clean malware scan (lib/protectedStorage.ts). storage_path_in_org() is enforced here too.
--   * Uploaded documents are immutable records apart from their verification decision. A replacement is a new version
--     that supersedes the old one; nothing is deleted.
--   * NO LEGAL RULE IS ASSUMED. A rights document can only be issued from a template whose wording the organisation
--     has marked approved (with an approval reference, e.g. its attorney's letter). A FINAL document additionally
--     needs the organisation to have recorded its own issuing rules (cemetery_rights_rules.confirmed_at), and then only
--     when those rules are met (full payment and/or specific verified documents, as configured). Until then only
--     provisional documents can be issued. The documents never call themselves a title deed.
--   * Issued documents snapshot everything printed on them, carry a per-organisation number and a verification token
--     (stored hashed). Re-issuing supersedes the previous document of the same kind; revoking needs a reason.
--
-- Additive only. Rollback: supabase/rollback/20260101000195_down.sql.

-- ---------------------------------------------------------------------------------------------------------------
-- Uploaded documents
-- ---------------------------------------------------------------------------------------------------------------

create table public.cemetery_documents (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete restrict,
  doc_type text not null check (doc_type in ('death_certificate', 'burial_order', 'id_document', 'agreement',
                                             'proof_of_payment', 'estate_document', 'other')),
  purchaser_id uuid,
  sale_id uuid,
  booking_id uuid,
  burial_id uuid,
  title text not null check (length(btrim(title)) between 1 and 200),
  storage_path text not null,
  file_name text not null check (length(file_name) between 1 and 255),
  mime_type text not null check (mime_type in ('application/pdf', 'image/jpeg', 'image/png', 'image/webp', 'image/heic')),
  size_bytes integer not null check (size_bytes between 1 and 26214400),
  sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  version integer not null default 1 check (version >= 1),
  supersedes_id uuid,
  superseded boolean not null default false,
  verification_status text not null default 'unverified' check (verification_status in ('unverified', 'verified', 'rejected')),
  verification_note text check (verification_note is null or length(verification_note) <= 1000),
  verified_by uuid references auth.users(id) on delete set null,
  verified_at timestamptz,
  uploaded_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  unique (id, org_id),
  unique (org_id, storage_path),
  foreign key (purchaser_id, org_id) references public.cemetery_purchasers(id, org_id) on delete restrict,
  foreign key (sale_id, org_id) references public.cemetery_sales(id, org_id) on delete restrict,
  foreign key (booking_id, org_id) references public.cemetery_burial_bookings(id, org_id) on delete restrict,
  foreign key (supersedes_id, org_id) references public.cemetery_documents(id, org_id) on delete restrict,
  check (public.storage_path_in_org(org_id, storage_path)),
  check (storage_path like org_id::text || '/cemetery/%'),
  check (purchaser_id is not null or sale_id is not null or booking_id is not null or burial_id is not null),
  foreign key (burial_id) references public.cemetery_burials(id) on delete restrict,
  check ((verification_status = 'unverified') = (verified_at is null))
);

create index cemetery_documents_sale_idx on public.cemetery_documents (sale_id) where sale_id is not null;
create index cemetery_documents_purchaser_idx on public.cemetery_documents (purchaser_id) where purchaser_id is not null;

-- Only the verification decision (and the superseded flag, set by the definer function) may change.
create or replace function public.cemetery_documents_guard()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if TG_OP = 'DELETE' then
    raise exception 'cemetery_document_immutable: documents are never deleted; upload a new version' using errcode = '22023';
  end if;
  if (new.org_id, new.doc_type, new.purchaser_id, new.sale_id, new.booking_id, new.burial_id, new.storage_path,
      new.file_name, new.mime_type, new.size_bytes, new.sha256, new.version, new.supersedes_id, new.uploaded_by, new.title)
     is distinct from
     (old.org_id, old.doc_type, old.purchaser_id, old.sale_id, old.booking_id, old.burial_id, old.storage_path,
      old.file_name, old.mime_type, old.size_bytes, old.sha256, old.version, old.supersedes_id, old.uploaded_by, old.title) then
    raise exception 'cemetery_document_immutable: a stored document cannot be changed; upload a new version' using errcode = '22023';
  end if;
  return new;
end;
$$;

create trigger cemetery_documents_guard before update or delete on public.cemetery_documents
  for each row execute function public.cemetery_documents_guard();

-- Register an uploaded file (server route, after the clean scan and storage write). Manager+ or accountant for proofs
-- of payment. A version supersedes the given earlier document of the same type and link.
create or replace function public.cemetery_register_document(
  p_doc_type text, p_title text, p_storage_path text, p_file_name text, p_mime_type text, p_size_bytes integer,
  p_sha256 text, p_purchaser_id uuid default null, p_sale_id uuid default null, p_booking_id uuid default null,
  p_burial_id uuid default null, p_supersedes_id uuid default null
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_org uuid;
  v_prev public.cemetery_documents%rowtype;
  v_version integer := 1;
  v_id uuid;
begin
  v_org := coalesce(
    (select org_id from public.cemetery_purchasers where id = p_purchaser_id),
    (select org_id from public.cemetery_sales where id = p_sale_id),
    (select org_id from public.cemetery_burial_bookings where id = p_booking_id),
    (select org_id from public.cemetery_burials where id = p_burial_id));
  if v_org is null then
    raise exception 'cemetery_document_link_required: link the document to a holder, sale, booking or burial' using errcode = '22023';
  end if;
  if p_burial_id is not null and not exists (select 1 from public.cemetery_burials where id = p_burial_id and org_id = v_org) then
    raise exception 'cemetery_document_link_required: the burial belongs to another organisation' using errcode = '22023';
  end if;
  perform public.cemetery_require_role(v_org, case when p_doc_type = 'proof_of_payment' then 'accountant' else 'manager' end::public.organization_member_role);
  if p_supersedes_id is not null then
    select * into v_prev from public.cemetery_documents where id = p_supersedes_id and org_id = v_org for update;
    if not found then
      raise exception 'cemetery_document_not_found' using errcode = 'P0002';
    end if;
    if v_prev.superseded then
      raise exception 'cemetery_document_superseded: that document has already been replaced' using errcode = '22023';
    end if;
    v_version := v_prev.version + 1;
  end if;
  insert into public.cemetery_documents (org_id, doc_type, purchaser_id, sale_id, booking_id, burial_id, title, storage_path,
                                         file_name, mime_type, size_bytes, sha256, version, supersedes_id, uploaded_by)
  values (v_org, p_doc_type, p_purchaser_id, p_sale_id, p_booking_id, p_burial_id, p_title, p_storage_path, p_file_name,
          p_mime_type, p_size_bytes, p_sha256, v_version, p_supersedes_id, auth.uid())
  returning id into v_id;
  if p_supersedes_id is not null then
    update public.cemetery_documents set superseded = true where id = p_supersedes_id;
  end if;
  return v_id;
end;
$$;

-- Verify or reject a document (manager+). The uploader cannot verify their own upload (four-eyes).
create or replace function public.cemetery_verify_document(p_document_id uuid, p_verified boolean, p_note text default null)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_d public.cemetery_documents%rowtype;
begin
  select * into v_d from public.cemetery_documents where id = p_document_id for update;
  if not found then
    raise exception 'cemetery_document_not_found' using errcode = 'P0002';
  end if;
  perform public.cemetery_require_role(v_d.org_id, 'manager');
  if auth.uid() is null then
    raise exception 'cemetery_forbidden: documents are verified by a named staff member' using errcode = '42501';
  end if;
  if v_d.uploaded_by is not distinct from auth.uid() then
    raise exception 'cemetery_document_four_eyes: a document must be verified by someone other than the person who uploaded it'
      using errcode = '22023';
  end if;
  if not p_verified and (p_note is null or length(btrim(p_note)) < 3) then
    raise exception 'cemetery_reason_required: give the reason for rejecting the document' using errcode = '22023';
  end if;
  update public.cemetery_documents
     set verification_status = case when p_verified then 'verified' else 'rejected' end,
         verification_note = p_note, verified_by = auth.uid(), verified_at = now()
   where id = v_d.id;
end;
$$;

-- Evidence attached to a legacy sale payment (cemetery_payments, migration 184, which carries no evidence column and is
-- immutable). Only payments with evidence count toward the "fully paid" rule for final documents.
create table public.cemetery_payment_evidence (
  payment_id uuid primary key references public.cemetery_payments(id) on delete restrict,
  id uuid not null default gen_random_uuid() unique,
  org_id uuid not null references public.organizations(id) on delete restrict,
  evidence_type text not null
    check (evidence_type in ('bank_statement_line', 'proof_of_payment', 'cash_receipt', 'card_slip', 'provider_reference')),
  evidence_ref text not null check (length(btrim(evidence_ref)) between 3 and 300),
  recorded_by uuid references auth.users(id) on delete set null,
  recorded_at timestamptz not null default now()
);
create unique index cemetery_payment_evidence_unique on public.cemetery_payment_evidence (org_id, evidence_type, lower(btrim(evidence_ref)));

create or replace function public.cemetery_attach_payment_evidence(p_payment_id uuid, p_evidence_type text, p_evidence_ref text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_p public.cemetery_payments%rowtype;
begin
  select * into v_p from public.cemetery_payments where id = p_payment_id;
  if not found then
    raise exception 'cemetery_payment_not_found' using errcode = 'P0002';
  end if;
  perform public.cemetery_require_role(v_p.org_id, 'accountant');
  if auth.uid() is null then
    raise exception 'cemetery_forbidden: evidence is recorded by a named staff member' using errcode = '42501';
  end if;
  if v_p.is_demo then
    raise exception 'cemetery_demo_payment: demonstration payments cannot carry evidence' using errcode = '22023';
  end if;
  -- Four-eyes: whoever recorded the payment cannot also vouch for it.
  if v_p.recorded_by is not distinct from auth.uid() then
    raise exception 'cemetery_evidence_four_eyes: evidence must be attached by someone other than the person who recorded the payment'
      using errcode = '22023';
  end if;
  if p_evidence_type = 'bank_statement_line' then
    raise exception 'cemetery_evidence_invalid: bank-statement evidence is recorded through bank reconciliation, not typed in'
      using errcode = '22023';
  end if;
  if p_evidence_type = 'proof_of_payment' and not exists (
       select 1 from public.cemetery_documents d
        where d.id::text = btrim(p_evidence_ref) and d.org_id = v_p.org_id and d.doc_type = 'proof_of_payment'
          and d.verification_status = 'verified' and not d.superseded) then
    raise exception 'cemetery_evidence_invalid: choose an uploaded proof of payment that has been verified' using errcode = '22023';
  end if;
  if p_evidence_type in ('cash_receipt', 'card_slip', 'provider_reference') and p_evidence_ref !~ '[0-9]' then
    raise exception 'cemetery_evidence_invalid: give the receipt, slip or provider reference number' using errcode = '22023';
  end if;
  begin
    insert into public.cemetery_payment_evidence (payment_id, org_id, evidence_type, evidence_ref, recorded_by)
    values (v_p.id, v_p.org_id, p_evidence_type, p_evidence_ref, auth.uid());
  exception when unique_violation then
    raise exception 'cemetery_evidence_in_use: this payment already has evidence, or that evidence backs another payment'
      using errcode = '22023';
  end;
end;
$$;

-- Evidence-backed amount paid toward a sale's price: legacy sale payments with evidence (not demonstration rows) plus
-- ledger allocations to issued invoices for that sale that bill the grave itself (a line in category 'grave').
create or replace function public.cemetery_sale_paid_with_evidence(p_sale_id uuid)
returns numeric
language sql
stable
security definer
set search_path = public
as $$
  select coalesce((select sum(p.amount) from public.cemetery_payments p
                    join public.cemetery_payment_evidence e on e.payment_id = p.id
                   where p.sale_id = p_sale_id and not p.is_demo), 0)
       -- Only the grave share of each allocation: allocation x (grave lines / invoice total).
       + coalesce((select sum(round(a.amount * g.grave_gross / i.gross_total, 2))
                     from public.cemetery_payment_allocations a
                     join public.cemetery_invoices i on i.id = a.invoice_id
                     join lateral (select coalesce(sum(l.gross_amount), 0) as grave_gross
                                     from public.cemetery_invoice_lines l
                                    where l.invoice_id = i.id and l.category = 'grave') g on true
                    where i.sale_id = p_sale_id and i.kind = 'invoice' and i.status = 'issued' and g.grave_gross > 0), 0);
$$;

-- ---------------------------------------------------------------------------------------------------------------
-- Templates, issuing rules, rights documents
-- ---------------------------------------------------------------------------------------------------------------

create table public.cemetery_document_templates (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete restrict,
  kind text not null check (kind in ('provisional_rights', 'final_rights')),
  title text not null check (length(btrim(title)) between 1 and 200),
  -- Body with {{placeholders}}: holder_name, holder_address, grave_reference, section, cemetery_name, sale_number,
  -- sale_date, price, paid, balance, deceased_name, burial_date, document_number, issue_date, organisation_name.
  body text not null check (length(body) between 1 and 20000),
  version integer not null,
  status text not null default 'draft' check (status in ('draft', 'approved', 'retired')),
  approval_reference text check (approval_reference is null or length(approval_reference) <= 300),
  approved_by uuid references auth.users(id) on delete set null,
  approved_at timestamptz,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  unique (id, org_id),
  unique (org_id, kind, version),
  check ((status = 'draft') = (approved_at is null)),
  check (status = 'draft' or approval_reference is not null)
);

create unique index cemetery_document_templates_one_approved
  on public.cemetery_document_templates (org_id, kind) where status = 'approved';

-- The organisation's own issuing rules for FINAL documents. Nothing is issued as final until confirmed_at is set.
create table public.cemetery_rights_rules (
  org_id uuid primary key references public.organizations(id) on delete restrict,
  id uuid not null default gen_random_uuid() unique,
  final_requires_full_payment boolean not null default true,
  final_required_documents text[] not null default '{}'
    check (final_required_documents <@ array['death_certificate', 'burial_order', 'id_document', 'agreement', 'estate_document']::text[]),
  final_requires_burial boolean not null default false,
  confirmed_at timestamptz,
  confirmed_by uuid references auth.users(id) on delete set null,
  rules_reference text check (rules_reference is null or length(rules_reference) <= 300),
  updated_at timestamptz not null default now(),
  check (confirmed_at is null or rules_reference is not null)
);

alter table public.cemetery_numbering drop constraint cemetery_numbering_kind_check;
alter table public.cemetery_numbering add constraint cemetery_numbering_kind_check
  check (kind in ('invoice', 'credit_note', 'receipt', 'rights_document'));

create table public.cemetery_rights_documents (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete restrict,
  sale_id uuid not null,
  kind text not null check (kind in ('provisional', 'final')),
  number text not null,
  template_id uuid not null,
  snapshot jsonb not null,
  rendered_body text not null,
  status text not null default 'issued' check (status in ('issued', 'superseded', 'revoked')),
  verification_token_hash text not null unique,
  issued_by uuid references auth.users(id) on delete set null,
  issued_at timestamptz not null default now(),
  revoked_reason text check (revoked_reason is null or length(revoked_reason) <= 1000),
  revoked_at timestamptz,
  unique (id, org_id),
  unique (org_id, number),
  foreign key (sale_id, org_id) references public.cemetery_sales(id, org_id) on delete restrict,
  foreign key (template_id, org_id) references public.cemetery_document_templates(id, org_id) on delete restrict,
  check ((status = 'revoked') = (revoked_at is not null))
);

create unique index cemetery_rights_documents_one_current
  on public.cemetery_rights_documents (sale_id, kind) where status = 'issued';

-- Templates: create drafts, approve (with a reference), retire. Approved templates are frozen.
create or replace function public.cemetery_save_template(p_org_id uuid, p_kind text, p_title text, p_body text)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_org uuid := p_org_id;
  v_id uuid;
begin
  perform public.cemetery_require_role(v_org, 'manager');
  insert into public.cemetery_document_templates (org_id, kind, title, body, version, created_by)
  values (v_org, p_kind, p_title, p_body,
          coalesce((select max(version) from public.cemetery_document_templates where org_id = v_org and kind = p_kind), 0) + 1,
          auth.uid())
  returning id into v_id;
  return v_id;
end;
$$;

create or replace function public.cemetery_approve_template(p_template_id uuid, p_approval_reference text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_t public.cemetery_document_templates%rowtype;
begin
  select * into v_t from public.cemetery_document_templates where id = p_template_id for update;
  if not found then
    raise exception 'cemetery_template_not_found' using errcode = 'P0002';
  end if;
  perform public.cemetery_require_role(v_t.org_id, 'manager');
  if v_t.status <> 'draft' then
    raise exception 'cemetery_template_not_draft: only a draft template can be approved' using errcode = '22023';
  end if;
  if p_approval_reference is null or length(btrim(p_approval_reference)) < 3 then
    raise exception 'cemetery_approval_reference_required: record who approved the wording (e.g. the attorney''s letter reference)'
      using errcode = '22023';
  end if;
  -- Normalised (case, spaces, punctuation) over title and body: "Title-Deed", "TITLE  DEED" are caught too.
  if regexp_replace(lower(v_t.title || ' ' || v_t.body), '[^a-z]', '', 'g') like '%titledeed%' then
    raise exception 'cemetery_template_title_deed: the wording mentions a title deed; a grant of burial rights is not a registered land title'
      using errcode = '22023';
  end if;
  update public.cemetery_document_templates set status = 'retired'
   where org_id = v_t.org_id and kind = v_t.kind and status = 'approved';
  update public.cemetery_document_templates
     set status = 'approved', approval_reference = p_approval_reference, approved_by = auth.uid(), approved_at = now()
   where id = v_t.id;
end;
$$;

create or replace function public.cemetery_templates_guard()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if TG_OP = 'DELETE' then
    raise exception 'cemetery_template_immutable: templates are retired, never deleted' using errcode = '22023';
  end if;
  if old.status <> 'draft' and (new.body, new.title, new.kind, new.version) is distinct from (old.body, old.title, old.kind, old.version) then
    raise exception 'cemetery_template_immutable: an approved template cannot be edited; create a new version' using errcode = '22023';
  end if;
  return new;
end;
$$;

create trigger cemetery_templates_guard before update or delete on public.cemetery_document_templates
  for each row execute function public.cemetery_templates_guard();

-- Record the organisation's final-document rules (manager+). Confirming requires a reference to where they come from.
create or replace function public.cemetery_set_rights_rules(
  p_org_id uuid, p_final_requires_full_payment boolean, p_final_required_documents text[], p_final_requires_burial boolean,
  p_confirm boolean, p_rules_reference text
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_org uuid := p_org_id;
begin
  perform public.cemetery_require_role(v_org, 'manager');
  if p_confirm and (p_rules_reference is null or length(btrim(p_rules_reference)) < 3) then
    raise exception 'cemetery_rules_reference_required: record where these rules come from (e.g. by-law, attorney advice)'
      using errcode = '22023';
  end if;
  insert into public.cemetery_rights_rules (org_id, final_requires_full_payment, final_required_documents, final_requires_burial,
                                            confirmed_at, confirmed_by, rules_reference)
  values (v_org, p_final_requires_full_payment, coalesce(p_final_required_documents, '{}'), p_final_requires_burial,
          case when p_confirm then now() end, case when p_confirm then auth.uid() end, p_rules_reference)
  on conflict (org_id) do update
     set final_requires_full_payment = excluded.final_requires_full_payment,
         final_required_documents = excluded.final_required_documents,
         final_requires_burial = excluded.final_requires_burial,
         confirmed_at = excluded.confirmed_at,
         confirmed_by = excluded.confirmed_by,
         rules_reference = excluded.rules_reference,
         updated_at = now();
end;
$$;

-- What still blocks a final document for a sale (empty array = nothing; issuable). Accountant+.
create or replace function public.cemetery_final_document_blockers(p_sale_id uuid)
returns text[]
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_sale public.cemetery_sales%rowtype;
  v_rules public.cemetery_rights_rules%rowtype;
  v_blockers text[] := '{}';
  v_balance numeric;
  d text;
begin
  select * into v_sale from public.cemetery_sales where id = p_sale_id;
  if not found then
    raise exception 'cemetery_sale_not_found' using errcode = 'P0002';
  end if;
  perform public.cemetery_require_role(v_sale.org_id, 'accountant');
  if v_sale.status <> 'active' then
    v_blockers := array_append(v_blockers, 'The sale is cancelled.');
  end if;
  if not exists (select 1 from public.cemetery_document_templates where org_id = v_sale.org_id and kind = 'final_rights' and status = 'approved') then
    v_blockers := array_append(v_blockers, 'No approved final-document template.');
  end if;
  select * into v_rules from public.cemetery_rights_rules where org_id = v_sale.org_id;
  if not found or v_rules.confirmed_at is null then
    v_blockers := array_append(v_blockers, 'The organisation has not confirmed its rules for final documents.');
    return v_blockers;
  end if;
  if v_rules.final_requires_full_payment then
    -- Only evidence-backed money counts (see cemetery_sale_paid_with_evidence).
    v_balance := v_sale.price - public.cemetery_sale_paid_with_evidence(v_sale.id);
    if v_balance > 0 then
      v_blockers := array_append(v_blockers, ('Not fully paid with evidence (balance R' || to_char(v_balance, 'FM999999990.00') || ').'));
    end if;
  end if;
  foreach d in array v_rules.final_required_documents loop
    if not exists (select 1 from public.cemetery_documents
                    where org_id = v_sale.org_id and doc_type = d and verification_status = 'verified' and not superseded
                      and (sale_id = v_sale.id or purchaser_id = v_sale.holder_purchaser_id)) then
      v_blockers := array_append(v_blockers, ('No verified ' || replace(d, '_', ' ') || '.'));
    end if;
  end loop;
  if v_rules.final_requires_burial and not exists (select 1 from public.cemetery_burials where sale_id = v_sale.id) then
    v_blockers := array_append(v_blockers, 'No burial recorded under this sale.');
  end if;
  return v_blockers;
end;
$$;

-- Issue a provisional or final rights document for a sale (manager+). Returns the id and the verification token
-- (returned once; only its hash is stored).
create or replace function public.cemetery_issue_rights_document(p_sale_id uuid, p_kind text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_sale public.cemetery_sales%rowtype;
  v_t public.cemetery_document_templates%rowtype;
  v_blockers text[];
  v_snapshot jsonb;
  v_body text;
  v_number text;
  v_token text := encode(extensions.gen_random_bytes(24), 'hex');
  v_id uuid;
  v_key text;
  v_val text;
begin
  select * into v_sale from public.cemetery_sales where id = p_sale_id for update;
  if not found then
    raise exception 'cemetery_sale_not_found' using errcode = 'P0002';
  end if;
  perform public.cemetery_require_role(v_sale.org_id, 'manager');
  if p_kind not in ('provisional', 'final') then
    raise exception 'cemetery_invalid_document_kind: choose provisional or final' using errcode = '22023';
  end if;
  if v_sale.status <> 'active' then
    raise exception 'cemetery_sale_not_active: documents are issued only for an active sale' using errcode = '22023';
  end if;
  if p_kind = 'final' then
    v_blockers := public.cemetery_final_document_blockers(p_sale_id);
    if cardinality(v_blockers) > 0 then
      raise exception 'cemetery_final_document_blocked: %', array_to_string(v_blockers, ' ') using errcode = '22023';
    end if;
  end if;
  select * into v_t from public.cemetery_document_templates
   where org_id = v_sale.org_id and kind = p_kind || '_rights' and status = 'approved';
  if not found then
    raise exception 'cemetery_template_missing: there is no approved % template; approve the wording first', p_kind using errcode = '22023';
  end if;

  v_number := public.cemetery_next_number(v_sale.org_id, 'rights_document');
  select jsonb_build_object(
           'document_number', v_number,
           'issue_date', to_char(public.cemetery_today(), 'DD Month YYYY'),
           'organisation_name', coalesce(o.trading_name, o.legal_name),
           'cemetery_name', c.name,
           'grave_reference', s.reference,
           'section', sec.name,
           'holder_name', h.full_name,
           'holder_address', coalesce(h.address, ''),
           'sale_number', v_sale.sale_number,
           'sale_date', to_char(v_sale.sale_date, 'DD Month YYYY'),
           'price', to_char(v_sale.price, 'FM999G999G990D00'),
           'paid', to_char(coalesce(b.amount_paid, 0), 'FM999G999G990D00'),
           'balance', to_char(coalesce(b.balance_due, v_sale.price), 'FM999G999G990D00'),
           'deceased_name', coalesce((select string_agg(bu.deceased_full_name, ', ' order by bu.interment_number)
                                        from public.cemetery_burials bu where bu.sale_id = v_sale.id), ''),
           'burial_date', coalesce((select to_char(max(bu.burial_date), 'DD Month YYYY')
                                      from public.cemetery_burials bu where bu.sale_id = v_sale.id), ''))
    into v_snapshot
    from public.cemetery_sites s
    join public.cemeteries c on c.id = s.cemetery_id
    join public.cemetery_sections sec on sec.id = s.section_id
    join public.organizations o on o.id = v_sale.org_id
    join public.cemetery_purchasers h on h.id = v_sale.holder_purchaser_id
    left join public.cemetery_sale_balances b on b.sale_id = v_sale.id
   where s.id = v_sale.site_id;
  v_body := v_t.body;
  for v_key, v_val in select key, value from jsonb_each_text(v_snapshot) loop
    v_body := replace(v_body, '{{' || v_key || '}}', coalesce(v_val, ''));
  end loop;

  update public.cemetery_rights_documents set status = 'superseded'
   where sale_id = v_sale.id and kind = p_kind and status = 'issued';
  insert into public.cemetery_rights_documents (org_id, sale_id, kind, number, template_id, snapshot, rendered_body,
                                                verification_token_hash, issued_by)
  values (v_sale.org_id, v_sale.id, p_kind, v_number, v_t.id, v_snapshot, v_body,
          encode(extensions.digest(v_token, 'sha256'), 'hex'), auth.uid())
  returning id into v_id;
  return jsonb_build_object('document_id', v_id, 'number', v_number, 'verification_token', v_token);
end;
$$;

create or replace function public.cemetery_revoke_rights_document(p_document_id uuid, p_reason text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_d public.cemetery_rights_documents%rowtype;
begin
  select * into v_d from public.cemetery_rights_documents where id = p_document_id for update;
  if not found then
    raise exception 'cemetery_document_not_found' using errcode = 'P0002';
  end if;
  perform public.cemetery_require_role(v_d.org_id, 'manager');
  if v_d.status = 'revoked' then
    raise exception 'cemetery_document_revoked: this document is already revoked' using errcode = '22023';
  end if;
  if p_reason is null or length(btrim(p_reason)) < 3 then
    raise exception 'cemetery_reason_required: give the reason for revoking' using errcode = '22023';
  end if;
  update public.cemetery_rights_documents set status = 'revoked', revoked_reason = p_reason, revoked_at = now()
   where id = v_d.id;
end;
$$;

-- Public verification by token (called by the server's public route with the service role). Minimal disclosure:
-- number, kind, status, organisation, cemetery, grave reference, issue date and the holder's initials only.
create or replace function public.cemetery_verify_rights_token(p_token text)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object(
           'number', d.number, 'kind', d.kind, 'status', d.status,
           'organisation', d.snapshot ->> 'organisation_name', 'cemetery', d.snapshot ->> 'cemetery_name',
           'grave_reference', d.snapshot ->> 'grave_reference', 'issued_at', d.issued_at::date,
           'holder_initials', (select string_agg(left(w, 1), '') from regexp_split_to_table(d.snapshot ->> 'holder_name', '\s+') w))
    from public.cemetery_rights_documents d
   where d.verification_token_hash = encode(extensions.digest(p_token, 'sha256'), 'hex');
$$;

create or replace function public.cemetery_rights_documents_guard()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if TG_OP = 'DELETE' then
    raise exception 'cemetery_document_immutable: issued documents are never deleted' using errcode = '22023';
  end if;
  if (new.number, new.snapshot, new.rendered_body, new.sale_id, new.kind, new.template_id, new.verification_token_hash, new.org_id)
     is distinct from (old.number, old.snapshot, old.rendered_body, old.sale_id, old.kind, old.template_id, old.verification_token_hash, old.org_id)
     or old.status = 'revoked' then
    raise exception 'cemetery_document_immutable: an issued document cannot be changed' using errcode = '22023';
  end if;
  return new;
end;
$$;

create trigger cemetery_rights_documents_guard before update or delete on public.cemetery_rights_documents
  for each row execute function public.cemetery_rights_documents_guard();

-- ---------------------------------------------------------------------------------------------------------------
-- Audit, RLS, privileges
-- ---------------------------------------------------------------------------------------------------------------

create trigger cemetery_documents_audit_trigger after insert or update on public.cemetery_documents
  for each row execute function public.cemetery_audit_trigger('id', 'doc_type', 'sale_id', 'purchaser_id', 'version', 'verification_status', 'superseded');
create trigger cemetery_document_templates_audit_trigger after insert or update on public.cemetery_document_templates
  for each row execute function public.cemetery_audit_trigger('id', 'kind', 'version', 'status', 'approval_reference');
create trigger cemetery_payment_evidence_audit_trigger after insert on public.cemetery_payment_evidence
  for each row execute function public.cemetery_audit_trigger('id', 'payment_id', 'evidence_type');
create trigger cemetery_rights_rules_audit_trigger after insert or update on public.cemetery_rights_rules
  for each row execute function public.cemetery_audit_trigger('id', 'final_requires_full_payment', 'final_required_documents', 'final_requires_burial', 'confirmed_at', 'rules_reference');
create trigger cemetery_rights_documents_audit_trigger after insert or update on public.cemetery_rights_documents
  for each row execute function public.cemetery_audit_trigger('id', 'sale_id', 'kind', 'number', 'status', 'revoked_reason');

do $$
declare
  t text;
begin
  foreach t in array array['cemetery_documents', 'cemetery_document_templates', 'cemetery_rights_rules', 'cemetery_rights_documents',
                           'cemetery_payment_evidence'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('create policy %I on public.%I for select to authenticated using (org_id in (select public.cemetery_org_ids(''accountant'')))',
                   t || '_select_accountant_plus', t);
    execute format('revoke all on public.%I from authenticated, anon', t);
    execute format('grant select on public.%I to authenticated', t);
    execute format('grant all on public.%I to service_role', t);
  end loop;
end $$;

-- Draft template wording may be edited directly by a manager (the guard freezes approved versions).
create policy cemetery_document_templates_update_manager_plus on public.cemetery_document_templates
  for update to authenticated using (org_id in (select public.cemetery_org_ids('manager')) and status = 'draft')
  with check (org_id in (select public.cemetery_org_ids('manager')) and status = 'draft');
grant update (title, body) on public.cemetery_document_templates to authenticated;

do $$
declare
  f text;
begin
  foreach f in array array[
    'public.cemetery_register_document(text, text, text, text, text, integer, text, uuid, uuid, uuid, uuid, uuid)',
    'public.cemetery_verify_document(uuid, boolean, text)',
    'public.cemetery_save_template(uuid, text, text, text)',
    'public.cemetery_approve_template(uuid, text)',
    'public.cemetery_set_rights_rules(uuid, boolean, text[], boolean, boolean, text)',
    'public.cemetery_final_document_blockers(uuid)',
    'public.cemetery_issue_rights_document(uuid, text)',
    'public.cemetery_revoke_rights_document(uuid, text)',
    'public.cemetery_attach_payment_evidence(uuid, text, text)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated, service_role', f);
  end loop;
end $$;
revoke all on function public.cemetery_sale_paid_with_evidence(uuid) from public, anon, authenticated;
revoke all on function public.cemetery_verify_rights_token(text) from public, anon, authenticated;
grant execute on function public.cemetery_verify_rights_token(text) to service_role;

-- Verifier round 3: migration 184 lets an accountant INSERT into cemetery_payments directly and kept the supplied
-- recorded_by, so the evidence four-eyes check above could be defeated by naming a colleague. The recorder is now
-- always the signed-in user (the definer functions already pass auth.uid(); service-role inserts keep their value).
create or replace function public.cemetery_payments_stamp_recorder()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if auth.uid() is not null then
    new.recorded_by := auth.uid();
  end if;
  return new;
end;
$$;
drop trigger if exists cemetery_payments_stamp_recorder on public.cemetery_payments;
create trigger cemetery_payments_stamp_recorder before insert on public.cemetery_payments
  for each row execute function public.cemetery_payments_stamp_recorder();
revoke all on function public.cemetery_payments_stamp_recorder() from public, anon, authenticated;
