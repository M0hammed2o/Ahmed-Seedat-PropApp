import { NextResponse } from 'next/server';
import { getServiceRoleClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';

const DATABASE_TIMEOUT_MS = 3000;

/**
 * GET /api/health (Phase 0, TD-82). For uptime monitors and Render's health check: 200 when the app
 * is serving and its database answers within 3 seconds, 503 otherwise. Public and deliberately
 * minimal -- no version, commit, hostnames, counts or error details (nothing an attacker could use),
 * and never cached. One trivial database round trip (health_check(), migration 190).
 */
export async function GET() {
  const started = Date.now();
  let database: 'ok' | 'unavailable' = 'unavailable';
  try {
    const check = getServiceRoleClient().rpc('health_check');
    const result = await Promise.race([
      check,
      new Promise<{ error: { message: string } }>((resolve) =>
        setTimeout(() => resolve({ error: { message: 'timeout' } }), DATABASE_TIMEOUT_MS),
      ),
    ]);
    database = result.error ? 'unavailable' : 'ok';
  } catch {
    database = 'unavailable';
  }
  const healthy = database === 'ok';
  return NextResponse.json(
    {
      status: healthy ? 'ok' : 'degraded',
      checks: { database },
      responseMs: Date.now() - started,
      time: new Date().toISOString(),
    },
    { status: healthy ? 200 : 503, headers: { 'Cache-Control': 'no-store' } },
  );
}
