'use client';

import { useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/Button';

const inputClass =
  'mt-1 block w-full rounded-md border border-light-border bg-transparent px-3 py-2 text-sm text-light-textPrimary dark:border-dark-border dark:text-dark-textPrimary';

/** Starts a draft accounting cutover (TD-100). The date is never defaulted: it must be the agreed
 *  cutover date (balances as at the end of that day). */
export function CutoverCreateForm({
  orgId,
  imports,
}: {
  orgId: string;
  imports: Array<{ id: string; label: string }>;
}) {
  const router = useRouter();
  const [date, setDate] = useState('');
  const [label, setLabel] = useState('');
  const [source, setSource] = useState('');
  const [importId, setImportId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!date || !label.trim()) {
      setError('Enter the agreed cutover date and a name.');
      return;
    }
    setBusy(true);
    setError(null);
    const res = await fetch(`/api/v1/organizations/${orgId}/accounting-cutovers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        cutoverDate: date,
        label: label.trim(),
        sourceDescription: source.trim() || null,
        importId: importId || null,
      }),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      setError(json.error?.message ?? 'Could not start the cutover.');
      setBusy(false);
      return;
    }
    router.push(`/accounting/cutover/${json.cutoverId}`);
  }

  return (
    <form onSubmit={submit} aria-label="New cutover" className="grid gap-3 sm:grid-cols-2">
      <label className="block text-xs font-medium">
        Cutover date (balances at the end of this day)
        <input
          type="date"
          value={date}
          onChange={(e) => setDate(e.target.value)}
          className={inputClass}
        />
      </label>
      <label className="block text-xs font-medium">
        Name
        <input
          value={label}
          maxLength={200}
          placeholder="For example: move from spreadsheet"
          onChange={(e) => setLabel(e.target.value)}
          className={inputClass}
        />
      </label>
      <label className="block text-xs font-medium">
        Where the figures come from
        <input
          value={source}
          maxLength={500}
          placeholder="For example: signed-off schedule from the previous system"
          onChange={(e) => setSource(e.target.value)}
          className={inputClass}
        />
      </label>
      <label className="block text-xs font-medium">
        Imported rental schedule (optional)
        <select
          value={importId}
          onChange={(e) => setImportId(e.target.value)}
          className={inputClass}
        >
          <option value="">None</option>
          {imports.map((i) => (
            <option key={i.id} value={i.id}>
              {i.label}
            </option>
          ))}
        </select>
      </label>
      {error ? (
        <p role="alert" className="text-sm text-light-danger dark:text-dark-danger sm:col-span-2">
          {error}
        </p>
      ) : null}
      <div>
        <Button type="submit" size="sm" variant="primary" disabled={busy}>
          Start cutover
        </Button>
      </div>
    </form>
  );
}
