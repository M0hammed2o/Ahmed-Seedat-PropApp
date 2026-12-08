'use client';

import { useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import type { AdminRole } from '@propvault/types';
import { Button } from '@/components/ui/Button';

interface Plan {
  id: string;
  code: string;
  name: string;
  isActive?: boolean;
}

interface Arrangement {
  id: string;
  kind: 'approved_trial' | 'offline_billing';
  planId: string;
  approvalReference: string;
  notes: string | null;
  startsOn: string;
  endsOn: string;
  approvedAt: string;
  current: boolean;
}

const KIND_LABEL: Record<Arrangement['kind'], string> = {
  approved_trial: 'Approved trial',
  offline_billing: 'Offline billing (invoice / EFT)',
};

const inputClass =
  'rounded-md border border-light-border bg-transparent px-2 py-1 text-xs text-light-textPrimary dark:border-dark-border dark:text-dark-textPrimary';

// TD-112 (migration 244): records a commercially approved arrangement for an organisation that does not pay
// by card. super_admin only; the database function re-checks the actor, refuses card-billed organisations and
// writes the audit row. Nothing here creates a payment, invoice or card record.
export function CommercialArrangementPanel({
  orgId,
  currentUserRole,
}: {
  orgId: string;
  currentUserRole: AdminRole;
}) {
  const router = useRouter();
  const canApprove = currentUserRole === 'super_admin';
  const [plans, setPlans] = useState<Plan[]>([]);
  const [arrangements, setArrangements] = useState<Arrangement[]>([]);
  const [kind, setKind] = useState<Arrangement['kind']>('approved_trial');
  const [planId, setPlanId] = useState('');
  const [endsOn, setEndsOn] = useState('');
  const [approvalReference, setApprovalReference] = useState('');
  const [notes, setNotes] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const loadArrangements = useCallback(() => {
    fetch(`/api/v1/admin/organizations/${orgId}/commercial-arrangements`)
      .then((r) => r.json())
      .then((body) => setArrangements(body.arrangements ?? []))
      .catch(() => setArrangements([]));
  }, [orgId]);

  useEffect(() => {
    fetch('/api/v1/admin/plans')
      .then((r) => r.json())
      .then((body) => {
        const active = ((body.plans ?? []) as Plan[]).filter((p) => p.isActive !== false);
        setPlans(active);
        setPlanId(active[0]?.id ?? '');
      })
      .catch(() => setPlans([]));
    loadArrangements();
  }, [loadArrangements]);

  async function approve() {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const response = await fetch(`/api/v1/admin/organizations/${orgId}/commercial-arrangements`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind, planId, endsOn, approvalReference, notes: notes || null }),
      });
      const body = await response.json();
      if (!response.ok) {
        setError(body.error?.message ?? 'The arrangement could not be recorded.');
        return;
      }
      setMessage('Arrangement recorded.');
      setApprovalReference('');
      setNotes('');
      loadArrangements();
      router.refresh();
    } catch {
      setError('The arrangement could not be recorded. Check your connection and try again.');
    } finally {
      setBusy(false);
    }
  }

  const planName = (id: string) => plans.find((p) => p.id === id)?.name ?? 'Plan';
  const current = arrangements.find((a) => a.current);

  return (
    <div className="mt-6 rounded-lg border border-light-border p-4 dark:border-dark-border">
      <p className="text-sm font-semibold text-light-textPrimary dark:text-dark-textPrimary">
        Approved offline arrangement
      </p>
      <p className="mt-1 text-xs text-light-textMuted dark:text-dark-textMuted">
        For a customer whose subscription is agreed outside card checkout. Recording one completes
        commercial setup, applies the plan&apos;s limits and ends on the date given. No payment or
        invoice is created.
      </p>

      {current ? (
        <p className="mt-3 text-xs text-light-textPrimary dark:text-dark-textPrimary">
          Current: {KIND_LABEL[current.kind]}, {planName(current.planId)}, {current.startsOn} to{' '}
          {current.endsOn} (reference {current.approvalReference})
        </p>
      ) : (
        <p className="mt-3 text-xs text-light-textMuted dark:text-dark-textMuted">
          No arrangement recorded.
        </p>
      )}

      {error ? (
        <p
          role="alert"
          className="mt-2 text-xs text-light-statusOverdue dark:text-dark-statusOverdue"
        >
          {error}
        </p>
      ) : null}
      {message ? (
        <p
          role="status"
          className="mt-2 text-xs text-light-textSecondary dark:text-dark-textSecondary"
        >
          {message}
        </p>
      ) : null}

      {canApprove ? (
        <div className="mt-3 grid gap-2 sm:grid-cols-2">
          <label className="flex flex-col gap-1 text-xs text-light-textSecondary dark:text-dark-textSecondary">
            Arrangement
            <select
              value={kind}
              onChange={(e) => setKind(e.target.value as Arrangement['kind'])}
              className={inputClass}
            >
              <option value="approved_trial">{KIND_LABEL.approved_trial} (up to 92 days)</option>
              <option value="offline_billing">{KIND_LABEL.offline_billing} (up to 366 days)</option>
            </select>
          </label>
          <label className="flex flex-col gap-1 text-xs text-light-textSecondary dark:text-dark-textSecondary">
            Plan (its limits apply)
            <select
              value={planId}
              onChange={(e) => setPlanId(e.target.value)}
              className={inputClass}
            >
              {plans.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} ({p.code})
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1 text-xs text-light-textSecondary dark:text-dark-textSecondary">
            Last day of access
            <input
              type="date"
              value={endsOn}
              onChange={(e) => setEndsOn(e.target.value)}
              className={inputClass}
            />
          </label>
          <label className="flex flex-col gap-1 text-xs text-light-textSecondary dark:text-dark-textSecondary">
            Commercial approval reference
            <input
              type="text"
              value={approvalReference}
              maxLength={200}
              onChange={(e) => setApprovalReference(e.target.value)}
              className={inputClass}
            />
          </label>
          <label className="flex flex-col gap-1 text-xs text-light-textSecondary dark:text-dark-textSecondary sm:col-span-2">
            Notes (optional)
            <textarea
              value={notes}
              maxLength={2000}
              rows={2}
              onChange={(e) => setNotes(e.target.value)}
              className={inputClass}
            />
          </label>
          <div className="sm:col-span-2">
            <Button
              size="sm"
              disabled={busy || !planId || !endsOn || approvalReference.trim().length < 3}
              onClick={approve}
            >
              {busy ? 'Recording…' : 'Record approved arrangement'}
            </Button>
          </div>
        </div>
      ) : (
        <p className="mt-2 text-xs text-light-textMuted dark:text-dark-textMuted">
          Only super_admin can record an arrangement.
        </p>
      )}

      {arrangements.length > 1 ? (
        <ul className="mt-3 space-y-1 text-xs text-light-textMuted dark:text-dark-textMuted">
          {arrangements
            .filter((a) => !a.current)
            .map((a) => (
              <li key={a.id}>
                Superseded: {KIND_LABEL[a.kind]}, {a.startsOn} to {a.endsOn} ({a.approvalReference})
              </li>
            ))}
        </ul>
      ) : null}
    </div>
  );
}
