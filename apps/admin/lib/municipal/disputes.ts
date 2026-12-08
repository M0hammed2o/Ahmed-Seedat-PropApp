import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import { loadAccountRef } from './access';
import { buildDisputeDraft, type DraftFinding } from './dispute';
import { centsToDecimal, randToCentsExact } from './engine';

/**
 * Prepare a DRAFT dispute from findings of one account, through the CALLER's client (RLS decides
 * whether they may write it). Callers check write access first (loadAccountRef reads the full
 * account number with the service role). Nothing is sent.
 */
export async function createDisputeDraft(
  sb: SupabaseClient,
  accountId: string,
  findingIds: string[],
  userId: string,
): Promise<
  | { ok: true; id: string; subject: string }
  | { ok: false; code: 'finding_not_found' | 'finding_closed' }
> {
  const { data: findings, error } = await sb
    .from('municipal_findings')
    .select(
      'id, title, explanation, classification, certainty, amount, calculation, evidence, status',
    )
    .eq('account_id', accountId)
    .in('id', findingIds);
  if (error) throw new Error(`findings lookup failed: ${error.message}`);
  if (!findings || findings.length !== findingIds.length)
    return { ok: false, code: 'finding_not_found' };
  if (findings.some((f) => ['dismissed', 'cleared'].includes(f.status as string)))
    return { ok: false, code: 'finding_closed' };

  const ref = await loadAccountRef(accountId);
  const stmtIds = [
    ...new Set(
      findings.flatMap((f) => (f.evidence as { statementIds?: string[] })?.statementIds ?? []),
    ),
  ];
  const payIds = [
    ...new Set(
      findings.flatMap((f) => (f.evidence as { paymentIds?: string[] })?.paymentIds ?? []),
    ),
  ];
  const [{ data: stmts }, { data: pays }, { data: profile }] = await Promise.all([
    stmtIds.length
      ? sb
          .from('municipal_statements')
          .select(
            'id, statement_date, period_start, period_end, document_id, documents(original_file_name)',
          )
          .in('id', stmtIds)
      : Promise.resolve({ data: [] }),
    payIds.length
      ? sb
          .from('municipal_account_payments')
          .select('id, paid_on, amount, reference, proof_document_id')
          .in('id', payIds)
      : Promise.resolve({ data: [] }),
    sb.from('profiles').select('display_name').eq('id', userId).maybeSingle(),
  ]);
  const draft = buildDisputeDraft(
    {
      municipalityName: ref.municipality_name ?? ref.municipality_code,
      accountNumber: ref.account_number,
      accountHolder: ref.account_holder,
      serviceAddress: ref.service_address,
      preparedBy:
        (profile as { display_name?: string | null } | null)?.display_name ?? 'The account holder',
      statements: (
        (stmts ?? []) as unknown as {
          id: string;
          statement_date: string | null;
          period_start: string | null;
          period_end: string | null;
          documents: { original_file_name: string } | null;
        }[]
      ).map((s) => ({
        id: s.id,
        statementDate: s.statement_date,
        periodStart: s.period_start,
        periodEnd: s.period_end,
        documentName: s.documents?.original_file_name ?? null,
      })),
      payments: (
        (pays ?? []) as {
          id: string;
          paid_on: string;
          amount: string;
          reference: string | null;
          proof_document_id: string | null;
        }[]
      ).map((p) => ({
        id: p.id,
        paidOn: p.paid_on,
        amountCents: randToCentsExact(p.amount),
        reference: p.reference,
        hasProof: p.proof_document_id !== null,
      })),
    },
    findings.map((f): DraftFinding => ({
      id: f.id,
      title: f.title,
      explanation: f.explanation,
      classification: f.classification,
      certainty: f.certainty,
      amountCents: f.amount === null ? null : randToCentsExact(String(f.amount)),
      calculation: (f.calculation ?? {}) as Record<string, unknown>,
      evidence: (f.evidence ?? {}) as DraftFinding['evidence'],
    })),
  );
  const { data: dispute, error: insErr } = await sb
    .from('municipal_disputes')
    .insert({
      org_id: ref.org_id,
      property_id: ref.property_id,
      account_id: ref.id,
      finding_ids: findings.map((f) => f.id),
      subject: draft.subject,
      body: draft.body,
      body_sha256: 'pending', // set by the trigger from subject + body
      amount_disputed:
        draft.amountDisputedCents > 0n ? centsToDecimal(draft.amountDisputedCents) : null,
      evidence: { statementIds: stmtIds, paymentIds: payIds },
      created_by: userId,
    })
    .select('id')
    .single();
  if (insErr) throw new Error(`dispute insert failed: ${insErr.message}`);
  return { ok: true, id: dispute.id as string, subject: draft.subject };
}
