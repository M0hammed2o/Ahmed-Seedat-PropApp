'use client';

import { useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import type { DocumentType } from '@propvault/types';
import { DOCUMENT_TYPES } from '@propvault/types';
import { Button } from '@/components/ui/Button';
import { PageHeader } from '@/components/ui/PageHeader';
import { Panel } from '@/components/ui/Panel';

interface LockedContext {
  propertyId: string;
  propertyNickname: string;
  maintenanceTicketId: string;
  maintenanceTicketSummary: string;
  unitId: string | null;
}

/** Overnight V1 completion pass (WORKLOG.md this date), Part A gap 3: set when arriving from a
 * tenant's "+ Upload document" link. Unlike lockedContext (maintenance), a tenant may not have an
 * active lease yet -- propertyId is only present when one could be inferred from that tenant's
 * current tenancy, so the property field still falls back to the ordinary picker when absent
 * rather than being forced to lock. tenantId is always sent regardless, tagging the document to
 * this tenant (documents.tenant_id, migration 20260101000085) independent of lease/property. */
interface TenantContext {
  tenantId: string;
  tenantName: string;
  propertyId?: string;
  propertyNickname?: string;
  unitId?: string;
}

interface DocumentUploadFormProps {
  orgId: string;
  properties: { id: string; nickname: string }[];
  categories: { id: string; label: string }[];
  leases: { id: string; label: string }[];
  /** Security + maintenance workflow pass (WORKLOG.md this date): set when arriving from a
   * maintenance ticket's "Upload document" link -- property/unit/maintenance-ticket association
   * is already known there, so those fields become fixed context instead of pickers the staff
   * member has to fill in by hand (task brief: "do not require the staff member to manually
   * select information the system already knows"). Category still defaults, not locks, to
   * Maintenance -- a ticket's documents aren't always exactly that category (e.g. a compliance
   * certificate triggered by the same repair). */
  lockedContext?: LockedContext;
  tenantContext?: TenantContext;
}

export function DocumentUploadForm({
  orgId,
  properties,
  categories,
  leases,
  lockedContext,
  tenantContext,
}: DocumentUploadFormProps) {
  const router = useRouter();
  const [propertyId, setPropertyId] = useState(
    lockedContext?.propertyId ?? tenantContext?.propertyId ?? properties[0]?.id ?? '',
  );
  const [categoryId, setCategoryId] = useState(categories[0]?.id ?? '');
  const [documentType, setDocumentType] = useState<DocumentType>('supporting_document');
  const [leaseId, setLeaseId] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string[]>>({});
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!file) {
      setError('Choose a file to upload.');
      return;
    }
    setSubmitting(true);
    setError(null);
    setFieldErrors({});
    try {
      const form = new FormData();
      form.set('file', file);
      form.set('orgId', orgId);
      form.set('propertyId', propertyId);
      form.set('categoryId', categoryId);
      form.set('documentType', documentType);
      if (leaseId) form.set('leaseId', leaseId);
      if (lockedContext) {
        form.set('maintenanceTicketId', lockedContext.maintenanceTicketId);
        if (lockedContext.unitId) form.set('unitId', lockedContext.unitId);
      }
      if (tenantContext) {
        form.set('tenantId', tenantContext.tenantId);
        if (tenantContext.unitId) form.set('unitId', tenantContext.unitId);
      }

      const response = await fetch('/api/v1/documents', { method: 'POST', body: form });
      const body = await response.json();
      if (!response.ok) {
        setFieldErrors(body.error?.field_errors ?? {});
        setError(body.error?.message ?? 'Failed to upload document.');
        return;
      }
      router.push(`/documents/${body.document.id}`);
      router.refresh();
    } catch {
      setError('Failed to upload document — check your connection and try again.');
    } finally {
      setSubmitting(false);
    }
  }

  if (properties.length === 0 && !lockedContext && !tenantContext?.propertyId) {
    return (
      <div className="space-y-6 animate-rise">
        <PageHeader title="Upload document" />
        <p className="text-sm text-light-textSecondary dark:text-dark-textSecondary">
          Add a property first — documents must be linked to one.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-6 animate-rise">
      <PageHeader title="Upload document" />

      <Panel className="max-w-xl">
        <form onSubmit={handleSubmit} className="space-y-4">
          {error ? (
            <p className="rounded-md border border-light-danger bg-light-danger/10 px-3 py-2 text-xs text-light-danger dark:border-dark-danger dark:bg-dark-danger/10 dark:text-dark-danger">
              {error}
            </p>
          ) : null}

          {lockedContext ? (
            <p className="rounded-md border border-light-border bg-light-surface px-3 py-2 text-xs text-light-textSecondary dark:border-dark-border dark:bg-dark-surface dark:text-dark-textSecondary">
              Maintenance: {lockedContext.maintenanceTicketSummary} —{' '}
              {lockedContext.propertyNickname}
            </p>
          ) : null}

          {tenantContext ? (
            <p className="rounded-md border border-light-border bg-light-surface px-3 py-2 text-xs text-light-textSecondary dark:border-dark-border dark:bg-dark-surface dark:text-dark-textSecondary">
              Tenant: {tenantContext.tenantName}
              {tenantContext.propertyNickname ? ` — ${tenantContext.propertyNickname}` : ''}
            </p>
          ) : null}

          <label className="block text-xs">
            <span className="text-light-textMuted dark:text-dark-textMuted">
              File (PDF, JPEG, PNG, or HEIC, up to 10 MB)
            </span>
            <input
              required
              type="file"
              accept="application/pdf,image/jpeg,image/png,image/heic"
              onChange={(e) => setFile(e.target.files?.[0] ?? null)}
              className="mt-1 block w-full text-sm text-light-textPrimary dark:text-dark-textPrimary"
            />
            {fieldErrors.file?.length ? (
              <p className="mt-1 text-xs text-light-statusOverdue dark:text-dark-statusOverdue">
                {fieldErrors.file[0]}
              </p>
            ) : null}
          </label>

          {lockedContext || tenantContext?.propertyId ? (
            <p className="block text-xs">
              <span className="text-light-textMuted dark:text-dark-textMuted">Property</span>
              <span className="mt-1 block text-sm text-light-textPrimary dark:text-dark-textPrimary">
                {lockedContext?.propertyNickname ?? tenantContext?.propertyNickname}
              </span>
            </p>
          ) : (
            <label className="block text-xs">
              <span className="text-light-textMuted dark:text-dark-textMuted">Property</span>
              <select
                value={propertyId}
                onChange={(e) => setPropertyId(e.target.value)}
                className={inputClass}
              >
                {properties.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.nickname}
                  </option>
                ))}
              </select>
            </label>
          )}

          <label className="block text-xs">
            <span className="text-light-textMuted dark:text-dark-textMuted">Document type</span>
            <select
              value={documentType}
              onChange={(e) => setDocumentType(e.target.value as DocumentType)}
              className={inputClass}
            >
              {DOCUMENT_TYPES.map((t) => (
                <option key={t} value={t}>
                  {t.replace('_', ' ')}
                </option>
              ))}
            </select>
          </label>

          <label className="block text-xs">
            <span className="text-light-textMuted dark:text-dark-textMuted">Category</span>
            <select
              value={categoryId}
              onChange={(e) => setCategoryId(e.target.value)}
              className={inputClass}
            >
              {categories.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.label}
                </option>
              ))}
            </select>
          </label>

          {leases.length > 0 ? (
            <label className="block text-xs">
              <span className="text-light-textMuted dark:text-dark-textMuted">
                Tag to a lease (makes this document visible to that tenant) — optional
              </span>
              <select
                value={leaseId}
                onChange={(e) => setLeaseId(e.target.value)}
                className={inputClass}
              >
                <option value="">Not tenant-visible</option>
                {leases.map((l) => (
                  <option key={l.id} value={l.id}>
                    {l.label}
                  </option>
                ))}
              </select>
            </label>
          ) : null}

          <div className="flex gap-2 pt-2">
            <Button type="submit" variant="primary" disabled={submitting}>
              {submitting ? 'Uploading…' : 'Upload document'}
            </Button>
            <Button type="button" onClick={() => router.push('/documents')}>
              Cancel
            </Button>
          </div>
        </form>
      </Panel>
    </div>
  );
}

const inputClass =
  'mt-1 block w-full rounded-md border border-light-border bg-transparent px-3 py-2 text-sm text-light-textPrimary dark:border-dark-border dark:text-dark-textPrimary';
