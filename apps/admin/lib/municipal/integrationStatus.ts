import 'server-only';
import { resolveDocumentIntelligence } from '@/lib/providers/documentIntelligence';
import { resolveMalwareScanner } from '@/lib/providers/malwareScan';
import { getServiceRoleClient } from '@/lib/supabase/server';

// Reads configuration only: no document is scanned, read or sent to OCR here.
/**
 * What is actually configured for this deployment and account -- shown so nobody assumes automation
 * that is not there. No secret values are returned; the inbound address only to utility writers.
 */
export async function integrationStatus(
  account: { id: string; municipality_code: string; statement_sender_domains: string[] },
  canWrite: boolean,
) {
  const ocr = resolveDocumentIntelligence().status;
  const scanner = resolveMalwareScanner().status;
  const inboundSecret = Boolean(process.env.MUNICIPAL_INBOUND_WEBHOOK_SECRET);
  const inboundDomain = process.env.MUNICIPAL_INBOUND_DOMAIN?.trim() || null;
  let inboundAddress: string | null = null;
  if (canWrite && inboundSecret && inboundDomain) {
    // Only the token (never the account number) -- a bearer secret, shown to utility writers only.
    const { data: ref } = await getServiceRoleClient()
      .from('municipal_accounts')
      .select('inbound_token')
      .eq('id', account.id)
      .single();
    const token = (ref as { inbound_token?: string } | null)?.inbound_token;
    if (token) inboundAddress = `statements+${token}@${inboundDomain}`;
  }
  const { data: tariffs } = await getServiceRoleClient()
    .from('municipal_tariff_schedules')
    .select('service, tariff_code, effective_from, effective_to, verified_at')
    .eq('municipality_code', account.municipality_code);
  return {
    // 'real' = a configured provider; 'mock' = development stand-in (never parsed into figures);
    // 'unavailable' = not configured.
    ocr,
    malwareScanner: scanner,
    uploadsAccepted: scanner === 'real' || scanner === 'mock',
    inboundEmail: inboundSecret && inboundDomain ? 'configured' : 'not_configured',
    inboundAddress,
    verifiedSenderDomains: account.statement_sender_domains ?? [],
    municipalApi: 'none', // no municipality API is integrated or has been verified
    tariffSchedules: {
      verified: (tariffs ?? []).filter((t) => t.verified_at).length,
      unverified: (tariffs ?? []).filter((t) => !t.verified_at).length,
      items: (tariffs ?? []).map((t) => ({
        service: t.service,
        tariffCode: t.tariff_code,
        effectiveFrom: t.effective_from,
        effectiveTo: t.effective_to,
        verified: Boolean(t.verified_at),
      })),
    },
  };
}
