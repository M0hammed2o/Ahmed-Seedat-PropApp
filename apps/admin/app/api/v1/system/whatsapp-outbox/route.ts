import { NextResponse, type NextRequest } from 'next/server';
import { cronSecretMatches } from '@/lib/cronSecret';
import { getAdminServerEnv, getServiceRoleClient } from '@/lib/supabase/server';
import { processWhatsAppOutbox } from '@/lib/whatsappOutbox';
import { checkJobHealth, withJobRun } from '@/lib/systemJobRuns';

/**
 * POST /api/v1/system/whatsapp-outbox -- retry queued WhatsApp messages and run the job-health
 * check (migration 221). Scheduled every 5 minutes (Bearer CRON_JOB_SECRET), alongside the
 * existing cemetery-outbox cron. With the mock provider (no WHATSAPP_* configuration) nothing
 * leaves the server.
 */
export async function POST(request: NextRequest) {
  const env = getAdminServerEnv();
  const header = request.headers.get('authorization');
  const bearer = header?.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : null;
  if (!cronSecretMatches(bearer, env.CRON_JOB_SECRET)) {
    return NextResponse.json(
      { error: { code: 'unauthorized', message: 'Unauthorized.' } },
      { status: 401 },
    );
  }
  const svc = getServiceRoleClient();
  try {
    const result = await withJobRun(svc, 'whatsapp-outbox', async () => {
      const outbox = await processWhatsAppOutbox(svc);
      const health = await checkJobHealth(svc);
      // Retention: dead-letter payloads older than 30 days (migration 221).
      const { data: purged } = await svc.rpc('whatsapp_purge_old_payloads');
      return { outbox, health, payloadsPurged: (purged as number | null) ?? 0 };
    });
    return NextResponse.json({ ok: true, result });
  } catch {
    // Already recorded and reported by withJobRun.
    return NextResponse.json(
      { ok: false, error: { code: 'outbox_failed', message: 'Outbox run failed.' } },
      { status: 500 },
    );
  }
}
