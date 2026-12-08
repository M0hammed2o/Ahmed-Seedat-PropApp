'use client';

import { useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';

/** Set an organisation's AI allowance, hard limit and rate limits (PUT /api/v1/admin/ai-budgets/:orgId). */
export function AiBudgetEditor({
  orgs,
  budgets,
}: {
  orgs: { id: string; name: string }[];
  budgets: Record<string, unknown>[];
}) {
  const router = useRouter();
  const [orgId, setOrgId] = useState('');
  const [enabled, setEnabled] = useState(true);
  const [allowance, setAllowance] = useState('');
  const [hardLimit, setHardLimit] = useState('');
  const [perMinute, setPerMinute] = useState('20');
  const [perDay, setPerDay] = useState('1000');
  const [maxOut, setMaxOut] = useState('2000');
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  function pick(id: string) {
    setOrgId(id);
    const b = budgets.find((x) => x.org_id === id);
    setEnabled(b ? Boolean(b.enabled) : true);
    setAllowance(b ? String(b.monthly_allowance_zar) : '');
    setHardLimit(b && b.hard_limit_zar != null ? String(b.hard_limit_zar) : '');
    setPerMinute(b ? String(b.requests_per_minute) : '20');
    setPerDay(b ? String(b.requests_per_day) : '1000');
    setMaxOut(b ? String(b.max_output_tokens) : '2000');
    setMessage(null);
  }

  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setMessage(null);
    const res = await fetch(`/api/v1/admin/ai-budgets/${orgId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        enabled,
        monthlyAllowanceZar: Number(allowance),
        hardLimitZar: hardLimit.trim() ? Number(hardLimit) : null,
        requestsPerMinute: Number(perMinute),
        requestsPerDay: Number(perDay),
        maxOutputTokens: Number(maxOut),
      }),
    });
    setBusy(false);
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      setMessage(json.error?.message ?? 'Could not save.');
      return;
    }
    setMessage('Saved.');
    router.refresh();
  }

  const input =
    'mt-1 w-full rounded-md border border-light-border bg-transparent px-2 py-1 text-xs dark:border-dark-border';
  return (
    <form
      onSubmit={save}
      className="mt-3 grid gap-3 rounded-lg border border-light-border p-4 text-xs sm:grid-cols-4 dark:border-dark-border"
    >
      <label className="sm:col-span-2">
        Organisation
        <select required value={orgId} onChange={(e) => pick(e.target.value)} className={input}>
          <option value="">Choose…</option>
          {orgs.map((o) => (
            <option key={o.id} value={o.id}>
              {o.name}
            </option>
          ))}
        </select>
      </label>
      <label>
        Monthly allowance (R)
        <input
          required
          value={allowance}
          onChange={(e) => setAllowance(e.target.value)}
          className={input}
          inputMode="decimal"
        />
      </label>
      <label>
        Hard limit (R, optional)
        <input
          value={hardLimit}
          onChange={(e) => setHardLimit(e.target.value)}
          className={input}
          inputMode="decimal"
        />
      </label>
      <label>
        Requests per minute
        <input
          value={perMinute}
          onChange={(e) => setPerMinute(e.target.value)}
          className={input}
          inputMode="numeric"
        />
      </label>
      <label>
        Requests per day
        <input
          value={perDay}
          onChange={(e) => setPerDay(e.target.value)}
          className={input}
          inputMode="numeric"
        />
      </label>
      <label>
        Max output tokens per request
        <input
          value={maxOut}
          onChange={(e) => setMaxOut(e.target.value)}
          className={input}
          inputMode="numeric"
        />
      </label>
      <label className="flex items-end gap-2">
        <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
        AI switched on
      </label>
      <div className="flex items-center gap-3 sm:col-span-4">
        <button
          type="submit"
          disabled={busy || !orgId}
          className="rounded-md bg-light-accent px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-50 dark:bg-dark-accent"
        >
          {busy ? 'Saving…' : 'Save limits'}
        </button>
        {message ? <span role="status">{message}</span> : null}
      </div>
    </form>
  );
}
