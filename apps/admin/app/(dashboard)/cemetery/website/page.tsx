import Link from 'next/link';
import { notFound } from 'next/navigation';
import { PageHeader } from '@/components/ui/PageHeader';
import { Panel } from '@/components/ui/Panel';
import {
  EnquiryActions,
  RotateKeyButton,
  WebsiteSettingsForm,
  type SettingsValue,
} from '@/components/cemetery/website/WebsiteForms';
import { getServerSupabaseClient } from '@/lib/supabase/server';
import { getCemeteryContext } from '@/lib/cemetery/access';
import { formatDate } from '@/lib/cemetery/terms';

export const dynamic = 'force-dynamic';

type Enquiry = {
  id: string;
  reference: string;
  kind: 'enquiry' | 'reservation_request';
  full_name: string;
  phone_e164: string | null;
  email: string | null;
  preferred_channel: string;
  message: string | null;
  package_code: string | null;
  graves_wanted: number | null;
  cemetery_id: string | null;
  section_id: string | null;
  status: string;
  staff_note: string | null;
  purchaser_id: string | null;
  created_at: string;
};

const STATUS_LABEL: Record<string, string> = {
  new: 'New',
  in_progress: 'Working on it',
  converted: 'Converted',
  closed: 'Closed',
  spam: 'Spam',
};

/**
 * GET /cemetery/website — the public website connection and holder portal (migrations 200/201): what is published,
 * the website key and links, and the enquiries and reservation requests that came in. Every switch defaults to off.
 */
