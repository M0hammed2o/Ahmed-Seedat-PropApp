import Link from 'next/link';
import { notFound } from 'next/navigation';
import {
  AlertTriangle,
  Banknote,
  CalendarClock,
  ClipboardCheck,
  FileWarning,
  Globe,
  Inbox,
  MessageSquareWarning,
  Repeat,
} from 'lucide-react';
import { PageHeader } from '@/components/ui/PageHeader';
import { Panel } from '@/components/ui/Panel';
import { StatTile } from '@/components/cemetery/StatTile';
import { getServerSupabaseClient } from '@/lib/supabase/server';
import { getCemeteryContext } from '@/lib/cemetery/access';
import { formatDate, formatZar } from '@/lib/cemetery/terms';

export const dynamic = 'force-dynamic';

type BookingItem = {
  id: string;
  reference: string;
  deceased_name: string;
  starts_at: string;
  status: string;
  urgent?: boolean;
  site_id: string | null;
  site_reference: string | null;
};

type Summary = {
  today: string;
  bookings_requested: number;
  burials_today: BookingItem[];
  upcoming_bookings: BookingItem[];
  tasks_overdue: number;
  tasks_due_today: number;
  transfers_requested: number;
  documents_unverified: number;
  payments_without_evidence: number;
  bank_lines_unmatched: number;
  bank_lines_suggested: number;
  invoices_overdue: { count: number; amount: number };
  overdue_list: {
    invoice_id: string;
    number: string;
    purchaser_id: string;
    holder: string;
    due_date: string;
    outstanding: number;
    days_overdue: number;
  }[];
  reservations_expiring: number;
  reservations_lapsed: number;
  conversations_handover: number;
  messages_failed_7d: number;
  messages_queued: number;
  enquiries_new: number;
  reservation_requests_new: number;
  maintenance_plans_active: number;
  last_billing_run: string | null;
  available_sites: number;
};

const DOC_LABEL: Record<string, string> = {
  death_certificate: 'Death certificate',
  burial_order: 'Burial order',
  id_document: 'ID document',
  agreement: 'Agreement',
  proof_of_payment: 'Proof of payment',
  estate_document: 'Estate document',
  other: 'Document',
};

function sastTime(iso: string) {
  return new Date(iso).toLocaleTimeString('en-ZA', {
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Africa/Johannesburg',
  });
}

function sastDay(iso: string) {
  return new Date(iso).toLocaleDateString('en-ZA', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    timeZone: 'Africa/Johannesburg',
  });
}

/**
 * GET /cemetery/operations — the cemetery's daily work queue (migration 200, cemetery_operations_summary): today's
 * burials, what is waiting for a decision (bookings, transfers, documents, bank lines, enquiries, handovers) and
 * what is overdue. Every count links to the screen where the work is done. Readable by every cemetery role.
 */
