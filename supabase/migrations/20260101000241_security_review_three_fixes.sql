-- Migration 241: fixes from the third independent security review (2026-12-06).
--
-- Introduced on this branch:
--   F2 (High)  four-eyes bypass: a second editor of a cutover's lines could approve them. Every line
--              editor is now recorded; none of them (and not the preparer) may approve unless principal.
--   F3 (Med)   an import name match linked a tenant of ANOTHER property (exposing and then taking
--              that tenant): the commit now reuses a same-name tenant only if all of its links are at
--              the same property, otherwise creates a new tenant flagged as a possible duplicate; a
--              pending occupancy widens access only if every pending link is on an accessible
--              property; confirming needs access to every property the tenant is linked to; Y staff
--              no longer see a pending occupancy whose tenant they cannot see.
--   F4 (Med)   resuming recurring rent back-filled every paused month: agreements now generate from
--              the later of the month after the last schedule and the resume date (never before the
--              current month), and may resume from the current month.
--   F5 (Med)   an opening balance could duplicate an invoice addressed to a co-tenant of the same
--              lease: the never-both check now also works per lease, as does the duplicate check.
--   F6 (Med)   reversal / payment / credit races: reversal locks lines, invoices and trust ledgers
--              before its checks; applying a credit locks the cutover first and re-checks it.
--   F7 (Low)   a cutover line's property must be its lease's property.
--   F8 (Low)   revert keeps imported tenants and occupancies that someone changed after the commit.
--   F9 (Low)   audit_event_property_visible no longer reveals whether a tenant id exists in another org.
--   F10 (Low)  an unsigned agreement cannot be set back to draft, moved to another unit or deleted
--              through the table API.
-- Pre-existing, defeating the new rules:
--   P1 (High)  reverse_journal_entry let any org accountant reverse any journal: it now requires
--              finance access to every property on the entry, and cutover / credit-application
--              journals are reversed only through their own functions.
--   P2 (High)  lease_tenants writes did not check that the caller can see the tenant: now required.
--   P3 (Med)   operations-only members could insert or re-price rent schedules through the table API:
--              schedules are now created, re-dated and re-priced only by the database functions.

alter table public.accounting_cutovers add column if not exists line_editors uuid[] not null default '{}';

create or replace function public.set_accounting_cutover_lines(p_cutover_id uuid, p_lines jsonb)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_cut public.accounting_cutovers%rowtype;
  v_line jsonb;
  v_no integer := 0;
  v_kind text;
  v_tenant uuid;
  v_lease uuid;
  v_property uuid;
  v_amount numeric;
begin
  select * into v_cut from public.accounting_cutovers where id = p_cutover_id for update;
  if v_cut.id is null or not public.caller_can_manage_accounting_cutover(v_cut.org_id) then
    raise exception 'not_found: cutover not found' using errcode = 'P0002';
  end if;
  if v_cut.status <> 'draft' then
    raise exception 'cutover_not_draft: reopen the cutover before changing its lines' using errcode = '22023';
  end if;
  if jsonb_typeof(p_lines) <> 'array' or jsonb_array_length(p_lines) > 2000 then
    raise exception 'invalid_rows: send between 0 and 2000 lines' using errcode = '22023';
  end if;
  delete from public.accounting_cutover_lines where cutover_id = p_cutover_id;
  for v_line in select * from jsonb_array_elements(p_lines) loop
    v_no := v_no + 1;
    v_kind := v_line->>'kind';
    if v_kind is null or v_kind not in ('tenant_debit', 'tenant_credit', 'deposit_held', 'unallocated_receipt', 'historical_receipt') then
      raise exception 'invalid_rows: line % has an unknown kind', v_no using errcode = '22023';
    end if;
    v_tenant := public.try_uuid(v_line->>'tenantId');
    v_lease := public.try_uuid(v_line->>'leaseId');
    v_property := public.try_uuid(v_line->>'propertyId');
    begin
      v_amount := round((v_line->>'amount')::numeric, 2);
    exception when others then
      raise exception 'invalid_rows: line % has an invalid amount', v_no using errcode = '22023';
    end;
    if v_amount is null or v_amount <= 0 then
      raise exception 'invalid_rows: line % needs a positive amount (use a credit line for amounts in the tenant''s favour)', v_no
        using errcode = '22023';
    end if;
    if v_tenant is not null and not exists (select 1 from public.tenants where id = v_tenant and org_id = v_cut.org_id) then
      raise exception 'invalid_rows: line % names a tenant outside this organisation', v_no using errcode = '22023';
    end if;
    if v_lease is not null and not exists (select 1 from public.leases where id = v_lease and org_id = v_cut.org_id) then
      raise exception 'invalid_rows: line % names a lease outside this organisation', v_no using errcode = '22023';
    end if;
    if v_property is not null and not exists (select 1 from public.properties where id = v_property and org_id = v_cut.org_id) then
      raise exception 'invalid_rows: line % names a property outside this organisation', v_no using errcode = '22023';
    end if;
    if v_kind in ('tenant_debit', 'tenant_credit', 'deposit_held') and (v_tenant is null or v_lease is null) then
      raise exception 'invalid_rows: line % needs a tenant and their lease or rental agreement', v_no using errcode = '22023';
    end if;
    if v_lease is not null then
      -- 241 (F7): a lease's balance always belongs to the lease's own property.
      if v_property is not null and v_property is distinct from public.lease_property_id(v_lease) then
        raise exception 'invalid_rows: line % names a property that is not its lease''s property', v_no using errcode = '22023';
      end if;
      v_property := public.lease_property_id(v_lease);
    end if;
    insert into public.accounting_cutover_lines (
      cutover_id, org_id, line_no, kind, category, tenant_id, lease_id, property_id, amount, description,
      source_reference, evidence_date, status, exclusion_reason
    ) values (
      p_cutover_id, v_cut.org_id, v_no, v_kind, coalesce(nullif(v_line->>'category', ''), 'rent'), v_tenant, v_lease, v_property,
      v_amount, coalesce(nullif(btrim(v_line->>'description'), ''), 'Opening balance'),
      nullif(btrim(coalesce(v_line->>'sourceReference', '')), ''),
      nullif(v_line->>'evidenceDate', '')::date,
      coalesce(nullif(v_line->>'status', ''), 'included'),
      nullif(btrim(coalesce(v_line->>'exclusionReason', '')), '')
    );
  end loop;
  -- 241 (F2): everyone who wrote lines is an editor and cannot also approve them.
  update public.accounting_cutovers
    set updated_at = now(),
        line_editors = case when auth.uid() = any(line_editors) then line_editors else line_editors || auth.uid() end
    where id = p_cutover_id;
  return v_no;
end;
$$;

