import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { PUBLIC_KEY } from '@/lib/cemetery/publicSite';
import { getServiceRoleClient } from '@/lib/supabase/server';
import { HolderPortal } from '@/components/cemetery/public/HolderPortal';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = {
  title: 'Rights-holder portal',
  robots: { index: false, follow: false },
};

/**
 * GET /c/:key/portal — rights-holder portal (migration 201): sign in with the recorded phone or e-mail, a grave
 * reference and a one-time code, then see your own graves, invoices, payments and issued documents. 404 unless the
 * organisation has switched the portal on.
 */
export default async function HolderPortalPage({ params }: { params: Promise<{ key: string }> }) {
  const { key } = await params;
  if (!PUBLIC_KEY.test(key)) notFound();
  const { data, error } = await getServiceRoleClient().rpc('cemetery_public_catalogue', {
    p_public_key: key,
  });
  if (error || !(data as { portal_enabled?: boolean } | null)?.portal_enabled) notFound();
  return (
    <main className="mx-auto max-w-3xl px-4 py-8">
      <HolderPortal publicKey={key} />
    </main>
  );
}
