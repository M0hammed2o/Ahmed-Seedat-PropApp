'use client';

import { useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/Button';
import { ErrorBox, Field, inputClass, sendJson } from '@/components/cemetery/formBits';
import {
  CEMETERY_DOC_TYPES,
  CEMETERY_DOC_TYPE_LABEL,
  RIGHTS_DOC_REQUIREMENTS,
  TEMPLATE_PLACEHOLDERS,
} from '@/lib/cemetery/documents';

// Client forms for cemetery documents (migration 195). Uploads are scanned server-side before storage.

/** Upload a document linked to a sale / holder (and optionally replacing an earlier version). */
export function DocumentUploadForm({
  saleId,
  purchaserId,
  replaceable,
  managerTypes,
}: {
  saleId?: string;
  purchaserId?: string;
  replaceable: { id: string; label: string }[];
  managerTypes: boolean;
}) {
  const router = useRouter();
  const types = managerTypes ? CEMETERY_DOC_TYPES : (['proof_of_payment'] as const);
  const [docType, setDocType] = useState<string>(types[0]);
  const [title, setTitle] = useState('');
  const [supersedesId, setSupersedesId] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!file) return setError('Choose a file.');
    setError(null);
    setBusy(true);
    const form = new FormData();
    form.set('file', file);
    form.set('docType', docType);
    form.set(
      'title',
      title || CEMETERY_DOC_TYPE_LABEL[docType as keyof typeof CEMETERY_DOC_TYPE_LABEL],
    );
    if (saleId) form.set('saleId', saleId);
    if (purchaserId) form.set('purchaserId', purchaserId);
    if (supersedesId) form.set('supersedesId', supersedesId);
    try {
      const res = await fetch('/api/v1/cemetery/documents', { method: 'POST', body: form });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) setError(json.error?.message ?? 'Upload failed.');
      else {
        setTitle('');
        setFile(null);
        setSupersedesId('');
        (e.target as HTMLFormElement).reset();
        router.refresh();
      }
    } catch {
      setError('Upload failed. Check your connection and try again.');
    }
    setBusy(false);
  }

  return (
    <form onSubmit={submit} className="space-y-3">
      <ErrorBox message={error} />
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Type">
          <select
            value={docType}
            onChange={(e) => setDocType(e.target.value)}
            className={inputClass}
          >
            {types.map((t) => (
              <option key={t} value={t}>
                {CEMETERY_DOC_TYPE_LABEL[t]}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Title (optional)">
          <input value={title} onChange={(e) => setTitle(e.target.value)} className={inputClass} />
        </Field>
        <Field label="File (PDF, JPEG, PNG or HEIC; up to 10 MB)">
          <input
            type="file"
            required
            accept="application/pdf,image/jpeg,image/png,image/heic"
            onChange={(e) => setFile(e.target.files?.[0] ?? null)}
            className={inputClass}
          />
        </Field>
        {replaceable.length ? (
          <Field label="Replaces (new version of)">
            <select
              value={supersedesId}
              onChange={(e) => setSupersedesId(e.target.value)}
              className={inputClass}
            >
              <option value="">Nothing — a new document</option>
              {replaceable.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.label}
                </option>
              ))}
            </select>
          </Field>
        ) : null}
      </div>
      <Button type="submit" size="sm" disabled={busy}>
        {busy ? 'Scanning and uploading…' : 'Upload'}
      </Button>
    </form>
  );
}

/** Verify / reject an uploaded document. */
export function VerifyDocument({ documentId }: { documentId: string }) {
  const router = useRouter();
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  async function decide(verified: boolean) {
    setError(null);
    setBusy(true);
    const r = await sendJson(`/api/v1/cemetery/documents/${documentId}/verify`, 'POST', {
      verified,
      note: note || null,
    });
    setBusy(false);
    if (!r.ok) return setError(r.message);
    router.refresh();
  }
  return (
    <div className="flex flex-wrap items-end gap-2">
      <ErrorBox message={error} />
      <input
        placeholder="Note (required to reject)"
        value={note}
        onChange={(e) => setNote(e.target.value)}
        className="rounded border border-border bg-transparent px-2 py-1 text-xs"
      />
      <Button size="sm" disabled={busy} onClick={() => decide(true)}>
        Verify
      </Button>
      <Button size="sm" variant="secondary" disabled={busy} onClick={() => decide(false)}>
        Reject
      </Button>
    </div>
  );
}

