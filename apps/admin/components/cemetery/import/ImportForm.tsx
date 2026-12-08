'use client';

import { useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/Button';
import { ErrorBox, Field, inputClass, sendJson } from '@/components/cemetery/formBits';
import { IMPORT_COLUMNS, type ImportKind } from '@/lib/cemetery/recordImport';

type Preview = {
  rows: Record<string, unknown>[];
  rowCount: number;
  errors: { line: number; message: string }[];
};

/** Preview, then commit, a CSV import of holders, graves or historical sales. */
export function ImportForm({ cemeteries }: { cemeteries: { id: string; name: string }[] }) {
  const router = useRouter();
  const [kind, setKind] = useState<ImportKind>('graves');
  const [cemeteryId, setCemeteryId] = useState(cemeteries[0]?.id ?? '');
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function send(commit: boolean) {
    if (!file) return;
    setError(null);
    setDone(null);
    setBusy(true);
    const form = new FormData();
    form.set('file', file);
    form.set('kind', kind);
    form.set('cemeteryId', cemeteryId);
    form.set('commit', commit ? 'true' : 'false');
    try {
      const res = await fetch('/api/v1/cemetery/imports', { method: 'POST', body: form });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) setError(json.error?.message ?? 'The import failed.');
      else if (commit) {
        setDone(`Imported ${json.batch.created} record(s).`);
        setPreview(null);
        router.refresh();
      } else setPreview(json.preview as Preview);
    } catch {
      setError('The request failed. Check your connection and try again.');
    }
    setBusy(false);
  }

  const spec = IMPORT_COLUMNS[kind];
  return (
    <form
      onSubmit={(e: FormEvent) => {
        e.preventDefault();
        send(false);
      }}
      className="space-y-3"
    >
      <ErrorBox message={error} />
      {done ? <p className="text-sm text-success">{done}</p> : null}
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="The file contains">
          <select
            value={kind}
            onChange={(e) => {
              setKind(e.target.value as ImportKind);
              setPreview(null);
            }}
            className={inputClass}
          >
            <option value="graves">Graves (sections and plots)</option>
            <option value="holders">Rights holders</option>
            <option value="sales">Historical sales (graves already sold)</option>
          </select>
        </Field>
        {kind !== 'holders' ? (
          <Field label="Cemetery">
            <select
              value={cemeteryId}
              onChange={(e) => setCemeteryId(e.target.value)}
              className={inputClass}
            >
              {cemeteries.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </Field>
        ) : null}
        <Field label="CSV file">
          <input
            type="file"
            required
            accept=".csv,text/csv"
            onChange={(e) => {
              setFile(e.target.files?.[0] ?? null);
              setPreview(null);
            }}
            className={inputClass}
          />
        </Field>
      </div>
      <p className="text-[11px] text-muted-foreground">
        Columns: <strong>{spec.required.join(', ')}</strong>
        {spec.optional.length ? ` (optional: ${spec.optional.join(', ')})` : ''}. Import graves
        first, then holders, then sales.
      </p>
      <Button type="submit" size="sm" variant="secondary" disabled={busy || !file}>
        {busy ? 'Checking…' : 'Preview'}
      </Button>
      {preview ? (
        <div className="space-y-2 rounded-lg border border-border p-3 text-sm">
          <p>
            {preview.rowCount} valid row(s); {preview.errors.length} problem(s).
          </p>
          {preview.errors.length ? (
            <ul className="max-h-40 overflow-y-auto text-xs text-destructive">
              {preview.errors.map((e) => (
                <li key={`${e.line}-${e.message}`}>
                  Line {e.line}: {e.message}
                </li>
              ))}
            </ul>
          ) : null}
          <div className="max-h-48 overflow-auto">
            <table className="w-full text-xs">
              <tbody>
                {preview.rows.slice(0, 20).map((r, i) => (
                  <tr key={i} className="border-t border-border">
                    {Object.values(r).map((v, j) => (
                      <td key={j} className="py-1 pr-2">
                        {v === null || v === undefined ? '' : String(v)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <Button
            size="sm"
            disabled={busy || preview.errors.length > 0 || preview.rowCount === 0}
            onClick={() => send(true)}
          >
            Import {preview.rowCount} row(s)
          </Button>
          {preview.errors.length ? (
            <p className="text-xs text-muted-foreground">
              Fix the problems and preview again; nothing is written until then.
            </p>
          ) : null}
        </div>
      ) : null}
    </form>
  );
}

export function RollbackImportButton({ batchId }: { batchId: string }) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  return (
    <span className="inline-flex items-center gap-2">
      <button
        type="button"
        className="text-xs text-destructive hover:underline"
        onClick={async () => {
          if (!window.confirm('Roll back this import? The records it created are removed.')) return;
          const r = await sendJson(`/api/v1/cemetery/imports/${batchId}`, 'DELETE');
          if (!r.ok) return setError(r.message);
          router.refresh();
        }}
      >
        Roll back
      </button>
      {error ? <span className="text-[11px] text-destructive">{error}</span> : null}
    </span>
  );
}