export default async function CemeteryWebsitePage({
  searchParams,
}: {
  searchParams: Promise<{ show?: string }>;
}) {
  const ctx = await getCemeteryContext();
  if (!ctx) notFound();
  const { show } = await searchParams;
  const open = show !== 'all';
  const supabase = await getServerSupabaseClient();
  let enquiriesQuery = supabase
    .from('cemetery_public_enquiries')
    .select(
      'id, reference, kind, full_name, phone_e164, email, preferred_channel, message, package_code, graves_wanted, cemetery_id, section_id, status, staff_note, purchaser_id, created_at',
    )
    .order('created_at', { ascending: false })
    .limit(200);
  if (open) enquiriesQuery = enquiriesQuery.in('status', ['new', 'in_progress']);
  const [settingsRes, cemeteriesRes, enquiriesRes, holdersRes, sectionsRes] = await Promise.all([
    supabase.from('cemetery_public_settings').select('*').eq('org_id', ctx.orgId).maybeSingle(),
    supabase.from('cemeteries').select('id, name').order('name'),
    enquiriesQuery,
    supabase
      .from('cemetery_purchasers')
      .select('id, full_name')
      .is('archived_at', null)
      .order('full_name')
      .limit(2000),
    supabase.from('cemetery_sections').select('id, code, name'),
  ]);
  if (enquiriesRes.error)
    throw new Error(`Failed to load enquiries: ${enquiriesRes.error.message}`);
  const settings = settingsRes.data as (SettingsValue & { public_key: string }) | null;
  const enquiries = (enquiriesRes.data ?? []) as Enquiry[];
  const holders = holdersRes.data ?? [];
  const cemeteries = cemeteriesRes.data ?? [];
  const cemeteryName = new Map(cemeteries.map((c) => [c.id, c.name]));
  const sectionName = new Map((sectionsRes.data ?? []).map((s) => [s.id, `${s.code} · ${s.name}`]));
  const holderName = new Map(holders.map((h) => [h.id, h.full_name]));

  return (
    <div className="space-y-5 animate-rise">
      <PageHeader
        title="Website and portal"
        subtitle="What your public website may show, enquiries and reservation requests from it, and the rights-holder portal."
      />

      <Panel
        title={`Enquiries and reservation requests${open ? ' (open)' : ''}`}
        bodyClassName="p-0"
        actions={
          <Link
            href={open ? '/cemetery/website?show=all' : '/cemetery/website'}
            className="text-xs text-primary hover:underline"
          >
            {open ? 'Show all' : 'Show open only'}
          </Link>
        }
      >
        {enquiries.length === 0 ? (
          <p className="px-5 py-6 text-sm text-muted-foreground">
            {open ? 'No open enquiries.' : 'No enquiries yet.'}
          </p>
        ) : (
          <ul className="divide-y divide-border">
            {enquiries.map((e) => (
              <li
                key={e.id}
                className="grid gap-3 px-5 py-3 text-sm md:grid-cols-[1fr_minmax(0,22rem)]"
              >
                <div className="min-w-0 space-y-0.5">
                  <p>
                    <span className="font-medium text-foreground">{e.full_name}</span>{' '}
                    <span className="text-xs text-muted-foreground">
                      {e.reference} ·{' '}
                      {e.kind === 'reservation_request' ? 'Reservation request' : 'Enquiry'} ·{' '}
                      {formatDate(e.created_at)}
                    </span>
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {[e.phone_e164, e.email].filter(Boolean).join(' · ')} · prefers{' '}
                    {e.preferred_channel}
                  </p>
                  {e.cemetery_id || e.package_code || e.graves_wanted ? (
                    <p className="text-xs text-muted-foreground">
                      {[
                        e.cemetery_id ? cemeteryName.get(e.cemetery_id) : null,
                        e.section_id ? `Section ${sectionName.get(e.section_id) ?? ''}` : null,
                        e.package_code ? `Package ${e.package_code}` : null,
                        e.graves_wanted ? `${e.graves_wanted} grave(s)` : null,
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </p>
                  ) : null}
                  {e.message ? (
                    <p className="whitespace-pre-line text-foreground">{e.message}</p>
                  ) : null}
                  {e.staff_note ? (
                    <p className="text-xs italic text-muted-foreground">Note: {e.staff_note}</p>
                  ) : null}
                  <p className="text-xs">
                    <span className="rounded bg-muted px-1.5 py-0.5">
                      {STATUS_LABEL[e.status] ?? e.status}
                    </span>
                    {e.purchaser_id ? (
                      <Link
                        href={`/cemetery/purchasers/${e.purchaser_id}`}
                        className="ml-2 text-primary hover:underline"
                      >
                        {holderName.get(e.purchaser_id) ?? 'Rights holder'}
                      </Link>
                    ) : null}
                  </p>
                </div>
                {ctx.canManage && (e.status === 'new' || e.status === 'in_progress') ? (
                  <EnquiryActions id={e.id} holders={holders} />
                ) : null}
              </li>
            ))}
          </ul>
        )}
        <p className="border-t border-border px-5 py-2.5 text-[11px] text-muted-foreground">
          A reservation request does not reserve a grave. To act on it, reserve or sell the grave
          from its page, then mark the request converted.{' '}
          <Link href="/cemetery/purchasers/new" className="text-primary hover:underline">
            Add a rights holder
          </Link>
        </p>
      </Panel>

      <Panel title="Website key and links" bodyClassName="p-5">
        {settings ? (
          <div className="space-y-3 text-sm">
            <div className="flex flex-wrap items-center gap-3">
              <code className="break-all rounded bg-muted px-2 py-1 text-xs">
                {settings.public_key}
              </code>
              {ctx.canManage ? <RotateKeyButton /> : null}
            </div>
            <ul className="space-y-1 text-xs">
              <li>
                Hosted enquiry page:{' '}
                <Link
                  href={`/c/${settings.public_key}`}
                  className="text-primary hover:underline"
                  target="_blank"
                >
                  /c/{settings.public_key.slice(0, 8)}…
                </Link>
              </li>
              <li>
                Rights-holder portal:{' '}
                <Link
                  href={`/c/${settings.public_key}/portal`}
                  className="text-primary hover:underline"
                  target="_blank"
                >
                  /c/{settings.public_key.slice(0, 8)}…/portal
                </Link>
              </li>
              <li className="text-muted-foreground">
                Website developers: GET /api/v1/public/cemetery/catalogue?key=… and POST
                /api/v1/public/cemetery/enquiries (see
                docs/cemetery-v2/PUBLIC_WEBSITE_AND_PORTAL.md).
              </li>
            </ul>
            <div className="space-y-1" data-testid="website-embed">
              <p className="text-xs font-medium">Add to your existing website</p>
              <p className="text-xs text-muted-foreground">
                Paste this where the prices, availability and enquiry form should appear. Add your
                website&apos;s address (for example https://www.example.co.za) to &ldquo;Website
                addresses allowed to call the API&rdquo; below, or the widget is refused.
              </p>
              <pre className="overflow-x-auto rounded bg-muted px-2 py-1 text-xs">
                {`<div id="cemetery-widget"></div>\n<script src="${(process.env.NEXT_PUBLIC_APP_URL ?? '').replace(/\/$/, '')}/embed/cemetery-widget.js"\n  data-key="${settings.public_key}" data-target="cemetery-widget"\n  data-show="prices,availability,enquiry,portal" defer></script>`}
              </pre>
            </div>
            {!settings.enabled ? (
              <p className="text-xs text-amber-700 dark:text-amber-400">
                The website connection is switched off: the key answers “not found”.
              </p>
            ) : null}
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">
            Save the settings below to create a website key.
          </p>
        )}
      </Panel>

      <Panel title="Settings" bodyClassName="p-5">
        <WebsiteSettingsForm initial={settings} cemeteries={cemeteries} canManage={ctx.canManage} />
      </Panel>
    </div>
  );
}
