import Link from 'next/link';
import { notFound } from 'next/navigation';
import { PageHeader } from '@/components/ui/PageHeader';
import { Panel } from '@/components/ui/Panel';
import {
  ExceptionForm,
  ResourceForm,
  ScheduleSettingsForm,
} from '@/components/cemetery/scheduling/SchedulingForms';
import { DeleteButton } from '@/components/cemetery/pricing/PricingForms';
import { getServerSupabaseClient } from '@/lib/supabase/server';
import { getCemeteryContext } from '@/lib/cemetery/access';
import { loadCemeteries } from '@/lib/cemetery/data';
import { formatDate } from '@/lib/cemetery/terms';

export const dynamic = 'force-dynamic';

type Params = { searchParams: Promise<{ cemeteryId?: string }> };

/** GET /cemetery/calendar/settings — booking rules for one cemetery: approval vs automatic mode, slot length,
 * notice, horizon, weekly hours and capacity, exceptions (holidays), crews and resources. Manager+. */
export default async function ScheduleSettingsPage({ searchParams }: Params) {
  const ctx = await getCemeteryContext();
  if (!ctx || !ctx.canManage) notFound();
  const sp = await searchParams;
  const supabase = await getServerSupabaseClient();
  const cemeteries = await loadCemeteries(supabase);
  const cemetery = cemeteries.find((c) => c.id === sp.cemeteryId) ?? cemeteries[0];
  if (!cemetery) notFound();
  const [{ data: settings }, { data: hours }, { data: exceptions }, { data: resources }] =
    await Promise.all([
      supabase
        .from('cemetery_schedule_settings')
        .select('*')
        .eq('cemetery_id', cemetery.id)
        .maybeSingle(),
      supabase
        .from('cemetery_operating_hours')
        .select('weekday, opens, closes, capacity_per_slot')
        .eq('cemetery_id', cemetery.id),
      supabase
        .from('cemetery_schedule_exceptions')
        .select('id, on_date, closed, opens, closes, reason')
        .eq('cemetery_id', cemetery.id)
        .order('on_date'),
      supabase
        .from('cemetery_resources')
        .select('id, name, kind, active')
        .eq('cemetery_id', cemetery.id)
        .order('name'),
    ]);

  return (
    <div className="space-y-5 animate-rise">
      <div>
        <Link
          href={`/cemetery/calendar?cemeteryId=${cemetery.id}`}
          className="text-xs text-muted-foreground hover:underline"
        >
          ← Burial calendar
        </Link>
        <PageHeader title="Booking rules" subtitle={cemetery.name} />
      </div>
      <Panel
        title="Booking settings and weekly hours"
        description="Days without hours take no burials. Nothing here is preset: enter this cemetery's own rules."
      >
        <ScheduleSettingsForm
          cemeteryId={cemetery.id}
          initial={{
            schedulingMode: (settings?.scheduling_mode as 'approval' | 'automatic') ?? 'approval',
            slotMinutes: settings?.slot_minutes ?? 60,
            minNoticeHours: settings?.min_notice_hours ?? 24,
            maxAdvanceDays: settings?.max_advance_days ?? 90,
            autoTasks: settings?.auto_tasks ?? true,
            hours: (
              (hours ?? []) as {
                weekday: number;
                opens: string;
                closes: string;
                capacity_per_slot: number;
              }[]
            ).map((h) => ({
              weekday: h.weekday,
              opens: h.opens,
              closes: h.closes,
              capacity: h.capacity_per_slot,
            })),
          }}
        />
      </Panel>
      <Panel title="Exceptions (holidays, special hours)">
        {(exceptions ?? []).length ? (
          <ul className="mb-4 divide-y divide-border text-sm">
            {(exceptions ?? []).map((e) => (
              <li key={e.id} className="flex items-center justify-between gap-2 py-2">
                <span>
                  {formatDate(e.on_date)} ·{' '}
                  {e.closed
                    ? 'Closed'
                    : `${String(e.opens).slice(0, 5)}–${String(e.closes).slice(0, 5)}`}{' '}
                  · {e.reason}
                </span>
                <DeleteButton
                  url={`/api/v1/cemetery/schedule/exceptions?id=${e.id}`}
                  label={`the exception on ${e.on_date}`}
                />
              </li>
            ))}
          </ul>
        ) : null}
        <ExceptionForm cemeteryId={cemetery.id} />
      </Panel>
      <Panel title="Crews, equipment and venues">
        {(resources ?? []).length ? (
          <ul className="mb-4 text-sm">
            {(resources ?? []).map((r) => (
              <li key={r.id}>
                {r.name} · {r.kind}
                {r.active ? '' : ' (inactive)'}
              </li>
            ))}
          </ul>
        ) : null}
        <ResourceForm cemeteryId={cemetery.id} />
      </Panel>
    </div>
  );
}