/** Issue provisional / final rights documents for a sale. */
export function IssueRightsDocument({
  saleId,
  finalBlockers,
}: {
  saleId: string;
  finalBlockers: string[];
}) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  async function issue(kind: 'provisional' | 'final') {
    setError(null);
    setToken(null);
    setBusy(true);
    const r = await sendJson<{ document: { verification_token: string } }>(
      `/api/v1/cemetery/sales/${saleId}/rights-documents`,
      'POST',
      { kind },
    );
    setBusy(false);
    if (!r.ok || !r.data) return setError(r.message);
    setToken(r.data.document.verification_token);
    router.refresh();
  }
  return (
    <div className="space-y-2">
      <ErrorBox message={error} />
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="secondary" disabled={busy} onClick={() => issue('provisional')}>
          Issue provisional document
        </Button>
        <Button
          size="sm"
          disabled={busy || finalBlockers.length > 0}
          onClick={() => issue('final')}
        >
          Issue final document
        </Button>
      </div>
      {finalBlockers.length ? (
        <ul className="list-disc pl-5 text-xs text-muted-foreground">
          {finalBlockers.map((b) => (
            <li key={b}>{b}</li>
          ))}
        </ul>
      ) : null}
      {token ? (
        <p className="text-xs">
          Verification code (shown once; print it on the document or keep it safe):{' '}
          <span className="font-mono">{token}</span>
        </p>
      ) : null}
    </div>
  );
}

export function RevokeRightsDocument({ documentId }: { documentId: string }) {
  const router = useRouter();
  const [reason, setReason] = useState('');
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!open)
    return (
      <button
        type="button"
        className="text-xs text-destructive hover:underline"
        onClick={() => setOpen(true)}
      >
        Revoke
      </button>
    );
  return (
    <form
      onSubmit={async (e) => {
        e.preventDefault();
        const r = await sendJson(`/api/v1/cemetery/rights-documents/${documentId}`, 'POST', {
          reason,
        });
        if (!r.ok) return setError(r.message);
        router.refresh();
      }}
      className="flex flex-wrap items-end gap-2"
    >
      <ErrorBox message={error} />
      <input
        required
        placeholder="Reason"
        value={reason}
        onChange={(e) => setReason(e.target.value)}
        className="rounded border border-border bg-transparent px-2 py-1 text-xs"
      />
      <Button type="submit" size="sm" variant="destructive">
        Revoke
      </Button>
    </form>
  );
}

/** Draft a template version. */
export function TemplateForm() {
  const router = useRouter();
  const [kind, setKind] = useState<'provisional_rights' | 'final_rights'>('provisional_rights');
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [error, setError] = useState<string | null>(null);
  return (
    <form
      onSubmit={async (e) => {
        e.preventDefault();
        setError(null);
        const r = await sendJson('/api/v1/cemetery/document-templates', 'POST', {
          kind,
          title,
          body,
        });
        if (!r.ok) return setError(r.message);
        setTitle('');
        setBody('');
        router.refresh();
      }}
      className="space-y-3"
    >
      <ErrorBox message={error} />
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Document">
          <select
            value={kind}
            onChange={(e) => setKind(e.target.value as 'provisional_rights' | 'final_rights')}
            className={inputClass}
          >
            <option value="provisional_rights">Provisional burial-rights document</option>
            <option value="final_rights">Final burial-rights document</option>
          </select>
        </Field>
        <Field label="Title printed on the document" hint="Use your attorney's wording">
          <input
            required
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            className={inputClass}
          />
        </Field>
      </div>
      <Field
        label="Wording"
        hint={`Placeholders: ${TEMPLATE_PLACEHOLDERS.map((p) => `{{${p}}}`).join(' ')}`}
      >
        <textarea
          required
          rows={8}
          value={body}
          onChange={(e) => setBody(e.target.value)}
          className={inputClass}
        />
      </Field>
      <Button type="submit" size="sm">
        Save draft
      </Button>
    </form>
  );
}

export function ApproveTemplate({ templateId }: { templateId: string }) {
  const router = useRouter();
  const [ref, setRef] = useState('');
  const [error, setError] = useState<string | null>(null);
  return (
    <form
      onSubmit={async (e) => {
        e.preventDefault();
        setError(null);
        const r = await sendJson(`/api/v1/cemetery/document-templates/${templateId}`, 'POST', {
          approvalReference: ref,
        });
        if (!r.ok) return setError(r.message);
        router.refresh();
      }}
      className="flex flex-wrap items-end gap-2"
    >
      <ErrorBox message={error} />
      <Field label="Approved by (reference)" hint="e.g. attorney letter reference and date">
        <input
          required
          value={ref}
          onChange={(e) => setRef(e.target.value)}
          className={inputClass}
        />
      </Field>
      <Button type="submit" size="sm">
        Approve wording
      </Button>
    </form>
  );
}

