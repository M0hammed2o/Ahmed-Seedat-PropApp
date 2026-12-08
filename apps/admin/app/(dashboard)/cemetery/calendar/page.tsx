import Link from 'next/link';
import { notFound } from 'next/navigation';
import { PageHeader } from '@/components/ui/PageHeader';
import { Panel } from '@/components/ui/Panel';
import {
  BookingActions,
  BookingForm,
  TaskDoneButton,
  TaskForm,
} from '@/components/cemetery/scheduling/SchedulingForms';
import { getServerSupabaseClient, getServiceRoleClient } from '@/lib/supabase/server';
import { getCemeteryContext } from '@/lib/cemetery/access';
import { loadCemeteries, loadSites, sastDate } from '@/lib/cemetery/data';
import { formatDate } from '@/lib/cemetery/terms';
import {
  loadBookings,
  loadPendingRequests,
  sastDateOf,
  sastTime,
  sastToIso,
  type BookingRow,
} from '@/lib/cemetery/scheduling';
import { loadPriceBook, loadPriceBooks } from '@/lib/cemetery/pricing';

export const dynamic = 'force-dynamic';

type Params = { searchParams: Promise<{ cemeteryId?: string; week?: string }> };

const STATUS_STYLE: Record<BookingRow['status'], string> = {
  requested: 'border-l-4 border-l-amber-500',
  confirmed: 'border-l-4 border-l-primary',
  completed: 'border-l-4 border-l-success opacity-80',
  cancelled: 'border-l-4 border-l-border opacity-50 line-through',
  declined: 'border-l-4 border-l-border opacity-50 line-through',
};

function addDays(iso: string, n: number) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** GET /cemetery/calendar — burial calendar for one cemetery: week view, requests awaiting approval, booking form
 * and staff tasks (migration 194). Tablet-friendly: one column per day on wide screens, stacked on phones. */
