import { NextResponse, type NextRequest } from 'next/server';
import { cronSecretMatches } from '@/lib/cronSecret';
import { getAdminServerEnv, getServiceRoleClient } from '@/lib/supabase/server';
import { runOutbox } from '@/lib/cemetery/messaging/service';
import { captureServerError } from '@/lib/errorTracking';

/** POST /api/v1/system/cemetery-outbox — send due cemetery messages (cron, every few minutes; Bearer CRON_JOB_SECRET).
 * Only the mock provider delivers until a real provider integration is verified and CEMETERY_MESSAGING_LIVE=true. */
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
  try {
    const result = await runOutbox(getServiceRoleClient());
    return NextResponse.json({ ok: true, result });
  } catch (err) {
    await captureServerError(err instanceof Error ? err : new Error('cemetery outbox failed'), {
      source: 'job',
      route: 'system/cemetery-outbox',
    });
    return NextResponse.json(
      { ok: false, error: { code: 'outbox_failed', message: 'Outbox run failed.' } },
      { status: 500 },
    );
  }
}
