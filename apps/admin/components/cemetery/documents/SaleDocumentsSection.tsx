import { Panel } from '@/components/ui/Panel';
import { getServerSupabaseClient } from '@/lib/supabase/server';
import { formatDate } from '@/lib/cemetery/terms';
import { CEMETERY_DOC_TYPE_LABEL } from '@/lib/cemetery/documents';
import {
  DocumentUploadForm,
  IssueRightsDocument,
  PaymentEvidenceForm,
  RevokeRightsDocument,
  VerifyDocument,
} from '@/components/cemetery/documents/DocumentForms';

// Server section for the sale page: uploaded documents (with verification) and issued burial-rights documents.

type DocRow = {
  id: string;
  doc_type: keyof typeof CEMETERY_DOC_TYPE_LABEL;
  title: string;
  version: number;
  superseded: boolean;
  verification_status: 'unverified' | 'verified' | 'rejected';
  verification_note: string | null;
  uploaded_by: string | null;
  created_at: string;
};
type RightsRow = {
  id: string;
  kind: 'provisional' | 'final';
  number: string;
  status: string;
  issued_at: string;
};

export async function SaleDocumentsSection({
  saleId,
  holderId,
  canManage,
  canRecordPayments,
  userId,
  active,
}: {
  saleId: string;
  holderId: string;
  canManage: boolean;
  canRecordPayments: boolean;
  userId: string | null;
  active: boolean;
}) {
  const supabase = await getServerSupabaseClient();
  const [{ data: docs }, { data: rights }, blockers] = await Promise.all([
    supabase
      .from('cemetery_documents')
      .select(
        'id, doc_type, title, version, superseded, verification_status, verification_note, uploaded_by, created_at',
      )
      .or(`sale_id.eq.${saleId},purchaser_id.eq.${holderId}`)
      .order('created_at', { ascending: false }),
    supabase
      .from('cemetery_rights_documents')
      .select('id, kind, number, status, issued_at')
      .eq('sale_id', saleId)
      .order('issued_at', { ascending: false }),
    supabase.rpc('cemetery_final_document_blockers', { p_sale_id: saleId }),
  ]);
  const docList = (docs ?? []) as DocRow[];
  const { data: salePayments } = await supabase
    .from('cemetery_payments')
    .select(
      'id, receipt_number, amount, paid_on, is_demo, cemetery_payment_evidence(evidence_type, evidence_ref)',
    )
    .eq('sale_id', saleId)
    .order('receipt_number');
  type PayRow = {
    id: string;
    receipt_number: string;
    amount: number;
    paid_on: string;
    is_demo: boolean;
    cemetery_payment_evidence: { evidence_type: string; evidence_ref: string } | null;
  };
  const payList = (salePayments ?? []) as unknown as PayRow[];

  return (
    <>
      <Panel title="Documents" className="print:hidden">
        {docList.length === 0 ? (
          <p className="text-sm text-muted-foreground">No documents uploaded.</p>
        ) : (
          <ul className="divide-y divide-border text-sm">
            {docList.map((d) => (
              <li key={d.id} className={`space-y-1 py-2 ${d.superseded ? 'opacity-50' : ''}`}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <a
                    href={`/api/v1/cemetery/documents/${d.id}`}
                    target="_blank"
                    rel="noreferrer"
                    className="font-medium text-primary hover:underline"
                  >
                    {d.title}
                  </a>
                  <span className="text-xs text-muted-foreground">
                    {CEMETERY_DOC_TYPE_LABEL[d.doc_type]} · v{d.version} ·{' '}
                    {formatDate(d.created_at.slice(0, 10))} ·{' '}
                    <span
                      className={
                        d.verification_status === 'verified'
                          ? 'text-success'
                          : d.verification_status === 'rejected'
                            ? 'text-destructive'
                            : ''
                      }
                    >
                      {d.verification_status}
                    </span>
                    {d.superseded ? ' · replaced' : ''}
                  </span>
                </div>
                {d.verification_note ? (
                  <p className="text-xs text-muted-foreground">{d.verification_note}</p>
                ) : null}
                {canManage &&
                !d.superseded &&
                d.verification_status === 'unverified' &&
                d.uploaded_by !== userId ? (
                  <VerifyDocument documentId={d.id} />
                ) : null}
                {canManage &&
                !d.superseded &&
                d.verification_status === 'unverified' &&
                d.uploaded_by === userId ? (
                  <p className="text-[11px] text-muted-foreground">
                    Another manager must verify this upload.
                  </p>
                ) : null}
              </li>
            ))}
          </ul>
        )}
        {canManage || canRecordPayments ? (
          <div className="mt-4 border-t border-border pt-4">
            <DocumentUploadForm
              saleId={saleId}
              replaceable={docList
                .filter((d) => !d.superseded)
                .map((d) => ({ id: d.id, label: `${d.title} (v${d.version})` }))}
              managerTypes={canManage}
            />
          </div>
        ) : null}
      </Panel>
      <Panel
        title="Payment evidence"
        description="Only payments with evidence count toward the fully-paid rule for final documents."
        className="print:hidden"
      >
        {payList.length === 0 ? (
          <p className="text-sm text-muted-foreground">No payments recorded.</p>
        ) : (
          <ul className="divide-y divide-border text-sm">
            {payList.map((p) => (
              <li key={p.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                <span>
                  {p.receipt_number} · {formatDate(p.paid_on)} · R{Number(p.amount).toFixed(2)}
                  {p.is_demo ? ' · demonstration' : ''}
                </span>
                {p.cemetery_payment_evidence ? (
                  <span className="text-xs text-success">
                    {p.cemetery_payment_evidence.evidence_type.replace(/_/g, ' ')}:{' '}
                    {p.cemetery_payment_evidence.evidence_ref}
                  </span>
                ) : canRecordPayments && !p.is_demo ? (
                  <PaymentEvidenceForm paymentId={p.id} />
                ) : (
                  <span className="text-xs text-muted-foreground">no evidence</span>
                )}
              </li>
            ))}
          </ul>
        )}
      </Panel>
      <Panel title="Burial-rights documents" className="print:hidden">
        {((rights ?? []) as RightsRow[]).length === 0 ? (
          <p className="text-sm text-muted-foreground">None issued.</p>
        ) : (
          <ul className="divide-y divide-border text-sm">
            {((rights ?? []) as RightsRow[]).map((r) => (
              <li key={r.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                <a
                  href={`/api/v1/cemetery/rights-documents/${r.id}`}
                  target="_blank"
                  rel="noreferrer"
                  className="font-medium text-primary hover:underline"
                >
                  {r.number} · {r.kind}
                </a>
                <span className="flex items-center gap-3 text-xs text-muted-foreground">
                  {formatDate(r.issued_at.slice(0, 10))} · {r.status}
                  {canManage && r.status === 'issued' ? (
                    <RevokeRightsDocument documentId={r.id} />
                  ) : null}
                </span>
              </li>
            ))}
          </ul>
        )}
        {canManage && active ? (
          <div className="mt-4 border-t border-border pt-4">
            <IssueRightsDocument
              saleId={saleId}
              finalBlockers={(blockers.data as string[] | null) ?? []}
            />
          </div>
        ) : null}
      </Panel>
    </>
  );
}
