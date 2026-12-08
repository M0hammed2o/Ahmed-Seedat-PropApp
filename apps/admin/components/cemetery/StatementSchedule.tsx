'use client';

import { useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/Button';
import { ErrorBox, Field, inputClass, sendJson } from '@/components/cemetery/formBits';
import { CHANNEL_LABEL } from '@/lib/cemetery/statements';

export interface ProposalRow {
  id: string;
  period: string;
  preview: { statements?: number; by_channel?: Record<string, number> };
  status: string;
}

/** Automatic monthly statements (migration 214): the schedule, and the pending run waiting for a manager. */
export function StatementSchedule({
  initial,
  pending,
}: {
  initial: { enabled: boolean; dayOfMonth: number; requireApproval: boolean };
  pending: ProposalRow | null;
}) {
  const router = useRouter();
  const [enabled, setEnabled] = useState(initial.enabled);
  const [day, setDay] = useState(String(initial.dayOfMonth));
  const [requireApproval, setRequireApproval] = useState(initial.requireApproval);
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const r = await sendJson('/api/v1/cemetery/statements/schedule', 'PUT', {
      enabled,
      dayOfMonth: Number(day),
      requireApproval,
    });
    setBusy(false);
    if (!r.ok) return setError(r.message ?? 'Could not save the schedule.');
    setMessage('Schedule saved.');
    router.refresh();
  }

  async function decide(approve: boolean) {
    if (!pending) return;
    setBusy(true);
    setError(null);
    const r = await sendJson<{ result: { statements?: number } }>(
      `/api/v1/cemetery/statements/proposals/${pending.id}`,
      'POST',
      { approve, note },
    );
    setBusy(false);
    if (!r.ok) return setError(r.message ?? 'Could not record the decision.');
    setMessage(
      approve
        ? `Approved: ${r.data?.result.statements ?? 0} statements produced and queued.`
        : 'Rejected: nothing was sent.',
    );
    setNote('');
    router.refresh();
  }

  const channels = (p: ProposalRow) =>
    Object.entries(p.preview.by_channel ?? {})
      .map(([k, v]) => `${v} by ${CHANNEL_LABEL[k] ?? k}`)
      .join(', ') || 'none';

  return (
    <div className="space-y-4">
      <ErrorBox message={error} />
      {message ? (
        <p role="status" className="text-sm">
          {message}
        </p>
      ) : null}
      {pending ? (
        <div
          className="rounded-lg border border-border p-3 text-sm"
          data-testid="statement-proposal"
        >
          <p className="font-medium">
            Waiting for approval: {pending.preview.statements ?? 0} statements for{' '}
            {pending.period.slice(0, 7)} ({channels(pending)}).
          </p>
          <div className="mt-2 flex flex-wrap items-end gap-3">
            <Field label="Reason (kept in the audit trail)">
              <input
                value={note}
                onChange={(e) => setNote(e.target.value)}
                className={inputClass}
                required
              />
            </Field>
            <Button
              type="button"
              size="sm"
              disabled={busy || !note.trim()}
              onClick={() => decide(true)}
            >
              Approve and send
            </Button>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={busy || !note.trim()}
              onClick={() => decide(false)}
            >
              Reject
            </Button>
          </div>
        </div>
      ) : null}
      <form onSubmit={save} className="flex flex-wrap items-end gap-3">
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
          Prepare statements automatically each month
        </label>
        <Field label="Day of the month (1-28)">
          <input
            inputMode="numeric"
            value={day}
            onChange={(e) => setDay(e.target.value)}
            className={inputClass}
          />
        </Field>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={requireApproval}
            onChange={(e) => setRequireApproval(e.target.checked)}
          />
          A manager approves each run before anything is sent
        </label>
        <Button type="submit" size="sm" variant="secondary" disabled={busy}>
          Save schedule
        </Button>
      </form>
    </div>
  );
}
