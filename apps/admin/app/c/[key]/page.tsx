import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { getServiceRoleClient } from '@/lib/supabase/server';
import { PUBLIC_KEY, type PublicCatalogue } from '@/lib/cemetery/publicSite';
import { formatZar } from '@/lib/cemetery/terms';
import { PublicEnquiryForm } from '@/components/cemetery/public/PublicEnquiryForm';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = {
  title: 'Cemetery enquiries',
  robots: { index: false, follow: false },
};

const SITE_TYPE: Record<string, string> = {
  single: 'single',
  double: 'double',
  child: 'child',
  cremation: 'cremation',
};

/**
 * GET /c/:key — the hosted public page for one cemetery organisation (migration 200): published packages, available
 * grave counts and the enquiry / reservation-request form. Exists only while the organisation has its website
 * connection switched on; otherwise 404. No personal data is shown.
 */
export default async function PublicCemeteryPage({ params }: { params: Promise<{ key: string }> }) {
  const { key } = await params;
  if (!PUBLIC_KEY.test(key)) notFound();
  const { data, error } = await getServiceRoleClient().rpc('cemetery_public_catalogue', {
    p_public_key: key,
  });
  if (error || !data) notFound();
  const cat = data as PublicCatalogue;

  return (
    <main className="mx-auto max-w-3xl space-y-6 px-4 py-8">
      <header className="space-y-1">
        <h1 className="font-display text-2xl font-bold text-foreground">Cemetery enquiries</h1>
        <p className="text-sm text-muted-foreground">
          Prices and availability as published by the cemetery. Staff will contact you to confirm
          everything.
        </p>
      </header>

      {cat.cemeteries.map((c) => (
        <section key={c.id} className="panel space-y-4 p-5">
          <h2 className="font-display text-lg font-semibold text-foreground">
            {c.name}
            {c.city ? (
              <span className="ml-2 text-sm font-normal text-muted-foreground">{c.city}</span>
            ) : null}
          </h2>
          {c.packages ? (
            c.packages.length === 0 ? (
              <p className="text-sm text-muted-foreground">Prices are available on request.</p>
            ) : (
              <ul className="grid gap-3 sm:grid-cols-2">
                {c.packages.map((p) => (
                  <li key={p.code} className="rounded-lg border border-border p-3">
                    <p className="font-medium text-foreground">{p.name}</p>
                    {p.description ? (
                      <p className="text-xs text-muted-foreground">{p.description}</p>
                    ) : null}
                    <p className="tabular mt-1 text-lg font-semibold text-foreground">
                      {formatZar(Number(p.total), { cents: true })}
                    </p>
                    <p className="text-[11px] text-muted-foreground">
                      {p.vat_included ? 'Including VAT' : 'No VAT charged'}
                    </p>
                    <ul className="mt-1 space-y-0.5 text-xs text-muted-foreground">
                      {p.lines.map((l, i) => (
                        <li key={i} className="flex justify-between gap-2">
                          <span>{l.name}</span>
                          <span className="tabular">
                            {formatZar(Number(l.amount), { cents: true })}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </li>
                ))}
              </ul>
            )
          ) : null}
          {c.sections ? (
            <div>
              <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                Available graves
              </h3>
              <ul className="mt-1 divide-y divide-border text-sm">
                {c.sections.map((s) => (
                  <li key={s.code} className="flex flex-wrap justify-between gap-2 py-1.5">
                    <span className="text-foreground">{s.name}</span>
                    <span className="tabular text-muted-foreground">
                      {s.available} available
                      {Object.keys(s.by_type).length > 1
                        ? ` (${Object.entries(s.by_type)
                            .map(([t, n]) => `${n} ${SITE_TYPE[t] ?? t}`)
                            .join(', ')})`
                        : ''}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </section>
      ))}

      {cat.accepts_enquiries || cat.accepts_reservation_requests ? (
        <section className="panel p-5">
          <PublicEnquiryForm
            publicKey={key}
            consentText={cat.consent_text ?? ''}
            acceptsEnquiries={cat.accepts_enquiries}
            acceptsReservations={cat.accepts_reservation_requests}
            cemeteries={cat.cemeteries.map((c) => ({
              id: c.id,
              name: c.name,
              sections: (c.sections ?? []).map((s) => ({ code: s.code, name: s.name })),
              packages: (c.packages ?? []).map((p) => ({ code: p.code, name: p.name })),
            }))}
          />
        </section>
      ) : null}

      {cat.portal_enabled ? (
        <p className="text-center text-sm">
          Already a rights holder?{' '}
          <Link href={`/c/${key}/portal`} className="text-primary hover:underline">
            Sign in to see your graves and statements
          </Link>
        </p>
      ) : null}
    </main>
  );
}