create or replace function public.approve_accounting_cutover(p_cutover_id uuid, p_note text default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_cut public.accounting_cutovers%rowtype;
  v_preview jsonb;
  v_is_principal boolean;
begin
  select * into v_cut from public.accounting_cutovers where id = p_cutover_id for update;
  if v_cut.id is null or not public.caller_can_manage_accounting_cutover(v_cut.org_id) then
    raise exception 'not_found: cutover not found' using errcode = 'P0002';
  end if;
  if v_cut.status <> 'draft' then
    raise exception 'cutover_not_draft: only a draft cutover can be approved' using errcode = '22023';
  end if;
  v_is_principal := public.has_org_role(v_cut.org_id, 'principal');
  if (v_cut.prepared_by = auth.uid() or auth.uid() = any(v_cut.line_editors)) and not v_is_principal then
    raise exception 'insufficient_permission: someone who did not prepare or edit this cutover (or the principal) must approve it'
      using errcode = '42501';
  end if;
  v_preview := public.accounting_cutover_preview(p_cutover_id);
  if (v_preview->>'blocking')::int > 0 then
    raise exception 'cutover_blocked: resolve the blocking findings before approving' using errcode = '22023';
  end if;
  update public.accounting_cutovers
    set status = 'approved', approved_by = auth.uid(), approved_at = now(),
        approval_note = nullif(btrim(coalesce(p_note, '')), ''), self_approved = (prepared_by = auth.uid() or auth.uid() = any(line_editors)),
        approved_lines_hash = public.cutover_lines_hash(p_cutover_id), approved_preview = v_preview, updated_at = now()
    where id = p_cutover_id;
  perform public.write_lifecycle_audit_event(v_cut.org_id, 'user'::public.audit_actor_type, auth.uid(),
    'accounting_cutover.approved', 'accounting_cutovers', p_cutover_id,
    jsonb_build_object('selfApproved', v_cut.prepared_by = auth.uid() or auth.uid() = any(v_cut.line_editors)));
  return v_preview;
end;
$$;

create or replace function public.accounting_cutover_preview(p_cutover_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_cut public.accounting_cutovers%rowtype;
  v_today date := (now() at time zone 'Africa/Johannesburg')::date;
  v_issues jsonb := '[]'::jsonb;
  v_r record;
  v_debits numeric := 0;
  v_credits numeric := 0;
  v_deposits numeric := 0;
  v_unalloc numeric := 0;
  v_evidence numeric := 0;
  v_net numeric;
  v_ledger jsonb;
begin
  select * into v_cut from public.accounting_cutovers where id = p_cutover_id;
  if v_cut.id is null or not public.caller_can_manage_accounting_cutover(v_cut.org_id) then
    raise exception 'not_found: cutover not found' using errcode = 'P0002';
  end if;

  select coalesce(sum(amount) filter (where kind = 'tenant_debit'), 0),
         coalesce(sum(amount) filter (where kind = 'tenant_credit'), 0),
         coalesce(sum(amount) filter (where kind = 'deposit_held'), 0),
         coalesce(sum(amount) filter (where kind = 'unallocated_receipt'), 0),
         coalesce(sum(amount) filter (where kind = 'historical_receipt'), 0)
    into v_debits, v_credits, v_deposits, v_unalloc, v_evidence
  from public.accounting_cutover_lines where cutover_id = p_cutover_id and status = 'included';

  if v_cut.status in ('draft', 'approved') then
    if v_cut.cutover_date > v_today then
      v_issues := v_issues || jsonb_build_object('code', 'cutover_in_future', 'severity', 'blocking', 'line', null,
        'message', 'The cutover date is in the future.');
    end if;
    if exists (select 1 from public.accounting_periods ap where ap.org_id = v_cut.org_id and ap.status = 'closed'
               and v_cut.cutover_date between ap.period_start and ap.period_end) then
      v_issues := v_issues || jsonb_build_object('code', 'closed_period', 'severity', 'blocking', 'line', null,
        'message', 'The cutover date falls in a closed accounting period.');
    end if;
    if not exists (select 1 from public.accounting_cutover_lines where cutover_id = p_cutover_id and status = 'included'
                   and kind <> 'historical_receipt') then
      v_issues := v_issues || jsonb_build_object('code', 'nothing_to_post', 'severity', 'blocking', 'line', null,
        'message', 'No included line would post anything.');
    end if;
    for v_r in
      select l.*, le.status::text as lease_status, t.full_name
      from public.accounting_cutover_lines l
      left join public.leases le on le.id = l.lease_id
      left join public.tenants t on t.id = l.tenant_id
      where l.cutover_id = p_cutover_id and l.status = 'included'
      order by l.line_no
    loop
      if v_r.lease_id is not null and v_r.tenant_id is not null
         and not exists (select 1 from public.lease_tenants lt where lt.lease_id = v_r.lease_id and lt.tenant_id = v_r.tenant_id) then
        v_issues := v_issues || jsonb_build_object('code', 'lease_tenant_mismatch', 'severity', 'blocking', 'line', v_r.line_no,
          'message', format('%s is not a tenant on the chosen lease or agreement.', coalesce(v_r.full_name, 'The tenant')));
      end if;
      if v_r.lease_id is not null and v_r.lease_status = 'draft' then
        v_issues := v_issues || jsonb_build_object('code', 'lease_not_billable', 'severity', 'blocking', 'line', v_r.line_no,
          'message', 'The chosen lease is still a draft.');
      end if;
      if v_r.kind in ('tenant_debit', 'tenant_credit') and (
        exists (select 1 from public.invoices i
                where i.tenant_id = v_r.tenant_id and i.voided_at is null and i.source <> 'opening_balance'
                  and i.period <= v_cut.cutover_date)
        -- 241 (F5): any invoice on one of the tenant's leases (for example addressed to a co-tenant).
        or exists (select 1 from public.invoices i join public.lease_tenants lt on lt.lease_id = i.lease_id
                   where lt.tenant_id = v_r.tenant_id and i.voided_at is null and i.source <> 'opening_balance'
                     and i.period <= v_cut.cutover_date)
        or exists (select 1 from public.rent_schedules rs join public.lease_tenants lt on lt.lease_id = rs.lease_id
                   where lt.tenant_id = v_r.tenant_id and rs.due_date <= v_cut.cutover_date)) then
        v_issues := v_issues || jsonb_build_object('code', 'tenant_has_history', 'severity', 'blocking', 'line', v_r.line_no,
          'message', format('%s already has rent or invoices tracked in Proplyst on or before the cutover date; an opening balance would count them twice.',
                            coalesce(v_r.full_name, 'This tenant')));
      end if;
      if v_r.kind <> 'historical_receipt' and v_r.tenant_id is not null and exists (
        select 1 from public.accounting_cutover_lines o
        join public.accounting_cutovers oc on oc.id = o.cutover_id
        where o.cutover_id <> p_cutover_id and oc.org_id = v_cut.org_id and oc.status in ('approved', 'posted')
          and o.status = 'included' and o.kind = v_r.kind and o.category = v_r.category
          and (o.tenant_id = v_r.tenant_id or (v_r.lease_id is not null and o.lease_id = v_r.lease_id))) then
        v_issues := v_issues || jsonb_build_object('code', 'already_in_other_cutover', 'severity', 'blocking', 'line', v_r.line_no,
          'message', 'Another approved or posted cutover already carries this balance for this tenant.');
      end if;
      if v_r.kind = 'deposit_held' and exists (
        select 1 from public.trust_ledgers tl where tl.lease_id = v_r.lease_id
          and (tl.current_balance > 0 or exists (select 1 from public.trust_ledger_entries e where e.trust_ledger_id = tl.id
                                                 and e.entry_type not in ('opening_balance', 'opening_reversal')))) then
        v_issues := v_issues || jsonb_build_object('code', 'deposit_already_recorded', 'severity', 'blocking', 'line', v_r.line_no,
          'message', 'A deposit is already recorded for this lease.');
      end if;
      if v_r.kind = 'deposit_held' and exists (
        select 1 from public.accounting_cutover_lines o where o.cutover_id = p_cutover_id and o.status = 'included'
          and o.kind = 'deposit_held' and o.lease_id = v_r.lease_id and o.line_no < v_r.line_no) then
        v_issues := v_issues || jsonb_build_object('code', 'duplicate_deposit', 'severity', 'blocking', 'line', v_r.line_no,
          'message', 'This lease already has a deposit line in this cutover.');
      end if;
      if v_r.kind in ('tenant_debit', 'tenant_credit') and exists (
        select 1 from public.accounting_cutover_lines o where o.cutover_id = p_cutover_id and o.status = 'included'
          and o.kind = v_r.kind and o.category = v_r.category and o.tenant_id = v_r.tenant_id and o.line_no < v_r.line_no) then
        v_issues := v_issues || jsonb_build_object('code', 'repeated_tenant_line', 'severity', 'warning', 'line', v_r.line_no,
          'message', 'The same tenant has another line of this kind and category; check it is not a duplicate.');
      end if;
      if v_r.kind = 'tenant_credit' and exists (
        select 1 from public.accounting_cutover_lines o where o.cutover_id = p_cutover_id and o.status = 'included'
          and o.kind = 'tenant_debit' and o.tenant_id = v_r.tenant_id) then
        v_issues := v_issues || jsonb_build_object('code', 'debit_and_credit', 'severity', 'warning', 'line', v_r.line_no,
          'message', 'This tenant has both an amount owed and a credit; confirm both are real rather than netting them.');
      end if;
    end loop;
  end if;
  if v_evidence > 0 then
    v_issues := v_issues || jsonb_build_object('code', 'evidence_only', 'severity', 'info', 'line', null,
      'message', 'Historical receipts are kept as evidence for the reconciliation and are never posted.');
  end if;

  v_net := v_debits - v_credits - v_unalloc;
  v_ledger := jsonb_build_array(
    jsonb_build_object('code', '1100', 'name', 'Accounts Receivable', 'debit', v_debits, 'credit', 0),
    jsonb_build_object('code', '2200', 'name', 'Tenant Credits and Prepayments', 'debit', 0, 'credit', v_credits),
    jsonb_build_object('code', '2300', 'name', 'Unallocated Receipts (Suspense)', 'debit', 0, 'credit', v_unalloc),
    jsonb_build_object('code', '1010', 'name', 'Trust Bank Account (deposits held)', 'debit', v_deposits, 'credit', 0),
    jsonb_build_object('code', '2100', 'name', 'Tenant Deposits Held', 'debit', 0, 'credit', v_deposits),
    jsonb_build_object('code', '3900', 'name', 'Opening Balance Equity',
                       'debit', case when v_net < 0 then -v_net else 0 end, 'credit', case when v_net > 0 then v_net else 0 end)
  );

  return jsonb_build_object(
    'cutoverId', v_cut.id,
    'status', v_cut.status,
    'cutoverDate', v_cut.cutover_date,
    'totals', jsonb_build_object(
      'openingReceivables', v_debits, 'openingCredits', v_credits, 'depositsHeld', v_deposits,
      'unallocatedReceipts', v_unalloc, 'historicalReceiptsEvidence', v_evidence,
      'netToOpeningBalanceEquity', v_net),
    'counts', (select jsonb_build_object(
        'included', count(*) filter (where status = 'included'),
        'excluded', count(*) filter (where status = 'excluded'),
        'excludedAmount', coalesce(sum(amount) filter (where status = 'excluded'), 0))
      from public.accounting_cutover_lines where cutover_id = p_cutover_id),
    'excluded', (select coalesce(jsonb_agg(jsonb_build_object('line', line_no, 'kind', kind, 'amount', amount, 'reason', exclusion_reason)
                                           order by line_no), '[]'::jsonb)
                 from public.accounting_cutover_lines where cutover_id = p_cutover_id and status = 'excluded'),
    'ledger', v_ledger,
    'issues', v_issues,
    'blocking', (select count(*) from jsonb_array_elements(v_issues) e where e->>'severity' = 'blocking'),
    'approval', jsonb_build_object(
      'preparedBy', v_cut.prepared_by, 'preparedAt', v_cut.prepared_at,
      'approvedBy', v_cut.approved_by, 'approvedAt', v_cut.approved_at, 'selfApproved', v_cut.self_approved,
      'postedAt', v_cut.posted_at, 'reversedAt', v_cut.reversed_at,
      'linesChangedSinceApproval', v_cut.approved_lines_hash is not null
                                    and v_cut.approved_lines_hash <> public.cutover_lines_hash(p_cutover_id))
  );
end;
$$;

create or replace function public.reverse_accounting_cutover(p_cutover_id uuid, p_reason text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_cut public.accounting_cutovers%rowtype;
  v_line record;
  v_reason text := nullif(btrim(coalesce(p_reason, '')), '');
  v_today date := (now() at time zone 'Africa/Johannesburg')::date;
  v_rev uuid;
  v_count integer := 0;
begin
  select * into v_cut from public.accounting_cutovers where id = p_cutover_id for update;
  if v_cut.id is null or not public.caller_can_manage_accounting_cutover(v_cut.org_id) then
    raise exception 'not_found: cutover not found' using errcode = 'P0002';
  end if;
  if v_cut.status <> 'posted' then
    raise exception 'cutover_not_posted: only a posted cutover can be reversed' using errcode = '22023';
  end if;
  if v_reason is null or char_length(v_reason) > 500 then
    raise exception 'invalid_field: give a reason for the reversal (up to 500 characters)' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('accounting_cutover:' || v_cut.org_id::text, 0));
  -- 241 (F6): lock everything the checks read, so no payment, credit or deposit change can slip in
  -- between the checks and the reversal.
  perform 1 from public.accounting_cutover_lines where cutover_id = p_cutover_id order by line_no for update;
  perform 1 from public.invoices i where i.id in (select invoice_id from public.accounting_cutover_lines
                                                  where cutover_id = p_cutover_id and invoice_id is not null) for update;
  perform 1 from public.trust_ledgers tl where tl.id in (select trust_ledger_id from public.accounting_cutover_lines
                                                         where cutover_id = p_cutover_id and trust_ledger_id is not null) for update;

  -- Refuse before changing anything if any amount has been used since posting.
  if exists (select 1 from public.accounting_cutover_lines l join public.invoice_payments p on p.invoice_id = l.invoice_id
             where l.cutover_id = p_cutover_id and p.reversed_at is null) then
    raise exception 'cutover_in_use: payments were recorded against its opening invoices; reverse those payments first'
      using errcode = '22023';
  end if;
  if exists (select 1 from public.accounting_cutover_lines where cutover_id = p_cutover_id and credit_applied > 0) then
    raise exception 'cutover_in_use: some opening credits were applied to invoices; reverse those applications first'
      using errcode = '22023';
  end if;
  if exists (select 1 from public.accounting_cutover_lines l join public.trust_ledgers tl on tl.id = l.trust_ledger_id
             where l.cutover_id = p_cutover_id
               and (tl.current_balance <> l.amount
                    or exists (select 1 from public.trust_ledger_entries e where e.trust_ledger_id = tl.id
                               and e.entry_type not in ('opening_balance', 'opening_reversal')))) then
    raise exception 'cutover_in_use: a deposit from this cutover has since been released, deducted or earned interest'
      using errcode = '22023';
  end if;

  perform set_config('app.cutover_reversal', 'on', true);
  for v_line in
    select * from public.accounting_cutover_lines where cutover_id = p_cutover_id and journal_entry_id is not null order by line_no for update
  loop
    v_rev := public.reverse_journal_entry(v_line.journal_entry_id, v_today, 'Cutover reversed: ' || v_reason);
    if v_line.invoice_id is not null then
      update public.invoices
        set voided_at = now(), voided_by_user_id = auth.uid(), void_reason = left('Cutover reversed: ' || v_reason, 500)
        where id = v_line.invoice_id and voided_at is null;
    end if;
    if v_line.trust_ledger_id is not null then
      insert into public.trust_ledger_entries (trust_ledger_id, journal_entry_id, entry_type, amount)
      values (v_line.trust_ledger_id, v_rev, 'opening_reversal', v_line.amount);
      update public.trust_ledgers set current_balance = 0, updated_at = now() where id = v_line.trust_ledger_id;
    end if;
    v_count := v_count + 1;
  end loop;
  perform set_config('app.cutover_reversal', '', true);

  update public.accounting_cutovers
    set status = 'reversed', reversed_by = auth.uid(), reversed_at = now(), reversal_reason = v_reason, updated_at = now()
    where id = p_cutover_id;
  perform public.write_lifecycle_audit_event(v_cut.org_id, 'user'::public.audit_actor_type, auth.uid(),
    'accounting_cutover.reversed', 'accounting_cutovers', p_cutover_id, jsonb_build_object('linesReversed', v_count));
  return jsonb_build_object('linesReversed', v_count);
end;
$$;

create or replace function public.apply_opening_credit(
  p_line_id uuid,
  p_invoice_id uuid,
  p_amount numeric,
  p_applied_on date default null
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_line public.accounting_cutover_lines%rowtype;
  v_cut public.accounting_cutovers%rowtype;
  v_inv public.invoices%rowtype;
  v_paid numeric;
  v_amount numeric := round(coalesce(p_amount, 0), 2);
  v_date date := coalesce(p_applied_on, (now() at time zone 'Africa/Johannesburg')::date);
  v_payment uuid;
  v_property uuid;
  v_acc jsonb;
  v_schedule uuid;
begin
  -- 241 (F6): lock the cutover before the line (same order as the reversal) and re-read both.
  select * into v_cut from public.accounting_cutovers
    where id = (select cutover_id from public.accounting_cutover_lines where id = p_line_id) for share;
  select * into v_line from public.accounting_cutover_lines where id = p_line_id for update;
  if v_line.id is null then
    raise exception 'not_found: credit not found' using errcode = 'P0002';
  end if;
  select * into v_inv from public.invoices where id = p_invoice_id for update;
  if v_inv.id is null or v_inv.org_id <> v_line.org_id then
    raise exception 'not_found: invoice not found' using errcode = 'P0002';
  end if;
  if not public.has_org_role(v_line.org_id, 'accountant') or not public.has_lease_finance_write(v_inv.lease_id)
     or not public.has_lease_finance_write(v_line.lease_id) then
    raise exception 'insufficient_permission: you cannot apply this credit' using errcode = '42501';
  end if;
  if v_line.kind <> 'tenant_credit' or v_cut.status <> 'posted' or v_line.journal_entry_id is null then
    raise exception 'invalid_field: only a posted opening credit can be applied' using errcode = '22023';
  end if;
  if v_inv.tenant_id <> v_line.tenant_id then
    raise exception 'invalid_field: the credit belongs to another tenant' using errcode = '22023';
  end if;
  if v_inv.voided_at is not null or v_inv.status <> 'issued' then
    raise exception 'invalid_field: apply credits only to issued invoices' using errcode = '22023';
  end if;
  select coalesce(sum(amount), 0) into v_paid from public.invoice_payments where invoice_id = p_invoice_id and reversed_at is null;
  if v_amount <= 0 or v_amount > v_line.amount - v_line.credit_applied or v_amount > v_inv.amount - v_paid then
    raise exception 'invalid_field: the amount must be positive and no more than the remaining credit and the amount still owed'
      using errcode = '22023';
  end if;

  perform set_config('app.cutover_credit', 'on', true);
  insert into public.invoice_payments (invoice_id, org_id, tenant_id, amount, paid_at, method, reference, notes, recorded_by, cutover_line_id)
  values (p_invoice_id, v_inv.org_id, v_inv.tenant_id, v_amount, v_date, 'other', 'Opening credit',
          format('Opening credit from cutover %s applied (not a cash receipt)', v_cut.cutover_date), auth.uid(), p_line_id)
  returning id into v_payment;
  perform set_config('app.cutover_credit', '', true);

  v_property := public.lease_property_id(v_inv.lease_id);
  select jsonb_object_agg(code, id) into v_acc from public.chart_of_accounts where org_id = v_inv.org_id and code in ('1100', '2200');
  perform public.post_journal_entry(v_inv.org_id, v_date, 'Opening credit applied', 'adjustment', v_payment,
    jsonb_build_array(
      jsonb_build_object('account_id', v_acc->>'2200', 'debit', v_amount, 'property_id', v_property, 'tenant_id', v_inv.tenant_id),
      jsonb_build_object('account_id', v_acc->>'1100', 'credit', v_amount, 'property_id', v_property, 'tenant_id', v_inv.tenant_id)));
  update public.accounting_cutover_lines set credit_applied = credit_applied + v_amount where id = p_line_id;
  if v_inv.source = 'rent_schedule' then
    select id into v_schedule from public.rent_schedules where lease_id = v_inv.lease_id and due_date = v_inv.period;
    if v_schedule is not null then
      perform public.recompute_rent_schedule_status(v_schedule);
    end if;
  end if;
  return v_payment;
end;
$$;

create or replace function public.reverse_journal_entry(
  p_entry_id uuid,
  p_reversal_entry_date date default current_date,
  p_reason text default null
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_original public.journal_entries%rowtype;
  v_lines jsonb;
  v_reversal_id uuid;
begin
  select * into v_original from public.journal_entries where id = p_entry_id;
  if not found then
    raise exception 'Journal entry not found (or not visible to the caller)';
  end if;

  -- Authorization check moved before any branch that would otherwise reveal state about an
  -- entry the caller has no rights to -- a caller without accountant+ in v_original.org_id gets
  -- the identical generic "not found" response whether the entry doesn't exist at all or simply
  -- isn't theirs to act on, matching API_SPEC.md §0's "a resource in another org 404s" principle
  -- applied at the database layer.
  if not public.has_org_role(v_original.org_id, 'accountant') then
    raise exception 'Journal entry not found (or not visible to the caller)';
  end if;

  -- 241 (P1): finance access to every property on the entry, not just an org role.
  if exists (select 1 from public.journal_lines jl where jl.journal_entry_id = p_entry_id
             and jl.property_id is not null and not public.has_property_finance_write(jl.property_id)) then
    raise exception 'Journal entry not found (or not visible to the caller)';
  end if;
  -- 241 (P1): opening balances and credit applications are corrected only through their own paths.
  if v_original.source_type = 'adjustment'
     and (exists (select 1 from public.accounting_cutover_lines where id = v_original.source_id)
          or exists (select 1 from public.invoice_payments where id = v_original.source_id and cutover_line_id is not null))
     and coalesce(current_setting('app.cutover_reversal', true), '') <> 'on' then
    raise exception 'opening_balance_locked: reverse the accounting cutover or the credit application instead'
      using errcode = '42501';
  end if;

  if v_original.reversed_by_entry_id is not null then
    raise exception 'Journal entry % has already been reversed', p_entry_id;
  end if;
  if v_original.is_reversal then
    raise exception 'Journal entry % is itself a reversal and cannot be reversed again -- post a new correcting entry instead', p_entry_id;
  end if;

  select jsonb_agg(jsonb_build_object(
    'account_id', account_id,
    'debit', credit,
    'credit', debit,
    'property_id', property_id,
    'owner_id', owner_id,
    'tenant_id', tenant_id,
    'memo', coalesce(p_reason, 'Reversal of entry ' || p_entry_id::text)
  ))
  into v_lines
  from public.journal_lines
  where journal_entry_id = p_entry_id;

  v_reversal_id := public.post_journal_entry(
    v_original.org_id,
    p_reversal_entry_date,
    coalesce(p_reason, 'Reversal of: ' || coalesce(v_original.description, p_entry_id::text)),
    'reversal',
    p_entry_id,
    v_lines
  );

  update public.journal_entries set reversed_by_entry_id = v_reversal_id where id = p_entry_id;

  return v_reversal_id;
end;
$$;

create or replace function public.has_tenant_property_access(
  target_tenant_id uuid,
  min_role public.property_role default 'read_only'
)
returns boolean
language sql
security definer
set search_path = public
stable
as $$
  with firm as (
    select
      exists (select 1 from public.lease_tenants lt where lt.tenant_id = target_tenant_id) as has_lease,
      exists (select 1 from public.unit_occupancies o
              where o.tenant_id = target_tenant_id and o.status <> 'pending_verification') as has_verified,
      exists (select 1 from public.unit_occupancies o
              where o.tenant_id = target_tenant_id and o.status = 'pending_verification') as has_pending
  )
  select
    (not f.has_lease and not f.has_verified and not f.has_pending)
    or exists (
      select 1
      from public.lease_tenants lt
      join public.leases l on l.id = lt.lease_id
      join public.units u on u.id = l.unit_id
      where lt.tenant_id = target_tenant_id
        and public.has_property_access(u.property_id, min_role)
    )
    or exists (
      select 1 from public.unit_occupancies o
      where o.tenant_id = target_tenant_id and o.status <> 'pending_verification'
        and public.has_property_access(o.property_id, min_role)
    )
    or (
      -- 241 (F3): only a tenant with nothing but pending links, ALL of them on properties the caller can access.
      not f.has_lease and not f.has_verified
      and not exists (
        select 1 from public.unit_occupancies o
        where o.tenant_id = target_tenant_id and o.status = 'pending_verification'
          and not public.has_property_access(o.property_id, min_role)
      )
    )
  from firm f;
$$;

-- Whether the caller can access EVERY property the tenant is linked to (lease, verified or pending occupancy).
create or replace function public.caller_sees_every_tenant_link(p_tenant_id uuid)
returns boolean
language sql
security definer
set search_path = public
stable
as $$
  select not exists (
    select 1 from public.lease_tenants lt join public.leases l on l.id = lt.lease_id join public.units u on u.id = l.unit_id
    where lt.tenant_id = p_tenant_id and not public.has_property_access(u.property_id, 'read_only')
  ) and not exists (
    select 1 from public.unit_occupancies o
    where o.tenant_id = p_tenant_id and o.status in ('pending_verification', 'occupied')
      and not public.has_property_access(o.property_id, 'read_only')
  );
$$;
revoke all on function public.caller_sees_every_tenant_link(uuid) from public, anon;
grant execute on function public.caller_sees_every_tenant_link(uuid) to authenticated;


create or replace function public.confirm_unit_occupancy(p_occupancy_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_occ public.unit_occupancies%rowtype;
begin
  select * into v_occ from public.unit_occupancies where id = p_occupancy_id for update;
  if v_occ.id is null then
    raise exception 'not_found: occupancy not found' using errcode = 'P0002';
  end if;
  if not public.has_org_role(v_occ.org_id, 'agent') or not public.has_property_operations_write(v_occ.property_id) then
    raise exception 'insufficient_permission: you cannot confirm this occupancy' using errcode = '42501';
  end if;
  if not public.has_tenant_property_access(v_occ.tenant_id, 'read_only')
     or not public.caller_sees_every_tenant_link(v_occ.tenant_id) then
    raise exception 'insufficient_permission: this tenant is recorded at another property; ask someone with access to both to confirm'
      using errcode = '42501';
  end if;
  if v_occ.status = 'occupied' then
    return; -- idempotent
  end if;
  if v_occ.status <> 'pending_verification' then
    raise exception 'occupancy_closed: only an occupancy awaiting verification can be confirmed' using errcode = '22023';
  end if;
  update public.unit_occupancies
    set status = 'occupied', verified_at = now(), verified_by = auth.uid(), updated_at = now()
    where id = p_occupancy_id;
  update public.tenants set status = 'active' where id = v_occ.tenant_id and status = 'pending';
end;
$$;

create or replace function public.commit_rental_schedule_import(p_import_id uuid, p_plan jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_imp public.rental_schedule_imports%rowtype;
  v_section jsonb;
  v_action text;
  v_property_id uuid;
  v_section_property jsonb := '{}'::jsonb;
  v_created_properties uuid[] := '{}';
  v_include_rows integer[];
  v_row public.rental_schedule_import_rows%rowtype;
  v_unit_labels text[];
  v_label text;
  v_unit record;
  v_unit_ids uuid[];
  v_uid uuid;
  v_created_units uuid[];
  v_tenant_id uuid;
  v_tenant_created boolean;
  v_dup boolean;
  v_existing_occ record;
  v_occ_id uuid;
  v_first boolean;
  v_rent numeric;
  v_deposit numeric;
  v_counts jsonb := jsonb_build_object('properties_created', 0, 'properties_linked', 0, 'units_created', 0,
    'units_matched', 0, 'tenants_created', 0, 'tenants_matched', 0, 'occupancies_created', 0,
    'occupancies_matched', 0, 'rows_skipped', 0, 'rows_conflict', 0);
begin
  select * into v_imp from public.rental_schedule_imports where id = p_import_id for update;
  if v_imp.id is null then
    raise exception 'not_found: import not found' using errcode = 'P0002';
  end if;
  if not public.caller_can_import_portfolio(v_imp.org_id) then
    raise exception 'insufficient_permission: only a principal or an all-properties manager can import a rental schedule'
      using errcode = '42501';
  end if;
  if v_imp.status <> 'staged' then
    raise exception 'import_not_staged: this import has already been %', v_imp.status using errcode = '22023';
  end if;
  if not public.org_commercially_active(v_imp.org_id) then
    raise exception 'commercial_setup_required: finish billing setup first' using errcode = '42501';
  end if;

  v_include_rows := coalesce(array(select (jsonb_array_elements_text(coalesce(p_plan->'include_ambiguous_rows', '[]'::jsonb)))::integer), '{}');

  -- 1. Sections -> properties
  for v_section in select * from jsonb_array_elements(coalesce(p_plan->'sections', '[]'::jsonb)) loop
    v_action := v_section->>'action';
    if v_action = 'create' then
      v_property_id := public.create_property(
        v_imp.org_id,
        v_section->>'nickname',
        v_section->>'address_line1',
        v_section->>'city',
        coalesce(nullif(v_section->>'country', ''), 'ZA'),
        coalesce(nullif(v_section->>'property_type', ''), 'commercial')::public.property_type,
        nullif(v_section->>'address_line2', ''),
        null, null, null, null,
        'Created by rental-schedule import ' || v_imp.id::text
      );
      v_created_properties := v_created_properties || v_property_id;
      v_counts := jsonb_set(v_counts, '{properties_created}', to_jsonb((v_counts->>'properties_created')::int + 1));
    elsif v_action = 'link' then
      v_property_id := (v_section->>'property_id')::uuid;
      if not exists (select 1 from public.properties where id = v_property_id and org_id = v_imp.org_id and status <> 'archived') then
        raise exception 'not_found: linked property % is not an active property of this organisation', v_property_id using errcode = 'P0002';
      end if;
      v_counts := jsonb_set(v_counts, '{properties_linked}', to_jsonb((v_counts->>'properties_linked')::int + 1));
    elsif v_action = 'skip' then
      continue;
    else
      raise exception 'invalid_plan: section action must be create, link or skip' using errcode = '22023';
    end if;
    if not public.has_property_operations_write(v_property_id) then
      raise exception 'insufficient_permission: no operations access to property %', v_property_id using errcode = '42501';
    end if;
    v_section_property := v_section_property || jsonb_build_object(v_section->>'key', v_property_id);
  end loop;

  -- 2. Records
  for v_row in
    select * from public.rental_schedule_import_rows where import_id = p_import_id order by source_row
  loop
    v_property_id := (v_section_property->>v_row.section_key)::uuid;
    if v_property_id is null then
      update public.rental_schedule_import_rows set outcome = 'skipped', outcome_note = 'Section not imported' where id = v_row.id;
      v_counts := jsonb_set(v_counts, '{rows_skipped}', to_jsonb((v_counts->>'rows_skipped')::int + 1));
      continue;
    end if;
    if v_row.record_class = 'placeholder'
       or (v_row.record_class = 'ambiguous_label' and not (v_row.source_row = any(v_include_rows))) then
      update public.rental_schedule_import_rows
        set outcome = 'skipped', property_id = v_property_id,
            outcome_note = case when v_row.record_class = 'placeholder' then 'Blank placeholder row' else 'Ambiguous label: not confirmed as a tenant' end
        where id = v_row.id;
      v_counts := jsonb_set(v_counts, '{rows_skipped}', to_jsonb((v_counts->>'rows_skipped')::int + 1));
      continue;
    end if;
    if v_row.record_class = 'vacant' and cardinality(v_row.unit_codes) = 0 then
      update public.rental_schedule_import_rows
        set outcome = 'skipped', property_id = v_property_id, outcome_note = 'Vacant entry without a unit identifier'
        where id = v_row.id;
      v_counts := jsonb_set(v_counts, '{rows_skipped}', to_jsonb((v_counts->>'rows_skipped')::int + 1));
      continue;
    end if;

    -- Units: the schedule's own unit codes, or a clearly-labelled staging unit when it has none.
    v_unit_labels := case when cardinality(v_row.unit_codes) > 0 then v_row.unit_codes
                          else array['Unassigned (schedule row ' || v_row.source_row || ')'] end;
    v_unit_ids := '{}';
    v_created_units := '{}';
    foreach v_label in array v_unit_labels loop
      select * into v_unit from public.rental_import_ensure_unit(
        v_imp.org_id, v_property_id, v_label,
        case when cardinality(v_unit_labels) = 1 then v_row.area_m2 else null end  -- combined areas are never split
      );
      v_unit_ids := v_unit_ids || v_unit.unit_id;
      if v_unit.created then
        v_created_units := v_created_units || v_unit.unit_id;
        v_counts := jsonb_set(v_counts, '{units_created}', to_jsonb((v_counts->>'units_created')::int + 1));
      else
        v_counts := jsonb_set(v_counts, '{units_matched}', to_jsonb((v_counts->>'units_matched')::int + 1));
      end if;
    end loop;

    if v_row.record_class = 'vacant' then
      update public.rental_schedule_import_rows
        set outcome = case when cardinality(v_created_units) > 0 then 'created' else 'matched' end,
            property_id = v_property_id, unit_ids = v_unit_ids, created_unit_ids = v_created_units,
            outcome_note = 'Vacant unit; no tenant created and no amount applied'
        where id = v_row.id;
      continue;
    end if;

    -- Conflicts are decided BEFORE any tenant is created, so a conflicting row leaves nothing behind.
    -- An existing current occupancy of these units by a tenant of the SAME name is a match
    -- (idempotent re-import); by anyone else, a conflict. An active lease is always a conflict.
    select o.id, o.tenant_id, t.full_name into v_existing_occ
    from public.unit_occupancy_units ou
    join public.unit_occupancies o on o.id = ou.occupancy_id
    join public.tenants t on t.id = o.tenant_id
    where ou.unit_id = any(v_unit_ids) and ou.released_at is null
    limit 1;
    if v_existing_occ.id is not null then
      if lower(regexp_replace(trim(v_existing_occ.full_name), '\s+', ' ', 'g'))
         = lower(regexp_replace(trim(coalesce(v_row.tenant_name, v_row.raw_name)), '\s+', ' ', 'g')) then
        update public.rental_schedule_import_rows
          set outcome = 'matched', outcome_note = 'Already recorded',
              property_id = v_property_id, unit_ids = v_unit_ids, created_unit_ids = v_created_units,
              tenant_id = v_existing_occ.tenant_id, tenant_created = false, occupancy_id = v_existing_occ.id
          where id = v_row.id;
        v_counts := jsonb_set(v_counts, '{occupancies_matched}', to_jsonb((v_counts->>'occupancies_matched')::int + 1));
      else
        update public.rental_schedule_import_rows
          set outcome = 'conflict', outcome_note = 'Unit already occupied by another tenant; not changed',
              property_id = v_property_id, unit_ids = v_unit_ids, created_unit_ids = v_created_units
          where id = v_row.id;
        v_counts := jsonb_set(v_counts, '{rows_conflict}', to_jsonb((v_counts->>'rows_conflict')::int + 1));
      end if;
      continue;
    end if;
    if exists (select 1 from public.leases where unit_id = any(v_unit_ids) and status = 'active') then
      update public.rental_schedule_import_rows
        set outcome = 'conflict', outcome_note = 'Unit already has an active lease; not changed',
            property_id = v_property_id, unit_ids = v_unit_ids, created_unit_ids = v_created_units
        where id = v_row.id;
      v_counts := jsonb_set(v_counts, '{rows_conflict}', to_jsonb((v_counts->>'rows_conflict')::int + 1));
      continue;
    end if;

    -- Tenant: reuse an existing tenant of the same name ONLY if every link it has is at this same
    -- property (241, F3); a same-name tenant elsewhere is never linked automatically -- a new tenant is
    -- created and flagged as a possible duplicate for someone who can see both to merge.
    v_tenant_created := false;
    v_dup := false;
    select t.id into v_tenant_id from public.tenants t
    where t.org_id = v_imp.org_id
      and lower(regexp_replace(trim(t.full_name), '\s+', ' ', 'g')) = lower(regexp_replace(trim(coalesce(v_row.tenant_name, v_row.raw_name)), '\s+', ' ', 'g'))
      and not exists (select 1 from public.lease_tenants lt join public.leases l on l.id = lt.lease_id
                      join public.units u on u.id = l.unit_id
                      where lt.tenant_id = t.id and u.property_id <> v_property_id)
      and not exists (select 1 from public.unit_occupancies o
                      where o.tenant_id = t.id and o.property_id <> v_property_id
                        and o.status in ('pending_verification', 'occupied'))
    order by t.created_at limit 1;
    if v_tenant_id is null then
      v_dup := exists (select 1 from public.tenants t where t.org_id = v_imp.org_id
        and lower(regexp_replace(trim(t.full_name), '\s+', ' ', 'g')) = lower(regexp_replace(trim(coalesce(v_row.tenant_name, v_row.raw_name)), '\s+', ' ', 'g')));
      insert into public.tenants (org_id, full_name, status)
      values (v_imp.org_id, left(coalesce(v_row.tenant_name, v_row.raw_name), 200), 'pending')
      returning id into v_tenant_id;
      v_tenant_created := true;
      v_counts := jsonb_set(v_counts, '{tenants_created}', to_jsonb((v_counts->>'tenants_created')::int + 1));
      if v_dup then
        v_counts := jsonb_set(v_counts, '{possible_duplicates}', to_jsonb(coalesce((v_counts->>'possible_duplicates')::int, 0) + 1));
      end if;
    else
      v_counts := jsonb_set(v_counts, '{tenants_matched}', to_jsonb((v_counts->>'tenants_matched')::int + 1));
    end if;

    v_rent := nullif((v_row.amounts->'basicRent'->>'displayed')::numeric, 0);
    v_deposit := nullif((v_row.amounts->'deposit'->>'displayed')::numeric, 0);
    insert into public.unit_occupancies (
      org_id, property_id, tenant_id, status, lease_paperwork, agreed_rent, rent_vat_percent,
      declared_deposit_held, notes, source, source_reference, import_id
    ) values (
      v_imp.org_id, v_property_id, v_tenant_id, 'pending_verification', 'pending',
      case when v_rent is null then null else round(v_rent, 2) end, v_row.vat_percent,
      case when v_deposit is null or v_deposit < 0 then null else round(v_deposit, 2) end,
      left('Staged from rental schedule "' || coalesce(v_imp.schedule_title, v_imp.file_name) || '" ('
        || to_char(v_imp.period_month, 'YYYY-MM') || '), row ' || v_row.source_row || ': ' || coalesce(v_row.raw_name, '')
        || '. Rent, VAT and deposit are as shown on that historical schedule and are unverified.', 2000),
      'rental_schedule_import', v_row.source_key, v_imp.id
    ) returning id into v_occ_id;
    v_first := true;
    foreach v_uid in array v_unit_ids loop
      insert into public.unit_occupancy_units (occupancy_id, unit_id, org_id, is_primary)
      values (v_occ_id, v_uid, v_imp.org_id, v_first);
      v_first := false;
    end loop;
    v_counts := jsonb_set(v_counts, '{occupancies_created}', to_jsonb((v_counts->>'occupancies_created')::int + 1));

    update public.rental_schedule_import_rows
      set outcome = 'created', property_id = v_property_id, unit_ids = v_unit_ids, created_unit_ids = v_created_units,
          tenant_id = v_tenant_id, tenant_created = v_tenant_created, occupancy_id = v_occ_id,
          outcome_note = case when v_dup
            then 'Occupancy staged for verification. Possible duplicate: a tenant with the same name is recorded at another property; merge them only if it is the same person.'
            else 'Occupancy staged for verification' end
      where id = v_row.id;
  end loop;

  update public.rental_schedule_imports
    set status = 'committed', committed_at = now(), committed_by = auth.uid(), commit_plan = p_plan,
        commit_result = v_counts || jsonb_build_object('created_property_ids', to_jsonb(v_created_properties))
    where id = p_import_id;

  return v_counts || jsonb_build_object('created_property_ids', to_jsonb(v_created_properties));
end;
$$;

create or replace function public.revert_rental_schedule_import(p_import_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_imp public.rental_schedule_imports%rowtype;
  v_occ record;
  v_unit uuid;
  v_tenant uuid;
  v_property uuid;
  v_result jsonb := jsonb_build_object('occupancies_removed', 0, 'occupancies_kept', 0, 'units_removed', 0,
    'units_kept', 0, 'tenants_removed', 0, 'tenants_kept', 0, 'properties_archived', 0, 'properties_kept', 0);
begin
  select * into v_imp from public.rental_schedule_imports where id = p_import_id for update;
  if v_imp.id is null then
    raise exception 'not_found: import not found' using errcode = 'P0002';
  end if;
  if not public.caller_can_import_portfolio(v_imp.org_id) then
    raise exception 'insufficient_permission: only a principal or an all-properties manager can revert an import'
      using errcode = '42501';
  end if;
  if v_imp.status <> 'committed' then
    raise exception 'import_not_committed: only a committed import can be reverted' using errcode = '22023';
  end if;

  for v_occ in select id, status from public.unit_occupancies where import_id = p_import_id for update loop
    -- 241 (F8): an occupancy someone changed after the commit is kept.
    if v_occ.status = 'pending_verification'
       and (select o.updated_at <= v_imp.committed_at from public.unit_occupancies o where o.id = v_occ.id) then
      delete from public.unit_occupancies where id = v_occ.id;
      v_result := jsonb_set(v_result, '{occupancies_removed}', to_jsonb((v_result->>'occupancies_removed')::int + 1));
    else
      v_result := jsonb_set(v_result, '{occupancies_kept}', to_jsonb((v_result->>'occupancies_kept')::int + 1));
    end if;
  end loop;

  for v_unit in select distinct unnest(created_unit_ids) from public.rental_schedule_import_rows where import_id = p_import_id loop
    perform 1 from public.units where id = v_unit for update;
    if not found then
      continue;
    end if;
    if public.row_is_referenced('public.units'::regclass, v_unit)
       or exists (select 1 from public.rental_schedule_import_rows r
                  join public.rental_schedule_imports i on i.id = r.import_id and i.status = 'committed'
                  where r.import_id <> p_import_id and v_unit = any(r.unit_ids)) then
      v_result := jsonb_set(v_result, '{units_kept}', to_jsonb((v_result->>'units_kept')::int + 1));
    else
      delete from public.units where id = v_unit;
      v_result := jsonb_set(v_result, '{units_removed}', to_jsonb((v_result->>'units_removed')::int + 1));
    end if;
  end loop;

  for v_tenant in select distinct tenant_id from public.rental_schedule_import_rows
                  where import_id = p_import_id and tenant_created and tenant_id is not null loop
    perform 1 from public.tenants where id = v_tenant for update;
    if not found then
      continue;
    end if;
    if public.row_is_referenced('public.tenants'::regclass, v_tenant, array['public.rental_schedule_import_rows'::regclass])
       or (select t.updated_at > v_imp.committed_at from public.tenants t where t.id = v_tenant)
       or exists (select 1 from public.rental_schedule_import_rows r
                  join public.rental_schedule_imports i on i.id = r.import_id and i.status = 'committed'
                  where r.import_id <> p_import_id and r.tenant_id = v_tenant) then
      v_result := jsonb_set(v_result, '{tenants_kept}', to_jsonb((v_result->>'tenants_kept')::int + 1));
    else
      delete from public.tenants where id = v_tenant;
      v_result := jsonb_set(v_result, '{tenants_removed}', to_jsonb((v_result->>'tenants_removed')::int + 1));
    end if;
  end loop;

  for v_property in select jsonb_array_elements_text(coalesce(v_imp.commit_result->'created_property_ids', '[]'::jsonb))::uuid loop
    if exists (select 1 from public.units where property_id = v_property and status <> 'archived') then
      v_result := jsonb_set(v_result, '{properties_kept}', to_jsonb((v_result->>'properties_kept')::int + 1));
      continue;
    end if;
    update public.properties set status = 'archived' where id = v_property and status <> 'archived';
    v_result := jsonb_set(v_result, '{properties_archived}', to_jsonb((v_result->>'properties_archived')::int + 1));
  end loop;

  update public.rental_schedule_imports
    set status = 'reverted', reverted_at = now(), reverted_by = auth.uid(), revert_result = v_result
    where id = p_import_id;
  return v_result;
end;
$$;

create or replace function public.generate_rent_schedules_for_lease(
  p_lease_id uuid,
  p_through date default (current_date + interval '1 month')::date
)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_lease public.leases%rowtype;
  v_anchor_date date;
  v_period_count integer;
  v_due_date date;
  v_created integer := 0;
begin
  select * into v_lease from public.leases where id = p_lease_id for update;
  if not found then
    raise exception 'Lease % not found', p_lease_id;
  end if;

  if v_lease.status <> 'active' then
    return 0;
  end if;
  -- 238: an agreement with recurring rent invoicing off gets no schedules, and an unsigned agreement's
  -- secondary unit rows (rent 0) never do.
  if not v_lease.recurring_rent_invoicing
     or (v_lease.agreement_basis = 'unsigned_agreement' and v_lease.rent_amount <= 0) then
    return 0;
  end if;

  v_anchor_date := coalesce(v_lease.rent_tracking_start_date, v_lease.start_date);

  -- 241 (F4): an unsigned agreement continues from the month after its last schedule, or from its
  -- (resume) anchor if that is later -- a paused period is never back-filled.
  if v_lease.agreement_basis = 'unsigned_agreement' then
    select max(due_date) into v_due_date from public.rent_schedules where lease_id = p_lease_id;
    v_due_date := greatest(coalesce((v_due_date + interval '1 month')::date, v_anchor_date), v_anchor_date);
    loop
      exit when v_due_date > p_through;
      exit when v_lease.end_date is not null and v_due_date >= v_lease.end_date;
      insert into public.rent_schedules (org_id, lease_id, due_date, amount, status)
      values (v_lease.org_id, v_lease.id, v_due_date, v_lease.rent_amount, 'pending')
      on conflict (lease_id, due_date) do nothing;
      if found then
        v_created := v_created + 1;
      end if;
      v_due_date := (v_due_date + interval '1 month')::date;
    end loop;
    return v_created;
  end if;

  select count(*) into v_period_count from public.rent_schedules where lease_id = p_lease_id;

  loop
    v_due_date := (v_anchor_date + (v_period_count || ' months')::interval)::date;
    exit when v_due_date > p_through;
    exit when v_lease.end_date is not null and v_due_date >= v_lease.end_date;

    insert into public.rent_schedules (org_id, lease_id, due_date, amount, status)
    values (v_lease.org_id, v_lease.id, v_due_date, v_lease.rent_amount, 'pending')
    on conflict (lease_id, due_date) do nothing;

    if found then
      v_created := v_created + 1;
    end if;

    v_period_count := v_period_count + 1;
  end loop;

  return v_created;
end;
$$;

create or replace function public.set_rental_agreement_rent_invoicing(
  p_lease_id uuid,
  p_from date,
  p_rent_vat_percent numeric default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_lease public.leases%rowtype;
  v_property uuid;
  v_today date := (now() at time zone 'Africa/Johannesburg')::date;
  v_vat numeric;
  v_created integer := 0;
  v_has_schedules boolean;
begin
  if auth.uid() is null then
    raise exception 'insufficient_permission: sign in required' using errcode = '42501';
  end if;
  select * into v_lease from public.leases where id = p_lease_id for update;
  if v_lease.id is null then
    raise exception 'not_found: agreement not found' using errcode = 'P0002';
  end if;
  v_property := public.lease_property_id(p_lease_id);
  if not public.has_org_role(v_lease.org_id, 'agent')
     or not public.has_property_operations_write(v_property)
     or not public.has_property_finance_write(v_property) then
    raise exception 'insufficient_permission: changing rent invoicing needs operations and finance rights on this property'
      using errcode = '42501';
  end if;
  if v_lease.agreement_basis <> 'unsigned_agreement' then
    raise exception 'invalid_field: only a rental agreement recorded without a signed lease uses these settings' using errcode = '22023';
  end if;
  if v_lease.status <> 'active' then
    raise exception 'occupancy_closed: this agreement is not active' using errcode = '22023';
  end if;
  if v_lease.rent_amount_excl_vat <= 0 then
    raise exception 'invalid_field: this agreement row carries no rent (the rent is on the primary unit)' using errcode = '22023';
  end if;

  if p_from is null then
    update public.leases set recurring_rent_invoicing = false where id = p_lease_id;
  else
    if p_rent_vat_percent is not null and (p_rent_vat_percent < 0 or p_rent_vat_percent > 100) then
      raise exception 'invalid_field: VAT must be between 0%% and 100%%' using errcode = '22023';
    end if;
    v_vat := coalesce(p_rent_vat_percent, v_lease.rent_vat_percent);
    if v_vat is null then
      raise exception 'rent_vat_required: say whether VAT applies to the rent before switching on recurring rent invoicing'
        using errcode = '22023';
    end if;
    if p_from < v_lease.start_date then
      raise exception 'invalid_field: recurring rent cannot start before billing starts' using errcode = '22023';
    end if;
    select exists (select 1 from public.rent_schedules where lease_id = p_lease_id) into v_has_schedules;
    -- 241 (F4): resuming never back-fills; the generator continues after the last schedule.
    if p_from < date_trunc('month', v_today)::date then
      raise exception 'rent_tracking_backdated: recurring rent can start this month at the earliest; record earlier amounts through an accounting cutover'
        using errcode = '22023';
    end if;
    update public.leases
      set recurring_rent_invoicing = true,
          rent_tracking_start_date = p_from,
          rent_vat_percent = v_vat,
          rent_amount = round(rent_amount_excl_vat * (100 + v_vat) / 100, 2)
      where id = p_lease_id;
    v_created := public.generate_rent_schedules_for_lease(p_lease_id);
  end if;

  perform public.write_lifecycle_audit_event(
    v_lease.org_id, 'user'::public.audit_actor_type, auth.uid(), 'lease.rent_invoicing_changed', 'leases', p_lease_id,
    jsonb_build_object('recurringRentFrom', p_from, 'rentVatPercent', v_vat));
  return jsonb_build_object('leaseId', p_lease_id, 'recurringRentInvoicing', p_from is not null, 'rentSchedulesCreated', v_created);
end;
$$;

create or replace function public.guard_lease_agreement_fields()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if current_user not in ('anon', 'authenticated') then
    return new;
  end if;
  if tg_op = 'DELETE' then
    if old.agreement_basis = 'unsigned_agreement' then
      raise exception 'insufficient_permission: end a rental agreement instead of deleting it' using errcode = '42501';
    end if;
    return old;
  end if;
  if tg_op = 'INSERT' then
    if new.agreement_basis <> 'standard' or new.paperwork_status is not null or new.billing_authorised_by is not null
       or new.billing_authorised_at is not null or new.source_occupancy_id is not null or new.agreement_group_id is not null
       or new.rent_amount_excl_vat is not null or new.rent_vat_percent is not null or new.paperwork_completed_at is not null
       or new.paperwork_document_id is not null or new.paperwork_note is not null or new.recurring_rent_invoicing is distinct from true then
      raise exception 'insufficient_permission: rental agreements are recorded through the billing set-up, not directly'
        using errcode = '42501';
    end if;
    return new;
  end if;
  if (new.agreement_basis, new.paperwork_status, new.paperwork_completed_at, new.paperwork_completed_by,
      new.paperwork_document_id, new.paperwork_note, new.rent_amount_excl_vat, new.rent_vat_percent,
      new.recurring_rent_invoicing, new.billing_authorised_by, new.billing_authorised_at,
      new.source_occupancy_id, new.agreement_group_id)
     is distinct from
     (old.agreement_basis, old.paperwork_status, old.paperwork_completed_at, old.paperwork_completed_by,
      old.paperwork_document_id, old.paperwork_note, old.rent_amount_excl_vat, old.rent_vat_percent,
      old.recurring_rent_invoicing, old.billing_authorised_by, old.billing_authorised_at,
      old.source_occupancy_id, old.agreement_group_id) then
    raise exception 'insufficient_permission: rental agreement fields change only through the billing set-up'
      using errcode = '42501';
  end if;
  if old.agreement_basis = 'unsigned_agreement'
     and (new.rent_amount is distinct from old.rent_amount or new.start_date is distinct from old.start_date
          or new.rent_tracking_start_date is distinct from old.rent_tracking_start_date
          or new.unit_id is distinct from old.unit_id or new.org_id is distinct from old.org_id
          or (new.status is distinct from old.status and new.status not in ('expired', 'terminated'))) then
    raise exception 'insufficient_permission: change the rent or billing start of a rental agreement through its billing settings'
      using errcode = '42501';
  end if;
  return new;
end;
$$;

drop trigger if exists guard_lease_agreement_fields_trigger on public.leases;
create trigger guard_lease_agreement_fields_trigger
  before insert or update or delete on public.leases
  for each row execute function public.guard_lease_agreement_fields();


create or replace function public.audit_event_property_visible(
  p_entity_type text,
  p_entity_id uuid,
  p_property_id uuid,
  p_before jsonb,
  p_after jsonb
)
returns boolean
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_rec jsonb := coalesce(p_after, p_before, '{}'::jsonb);
  v_property uuid := p_property_id;
  v_unit uuid;
  v_lease uuid;
  v_invoice uuid;
  v_tenant uuid;
begin
  if p_entity_type = 'tenants' then
    if p_entity_id is null or not exists (
      select 1 from public.tenants t where t.id = p_entity_id
        and t.org_id in (select m.org_id from public.organization_members m where m.user_id = auth.uid() and m.status = 'active')) then
      return false; -- a removed tenant's history: members with access to every property only
    end if;
    return public.has_tenant_property_access(p_entity_id, 'read_only');
  end if;

  if v_property is null then
    v_property := public.try_uuid(v_rec->>'property_id');
  end if;
  if v_property is null and p_entity_type = 'properties' then
    v_property := p_entity_id;
  end if;
  if v_property is null then
    v_unit := coalesce(public.try_uuid(v_rec->>'unit_id'), case when p_entity_type = 'units' then p_entity_id end);
    if v_unit is not null then
      select property_id into v_property from public.units where id = v_unit;
      if v_property is null then
        return false; -- names a unit that no longer exists
      end if;
    end if;
  end if;
  if v_property is null then
    v_lease := coalesce(public.try_uuid(v_rec->>'lease_id'), case when p_entity_type = 'leases' then p_entity_id end);
    if v_lease is not null then
      v_property := public.lease_property_id(v_lease);
      if v_property is null then
        return false;
      end if;
    end if;
  end if;
  if v_property is null then
    v_invoice := coalesce(public.try_uuid(v_rec->>'invoice_id'), case when p_entity_type = 'invoices' then p_entity_id end);
    if v_invoice is not null then
      select public.lease_property_id(i.lease_id) into v_property from public.invoices i where i.id = v_invoice;
      if v_property is null then
        return false;
      end if;
    end if;
  end if;
  if v_property is not null then
    return public.has_property_access(v_property, 'read_only');
  end if;

  v_tenant := public.try_uuid(v_rec->>'tenant_id');
  if v_tenant is not null then
    if not exists (select 1 from public.tenants t where t.id = v_tenant
        and t.org_id in (select m.org_id from public.organization_members m where m.user_id = auth.uid() and m.status = 'active')) then
      return false;
    end if;
    return public.has_tenant_property_access(v_tenant, 'read_only');
  end if;
  return true; -- belongs to no property (organisation-level record)
end;
$$;

-- P2: linking a tenant to a lease needs operations access to the lease AND sight of the tenant.
drop policy if exists lease_tenants_write_agent_plus on public.lease_tenants;
create policy lease_tenants_write_agent_plus on public.lease_tenants
  for all
  using (exists (select 1 from public.leases l
                 where l.id = lease_tenants.lease_id and public.has_org_role(l.org_id, 'agent')
                   and public.has_property_operations_write(public.lease_property_id(l.id))))
  with check (exists (select 1 from public.leases l
                      where l.id = lease_tenants.lease_id and public.has_org_role(l.org_id, 'agent')
                        and public.has_property_operations_write(public.lease_property_id(l.id)))
              and public.has_tenant_property_access(lease_tenants.tenant_id, 'read_only'));

-- F3: a pending occupancy is visible only to those who can also see its tenant.
drop policy if exists unit_occupancies_select on public.unit_occupancies;
create policy unit_occupancies_select on public.unit_occupancies
  for select
  using (public.has_org_role(org_id, 'viewer')
         and property_id in (select public.caller_accessible_property_ids('read_only'::public.property_role))
         and (status <> 'pending_verification' or public.has_tenant_property_access(tenant_id, 'read_only')));

-- P3: rent schedules are created, re-dated and re-priced only by the database functions (generator,
-- import of applications, invoicing); the table API may not insert, delete or change those fields.
create or replace function public.guard_rent_schedule_writes()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if current_user not in ('anon', 'authenticated') then
    return coalesce(new, old);
  end if;
  if tg_op in ('INSERT', 'DELETE') then
    raise exception 'insufficient_permission: rent schedules come from the lease and cannot be added or removed directly'
      using errcode = '42501';
  end if;
  if (new.lease_id, new.org_id, new.due_date, new.amount) is distinct from (old.lease_id, old.org_id, old.due_date, old.amount) then
    raise exception 'insufficient_permission: a rent schedule''s lease, date and amount cannot be changed directly'
      using errcode = '42501';
  end if;
  return new;
end;
$$;
revoke all on function public.guard_rent_schedule_writes() from public, anon, authenticated;
drop trigger if exists guard_rent_schedule_writes_trigger on public.rent_schedules;
create trigger guard_rent_schedule_writes_trigger
  before insert or update or delete on public.rent_schedules
  for each row execute function public.guard_rent_schedule_writes();
