'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/Button';
import { ErrorBox, Field, inputClass, sendJson } from '@/components/cemetery/formBits';
import { CHANNEL_LABEL, type StatementRunSummary } from '@/lib/cemetery/statements';

/** Preview / produce a month's statements and queue delivery fallbacks (migration 207). */
export function StatementsAdmin({ month: initial }: { month: string }) {
  const router = useRouter();
  const [month, setMonth] = useState(initial);
  const [preview, setPreview] = useState<StatementRunSummary | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const channels = (s: StatementRunSummary) =>
    Object.entries(s.by_channel)
      .map(([k, v]) => `${v} by ${CHANNEL_LABEL[k] ?? k}`)
      .join(', ') || 'none';

  async function run(dryRun: boolean) {
    setBusy(true);
    setError(null);
    setMessage(null);
    const r = await sendJson<{ summary: StatementRunSummary }>(
      '/api/v1/cemetery/statements/run',
      'POST',
      { month, dryRun },
    );
    setBusy(false);
    if (!r.ok || !r.data) return setError(r.message ?? 'Could not produce the statements.');
    const s = r.data.summary;
    if (dryRun) {
      setPreview(s);
      return;
    }
    setPreview(null);
    setMessage(
      `${s.statements} statement${s.statements === 1 ? '' : 's'} produced (${channels(s)}).` +
        (s.already_produced ? ` ${s.already_produced} already existed.` : '') +
        (s.skipped_later_statement
          ? ` ${s.skipped_later_statement} skipped: they already have a statement for a later month.`
          : ''),
    );
    router.push(`/cemetery/statements?month=${month}`);
    router.refresh();
  }

  async function fallbacks() {
    setBusy(true);
    setError(null);
    const r = await sendJson<{ result: { queued: number; to_print: number } }>(
      '/api/v1/cemetery/statements/fallbacks',
      'POST',
    );
    setBusy(false);
    if (!r.ok || !r.data) return setError(r.message ?? 'Could not queue the fallbacks.');
    setMessage(
      `${r.data.result.queued} resent on another channel; ${r.data.result.to_print} added to the print list.`,
    );
    router.refresh();
  }

  return (
    <div className="space-y-3">
      <ErrorBox message={error} />
      {message ? (
        <p role="status" className="text-sm">
          {message}
        </p>
      ) : null}
      <div className="flex flex-wrap items-end gap-3">
        <Field label="Month">
          <input
            type="month"
            value={month}
            onChange={(e) => {
              setMonth(e.target.value);
              setPreview(null);
            }}
            className={inputClass}
          />
        </Field>
        <Button
          type="button"
          size="sm"
          variant="secondary"
          disabled={busy}
          onClick={() => run(true)}
        >
          Preview
        </Button>
        <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={fallbacks}>
          Resend undelivered
        </Button>
      </div>
      {preview ? (
        <div
          className="rounded-lg border border-border p-3 text-sm"
          data-testid="statement-preview"
        >
          <p>
            {preview.statements} statement{preview.statements === 1 ? '' : 's'} would be produced
            for {month}: {channels(preview)}.
            {preview.already_produced ? ` ${preview.already_produced} already produced.` : ''}
          </p>
          {preview.statements > 0 ? (
            <Button
              type="button"
              size="sm"
              className="mt-2"
              disabled={busy}
              onClick={() => run(false)}
            >
              Produce and send {preview.statements}
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