export function RightsRulesForm({
  initial,
}: {
  initial: {
    fullPayment: boolean;
    documents: string[];
    burial: boolean;
    confirmed: boolean;
    reference: string;
  };
}) {
  const router = useRouter();
  const [fullPayment, setFullPayment] = useState(initial.fullPayment);
  const [documents, setDocuments] = useState<string[]>(initial.documents);
  const [burial, setBurial] = useState(initial.burial);
  const [confirm, setConfirm] = useState(initial.confirmed);
  const [reference, setReference] = useState(initial.reference);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  return (
    <form
      onSubmit={async (e) => {
        e.preventDefault();
        setError(null);
        setSaved(false);
        const r = await sendJson('/api/v1/cemetery/rights-rules', 'PUT', {
          finalRequiresFullPayment: fullPayment,
          finalRequiredDocuments: documents,
          finalRequiresBurial: burial,
          confirm,
          rulesReference: reference || null,
        });
        if (!r.ok) return setError(r.message);
        setSaved(true);
        router.refresh();
      }}
      className="space-y-3 text-sm"
    >
      <ErrorBox message={error} />
      <label className="flex items-center gap-2">
        <input
          type="checkbox"
          checked={fullPayment}
          onChange={(e) => setFullPayment(e.target.checked)}
        />
        Final document only when the grave is fully paid
      </label>
      <fieldset>
        <legend className="text-xs text-muted-foreground">Verified documents required first</legend>
        <div className="mt-1 flex flex-wrap gap-3">
          {RIGHTS_DOC_REQUIREMENTS.map((d) => (
            <label key={d} className="flex items-center gap-1">
              <input
                type="checkbox"
                checked={documents.includes(d)}
                onChange={(e) =>
                  setDocuments((s) => (e.target.checked ? [...s, d] : s.filter((x) => x !== d)))
                }
              />
              {CEMETERY_DOC_TYPE_LABEL[d]}
            </label>
          ))}
        </div>
      </fieldset>
      <label className="flex items-center gap-2">
        <input type="checkbox" checked={burial} onChange={(e) => setBurial(e.target.checked)} />
        Final document only after a burial is recorded
      </label>
      <Field label="Where these rules come from" hint="e.g. by-law, attorney advice reference">
        <input
          value={reference}
          onChange={(e) => setReference(e.target.value)}
          className={inputClass}
        />
      </Field>
      <label className="flex items-center gap-2">
        <input type="checkbox" checked={confirm} onChange={(e) => setConfirm(e.target.checked)} />
        These are our confirmed rules (final documents can be issued once they are met)
      </label>
      <div className="flex items-center gap-3">
        <Button type="submit" size="sm">
          Save rules
        </Button>
        {saved ? <span className="text-xs text-muted-foreground">Saved.</span> : null}
      </div>
    </form>
  );
}

/** Attach evidence to a recorded grave-sale payment (counts toward the final-document payment rule). */
export function PaymentEvidenceForm({ paymentId }: { paymentId: string }) {
  const router = useRouter();
  const [type, setType] = useState('card_slip');
  const [ref, setRef] = useState('');
  const [error, setError] = useState<string | null>(null);
  return (
    <form
      onSubmit={async (e) => {
        e.preventDefault();
        setError(null);
        const r = await sendJson(`/api/v1/cemetery/sale-payments/${paymentId}/evidence`, 'POST', {
          evidenceType: type,
          evidenceRef: ref,
        });
        if (!r.ok) return setError(r.message);
        router.refresh();
      }}
      className="flex flex-wrap items-end gap-2"
    >
      <ErrorBox message={error} />
      <select
        value={type}
        onChange={(e) => setType(e.target.value)}
        className="rounded border border-border bg-transparent px-2 py-1 text-xs"
      >
        <option value="card_slip">Card slip</option>
        <option value="cash_receipt">Cash receipt</option>
        <option value="provider_reference">Payment provider reference</option>
        <option value="proof_of_payment">Proof of payment (document title)</option>
        <option value="bank_statement_line">Bank statement line (date and reference)</option>
      </select>
      <input
        required
        placeholder="Reference"
        value={ref}
        onChange={(e) => setRef(e.target.value)}
        className="rounded border border-border bg-transparent px-2 py-1 text-xs"
      />
      <Button type="submit" size="sm" variant="secondary">
        Attach evidence
      </Button>
    </form>
  );
}