export default async function CemeteryOperationsPage() {
  const ctx = await getCemeteryContext();
  if (!ctx) notFound();
  const supabase = await getServerSupabaseClient();
  const [summaryRes, transfersRes, docsRes] = await Promise.all([
    supabase.rpc('cemetery_operations_summary', { p_org_id: ctx.orgId }),
    supabase
      .from('cemetery_rights_transfers')
      .select('id, sale_id, reason, requested_at')
      .eq('status', 'requested')
      .order('requested_at')
      .limit(6),
    supabase
      .from('cemetery_documents')
      .select('id, doc_type, title, sale_id, purchaser_id, booking_id, created_at')
      .eq('verification_status', 'unverified')
      .eq('superseded', false)
      .order('created_at')
      .limit(6),
  ]);
  if (summaryRes.error)
    throw new Error(`Failed to load the operations summary: ${summaryRes.error.message}`);
  const s = summaryRes.data as Summary;
  const transfers = transfersRes.data ?? [];
  const docs = docsRes.data ?? [];
  const waiting =
    s.bookings_requested +
    s.transfers_requested +
    s.documents_unverified +
    s.bank_lines_suggested +
    s.enquiries_new +
    s.reservation_requests_new +
    s.conversations_handover;

  return (
    <div className="space-y-5 animate-rise">
      <PageHeader
        title="Cemetery operations"
        subtitle={`Today, ${formatDate(s.today)} · ${s.burials_today.length} burial${s.burials_today.length === 1 ? '' : 's'} today · ${waiting} item${waiting === 1 ? '' : 's'} waiting for a decision`}
      />

      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <StatTile
          label="Burial requests to decide"
          value={s.bookings_requested}
          href="/cemetery/calendar"
          icon={<CalendarClock className="h-4 w-4" aria-hidden="true" />}
        />
        <StatTile
          label="Tasks overdue"
          value={s.tasks_overdue}
          foot={`${s.tasks_due_today} due today`}
          href="/cemetery/calendar"
          icon={<ClipboardCheck className="h-4 w-4" aria-hidden="true" />}
        />
        <StatTile
          label="Documents to verify"
          value={s.documents_unverified}
          foot={`${s.payments_without_evidence} payment(s) without evidence`}
          href="#documents"
          icon={<FileWarning className="h-4 w-4" aria-hidden="true" />}
        />
        <StatTile
          label="Transfers to approve"
          value={s.transfers_requested}
          href="#transfers"
          icon={<Repeat className="h-4 w-4" aria-hidden="true" />}
        />
        <StatTile
          label="Bank lines to confirm"
          value={s.bank_lines_unmatched}
          foot={`${s.bank_lines_suggested} with a suggested match`}
          href="/cemetery/finance/bank"
          icon={<Banknote className="h-4 w-4" aria-hidden="true" />}
        />
        <StatTile
          label="Overdue invoices"
          value={s.invoices_overdue.count}
          foot={formatZar(Number(s.invoices_overdue.amount), { cents: true })}
          href="#overdue"
          icon={<AlertTriangle className="h-4 w-4" aria-hidden="true" />}
        />
        <StatTile
          label="Conversations handed to staff"
          value={s.conversations_handover}
          foot={`${s.messages_failed_7d} failed message(s) this week · ${s.messages_queued} queued`}
          href="/cemetery/messages"
          icon={<MessageSquareWarning className="h-4 w-4" aria-hidden="true" />}
        />
        <StatTile
          label="Website enquiries"
          value={s.enquiries_new + s.reservation_requests_new}
          foot={`${s.reservation_requests_new} reservation request(s)`}
          href="/cemetery/website"
          icon={<Globe className="h-4 w-4" aria-hidden="true" />}
        />
      </div>

      <div className="grid gap-5 lg:grid-cols-2">
        <Panel title="Today's burials" bodyClassName="p-0">
          <BookingList
            items={s.burials_today}
            empty="No burials scheduled today."
            showDay={false}
          />
        </Panel>
        <Panel title="Next seven days" bodyClassName="p-0">
          <BookingList
            items={s.upcoming_bookings}
            empty="Nothing booked for the coming week."
            showDay
          />
        </Panel>

        <Panel title="Overdue invoices" bodyClassName="p-0">
          <div id="overdue" />
          {s.overdue_list.length === 0 ? (
            <p className="px-5 py-6 text-sm text-muted-foreground">Nothing overdue.</p>
          ) : (
            <ul className="divide-y divide-border">
              {s.overdue_list.map((o) => (
                <li
                  key={o.invoice_id}
                  className="flex flex-wrap items-center justify-between gap-2 px-5 py-2.5 text-sm"
                >
                  <span className="min-w-0">
                    <Link
                      href={`/cemetery/finance/invoices/${o.invoice_id}`}
                      className="font-medium text-primary hover:underline"
                    >
                      {o.number}
                    </Link>{' '}
                    <Link
                      href={`/cemetery/purchasers/${o.purchaser_id}`}
                      className="text-muted-foreground hover:underline"
                    >
                      {o.holder}
                    </Link>
                  </span>
                  <span className="tabular text-xs text-muted-foreground">
                    {formatZar(Number(o.outstanding), { cents: true })} · {o.days_overdue} day
                    {o.days_overdue === 1 ? '' : 's'} late
                  </span>
                </li>
              ))}
            </ul>
          )}
        </Panel>

        <Panel title="Waiting for verification" bodyClassName="p-0">
          <div id="documents" />
          {docs.length === 0 ? (
            <p className="px-5 py-6 text-sm text-muted-foreground">No documents waiting.</p>
          ) : (
            <ul className="divide-y divide-border">
              {docs.map((d) => (
                <li
                  key={d.id}
                  className="flex flex-wrap items-center justify-between gap-2 px-5 py-2.5 text-sm"
                >
                  <span className="min-w-0 truncate">
                    <span className="font-medium text-foreground">
                      {DOC_LABEL[d.doc_type] ?? 'Document'}
                    </span>{' '}
                    <span className="text-muted-foreground">{d.title}</span>
                  </span>
                  {d.sale_id ? (
                    <Link
                      href={`/cemetery/sales/${d.sale_id}`}
                      className="text-xs text-primary hover:underline"
                    >
                      Open the sale to verify
                    </Link>
                  ) : d.purchaser_id ? (
                    <Link
                      href={`/cemetery/purchasers/${d.purchaser_id}`}
                      className="text-xs text-primary hover:underline"
                    >
                      Open the holder
                    </Link>
                  ) : (
                    <Link
                      href="/cemetery/calendar"
                      className="text-xs text-primary hover:underline"
                    >
                      Open the calendar
                    </Link>
                  )}
                </li>
              ))}
            </ul>
          )}
        </Panel>

        <Panel title="Rights transfers to approve" bodyClassName="p-0">
          <div id="transfers" />
          {transfers.length === 0 ? (
            <p className="px-5 py-6 text-sm text-muted-foreground">No transfers waiting.</p>
          ) : (
            <ul className="divide-y divide-border">
              {transfers.map((t) => (
                <li
                  key={t.id}
                  className="flex flex-wrap items-center justify-between gap-2 px-5 py-2.5 text-sm"
                >
                  <span className="capitalize text-foreground">{t.reason}</span>
                  <span className="text-xs text-muted-foreground">
                    requested {formatDate(t.requested_at)}
                  </span>
                  <Link
                    href={`/cemetery/sales/${t.sale_id}`}
                    className="text-xs text-primary hover:underline"
                  >
                    Review on the sale
                  </Link>
                </li>
              ))}
            </ul>
          )}
          <p className="border-t border-border px-5 py-2.5 text-[11px] text-muted-foreground">
            A transfer is approved by a different person from the one who requested it.
          </p>
        </Panel>

        <Panel title="Register" bodyClassName="p-5">
          <dl className="grid grid-cols-2 gap-3 text-sm">
            <div>
              <dt className="text-xs text-muted-foreground">Available graves</dt>
              <dd className="tabular font-semibold text-foreground">{s.available_sites}</dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">Reservations ending in 14 days</dt>
              <dd className="tabular font-semibold text-foreground">
                <Link href="/cemetery" className="hover:underline">
                  {s.reservations_expiring}
                </Link>
                {s.reservations_lapsed ? (
                  <span className="ml-1 text-xs font-normal text-destructive">
                    ({s.reservations_lapsed} lapsed)
                  </span>
                ) : null}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">Active maintenance plans</dt>
              <dd className="tabular font-semibold text-foreground">
                <Link href="/cemetery/finance" className="hover:underline">
                  {s.maintenance_plans_active}
                </Link>
              </dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">Last maintenance billing run</dt>
              <dd className="text-foreground">
                {s.last_billing_run ? formatDate(s.last_billing_run) : 'Never'}
              </dd>
            </div>
          </dl>
          <p className="mt-4 flex items-center gap-1.5 text-[11px] text-muted-foreground">
            <Inbox className="h-3.5 w-3.5" aria-hidden="true" /> Counts are live; refresh the page
            to update.
          </p>
        </Panel>
      </div>
    </div>
  );
}