export default async function CemeteryCalendarPage({ searchParams }: Params) {
  const ctx = await getCemeteryContext();
  if (!ctx) notFound();
  const sp = await searchParams;
  const supabase = await getServerSupabaseClient();
  const cemeteries = await loadCemeteries(supabase);
  if (cemeteries.length === 0) notFound();
  const cemetery = cemeteries.find((c) => c.id === sp.cemeteryId) ?? cemeteries[0];
  if (!cemetery) notFound();
  const today = sastDate();
  const start = sp.week && /^\d{4}-\d{2}-\d{2}$/.test(sp.week) ? sp.week : today;
  const end = addDays(start, 7);
  const days = Array.from({ length: 7 }, (_, i) => addDays(start, i));

  const [
    bookings,
    pending,
    sites,
    { data: settings },
    { data: resources },
    { data: tasks },
    { data: holders },
    books,
  ] = await Promise.all([
    loadBookings(supabase, cemetery.id, sastToIso(start, '00:00'), sastToIso(end, '00:00')),
    loadPendingRequests(supabase, cemetery.id),
    loadSites(supabase),
    supabase
      .from('cemetery_schedule_settings')
      .select('scheduling_mode')
      .eq('cemetery_id', cemetery.id)
      .maybeSingle(),
    supabase
      .from('cemetery_resources')
      .select('id, name, kind')
      .eq('cemetery_id', cemetery.id)
      .eq('active', true)
      .order('name'),
    supabase
      .from('cemetery_tasks')
      .select('id, title, kind, due_at, status, assigned_to, booking_id')
      .eq('cemetery_id', cemetery.id)
      .eq('status', 'open')
      .order('due_at')
      .limit(50),
    supabase
      .from('cemetery_purchasers')
      .select('id, full_name')
      .is('archived_at', null)
      .order('full_name'),
    loadPriceBooks(supabase, cemetery.id),
  ]);
  const inForce = books.find(
    (b) => b.status === 'active' && b.valid_from <= today && (!b.valid_to || b.valid_to >= today),
  );
  const priceItems = inForce
    ? ((await loadPriceBook(supabase, inForce.id))?.items ?? []).map((i) => ({
        code: i.code,
        name: i.name,
      }))
    : [];

  // Staff names for task assignment (this organisation only).
  const service = getServiceRoleClient();
  const { data: members } = await service
    .from('organization_members')
    .select('user_id')
    .eq('org_id', ctx.orgId)
    .eq('status', 'active');
  const memberIds = (members ?? []).map((m) => m.user_id as string);
  const { data: profiles } = memberIds.length
    ? await service.from('profiles').select('id, display_name').in('id', memberIds)
    : { data: [] as { id: string; display_name: string | null }[] };
  const staff = (profiles ?? []).map((p) => ({
    id: p.id as string,
    label: (p.display_name as string) || 'Staff member',
  }));
  const staffName = new Map(staff.map((s) => [s.id, s.label]));
  const siteRef = new Map(sites.map((s) => [s.id, s.reference]));
  const cemeterySites = sites.filter((s) => s.cemetery_id === cemetery.id);

  return (
    <div className="space-y-5 animate-rise">
      <PageHeader
        title="Burial calendar"
        subtitle={`${cemetery.name} · customer requests: ${
          settings
            ? settings.scheduling_mode === 'automatic'
              ? 'confirmed automatically when free'
              : 'approved by staff'
            : 'not set up'
        }`}
        actions={
          ctx.canManage ? (
            <Link
              href={`/cemetery/calendar/settings?cemeteryId=${cemetery.id}`}
              className="text-sm text-primary hover:underline"
            >
              Booking rules
            </Link>
          ) : undefined
        }
      />
      <div className="flex flex-wrap items-center gap-3 text-sm">
        {cemeteries.length > 1
          ? cemeteries.map((c) => (
              <Link
                key={c.id}
                href={`/cemetery/calendar?cemeteryId=${c.id}&week=${start}`}
                className={
                  c.id === cemetery.id
                    ? 'font-semibold text-foreground'
                    : 'text-primary hover:underline'
                }
              >
                {c.name}
              </Link>
            ))
          : null}
        <Link
          href={`/cemetery/calendar?cemeteryId=${cemetery.id}&week=${addDays(start, -7)}`}
          className="text-primary hover:underline"
        >
          ← Previous week
        </Link>
        <span>
          {formatDate(start)} – {formatDate(addDays(end, -1))}
        </span>
        <Link
          href={`/cemetery/calendar?cemeteryId=${cemetery.id}&week=${end}`}
          className="text-primary hover:underline"
        >
          Next week →
        </Link>
      </div>
      {!settings ? (
        <Panel title="Set up bookings first">
          <p className="text-sm text-muted-foreground">
            This cemetery has no booking rules yet, so no burial can be booked. Set the operating
            days, hours and capacity under{' '}
            <Link
              href={`/cemetery/calendar/settings?cemeteryId=${cemetery.id}`}
              className="text-primary hover:underline"
            >
              Booking rules
            </Link>
            .
          </p>
        </Panel>
      ) : null}
      {pending.length ? (
        <Panel title={`Waiting for approval (${pending.length})`}>
          <ul className="space-y-3 text-sm">
            {pending.map((b) => (
              <li key={b.id} className="rounded-lg border border-border p-3">
                <p className="font-medium">
                  {b.reference} · {formatDate(sastDateOf(b.starts_at))} {sastTime(b.starts_at)} ·{' '}
                  {b.deceased_name}
                  {b.urgent ? (
                    <span className="ml-2 text-xs font-bold text-destructive">URGENT</span>
                  ) : null}
                </p>
                <p className="text-xs text-muted-foreground">
                  From {b.source} · {b.contact_name}
                  {b.contact_phone_e164 ? ` · ${b.contact_phone_e164}` : ''}
                  {b.urgent_reason ? ` · ${b.urgent_reason}` : ''}
                </p>
                {ctx.canManage ? (
                  <div className="mt-2">
                    <BookingActions bookingId={b.id} status={b.status} startsAt={b.starts_at} />
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        </Panel>
      ) : null}
      <div className="grid gap-3 md:grid-cols-7">
        {days.map((day) => {
          const list = bookings.filter((b) => sastDateOf(b.starts_at) === day);
          return (
            <div key={day} className={`panel p-3 ${day === today ? 'ring-1 ring-primary' : ''}`}>
              <p className="text-xs font-semibold text-muted-foreground">
                {new Date(`${day}T12:00:00Z`).toLocaleDateString('en-ZA', {
                  weekday: 'short',
                  day: 'numeric',
                  month: 'short',
                  timeZone: 'UTC',
                })}
              </p>
              {list.length === 0 ? <p className="mt-2 text-xs text-muted-foreground">—</p> : null}
              <ul className="mt-2 space-y-2">
                {list.map((b) => (
                  <li
                    key={b.id}
                    className={`rounded bg-card px-2 py-1 text-xs ${STATUS_STYLE[b.status]}`}
                  >
                    <p className="font-semibold">
                      {sastTime(b.starts_at)} {b.deceased_name}
                    </p>
                    <p className="text-muted-foreground">
                      {b.reference}
                      {b.site_id ? ` · ${siteRef.get(b.site_id) ?? ''}` : ''} · {b.status}
                    </p>
                    {b.invoice_id ? (
                      <Link
                        href={`/cemetery/finance/invoices/${b.invoice_id}`}
                        className="text-primary hover:underline"
                      >
                        Invoice
                      </Link>
                    ) : null}
                    {ctx.canManage && b.status === 'confirmed' ? (
                      <details className="mt-1">
                        <summary className="cursor-pointer text-primary">Change</summary>
                        <BookingActions bookingId={b.id} status={b.status} startsAt={b.starts_at} />
                      </details>
                    ) : null}
                  </li>
                ))}
              </ul>
            </div>
          );
        })}
      </div>
      {ctx.canManage && settings ? (
        <Panel title="Book a burial">
          <BookingForm
            cemeteryId={cemetery.id}
            sites={cemeterySites
              .filter(
                (s) =>
                  s.sale_status === 'sold' ||
                  s.sale_status === 'available' ||
                  s.sale_status === 'reserved',
              )
              .map((s) => ({ id: s.id, label: `${s.reference} (${s.sale_status})` }))}
            holders={((holders ?? []) as { id: string; full_name: string }[]).map((h) => ({
              id: h.id,
              label: h.full_name,
            }))}
            resources={((resources ?? []) as { id: string; name: string; kind: string }[]).map(
              (r) => ({ id: r.id, label: `${r.name} (${r.kind})` }),
            )}
            priceBookId={inForce?.id ?? null}
            priceItems={priceItems}
          />
        </Panel>
      ) : null}
      <Panel title="Open tasks">
        {(tasks ?? []).length === 0 ? (
          <p className="text-sm text-muted-foreground">No open tasks.</p>
        ) : (
          <ul className="divide-y divide-border text-sm">
            {(tasks ?? []).map((t) => (
              <li key={t.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                <span>
                  {t.title}
                  <span className="ml-2 text-xs text-muted-foreground">
                    due {formatDate(sastDateOf(t.due_at))} {sastTime(t.due_at)}
                    {t.assigned_to
                      ? ` · ${staffName.get(t.assigned_to) ?? 'assigned'}`
                      : ' · unassigned'}
                  </span>
                </span>
                {ctx.canManage || t.assigned_to ? <TaskDoneButton taskId={t.id} /> : null}
              </li>
            ))}
          </ul>
        )}
        {ctx.canManage ? (
          <div className="mt-4 border-t border-border pt-4">
            <TaskForm cemeteryId={cemetery.id} staff={staff} />
          </div>
        ) : null}
      </Panel>
    </div>
  );
}
