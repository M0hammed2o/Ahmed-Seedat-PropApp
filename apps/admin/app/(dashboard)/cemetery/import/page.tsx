import { notFound } from 'next/navigation';
import { PageHeader } from '@/components/ui/PageHeader';
import { Panel } from '@/components/ui/Panel';
import { ImportForm, RollbackImportButton } from '@/components/cemetery/import/ImportForm';
import { getServerSupabaseClient } from '@/lib/supabase/server';
import { getCemeteryContext } from '@/lib/cemetery/access';
import { loadCemeteries } from '@/lib/cemetery/data';

export const dynamic = 'force-dynamic';

/** GET /cemetery/import — import existing registers (graves, rights holders, historical sales) from CSV with a
 * preview, all-or-nothing commit and rollback while untouched (migration 198). Manager+. */
export default async function CemeteryImportPage() {
  const ctx = await getCemeteryContext();
  if (!ctx || !ctx.canManage) notFound();
  const supabase = await getServerSupabaseClient();
  const [cemeteries, { data: batches }] = await Promise.all([
    loadCemeteries(supabase),
    supabase
      .from('cemetery_import_batches')
      .select('id, kind, file_name, row_count, status, created_at')
      .order('created_at', { ascending: false })
      .limit(50),
  ]);

  return (
    <div className="space-y-5 animate-rise">
      <PageHeader
        title="Import records"
        subtitle="Bring in the existing grave register, rights holders and past sales from spreadsheets saved as CSV."
      />
      <Panel
        title="New import"
        description="Preview first; nothing is written until you confirm, and a batch is all or nothing."
      >
        {cemeteries.length ? (
          <ImportForm cemeteries={cemeteries.map((c) => ({ id: c.id, name: c.name }))} />
        ) : (
          <p className="text-sm text-muted-foreground">Create the cemetery first.</p>
        )}
      </Panel>
      <Panel title="Previous imports">
        {(batches ?? []).length === 0 ? (
          <p className="text-sm text-muted-foreground">None yet.</p>
        ) : (
          <ul className="divide-y divide-border text-sm">
            {(batches ?? []).map((b) => (
              <li key={b.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                <span>
                  {String(b.created_at).slice(0, 10)} · {b.kind} · {b.file_name} · {b.row_count}{' '}
                  row(s) · <span className="font-semibold">{b.status}</span>
                </span>
                {b.status === 'committed' && b.kind !== 'sales' ? (
                  <RollbackImportButton batchId={b.id} />
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </Panel>
    </div>
  );
}