function BookingList({
  items,
  empty,
  showDay,
}: {
  items: BookingItem[];
  empty: string;
  showDay: boolean;
}) {
  if (items.length === 0) return <p className="px-5 py-6 text-sm text-muted-foreground">{empty}</p>;
  return (
    <ul className="divide-y divide-border">
      {items.map((b) => (
        <li
          key={b.id}
          className="flex flex-wrap items-center justify-between gap-2 px-5 py-2.5 text-sm"
        >
          <span className="min-w-0">
            <span className="tabular font-medium text-foreground">
              {showDay ? `${sastDay(b.starts_at)} ` : ''}
              {sastTime(b.starts_at)}
            </span>{' '}
            <span className="text-foreground">{b.deceased_name}</span>{' '}
            <span className="text-xs text-muted-foreground">{b.reference}</span>
            {b.urgent ? (
              <span className="ml-1 rounded bg-destructive/10 px-1.5 text-[11px] text-destructive">
                urgent
              </span>
            ) : null}
          </span>
          <span className="flex items-center gap-2 text-xs">
            <span
              className={
                b.status === 'requested'
                  ? 'text-amber-700 dark:text-amber-400'
                  : 'text-muted-foreground'
              }
            >
              {b.status === 'requested' ? 'awaiting approval' : 'confirmed'}
            </span>
            {b.site_id ? (
              <Link href={`/cemetery/sites/${b.site_id}`} className="text-primary hover:underline">
                {b.site_reference}
              </Link>
            ) : null}
            <Link href="/cemetery/calendar" className="text-primary hover:underline">
              Calendar
            </Link>
          </span>
        </li>
      ))}
    </ul>
  );
}
