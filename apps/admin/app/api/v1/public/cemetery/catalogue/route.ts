import { NextResponse, type NextRequest } from 'next/server';
import { getServiceRoleClient } from '@/lib/supabase/server';
import { jsonError } from '@/lib/smartUtility/http';
import { PUBLIC_KEY, allowedOrigin } from '@/lib/cemetery/publicSite';
import { corsHeaders, publicDbError, publicRateLimit } from '@/lib/cemetery/publicServer';

/**
 * GET /api/v1/public/cemetery/catalogue?key=… — what a cemetery has chosen to publish (migration 200): packages
 * priced from the active price book and available-grave counts per section. No personal data, no grave references.
 * Callable from the organisation's own website origins (CORS allow-list); rate-limited per IP, failing closed.
 */
export async function GET(request: NextRequest) {
  const key = request.nextUrl.searchParams.get('key') ?? '';
  if (!PUBLIC_KEY.test(key)) return jsonError(404, 'not_found', 'Not found.');
  const limited = await publicRateLimit(request, 'catalogue');
  if (limited) return limited;
  const service = getServiceRoleClient();
  const { data, error } = await service.rpc('cemetery_public_catalogue', { p_public_key: key });
  if (error) return publicDbError(error, 'catalogue');
  const { data: settings } = await service
    .from('cemetery_public_settings')
    .select('allowed_origins')
    .eq('public_key', key)
    .maybeSingle();
  const origin = allowedOrigin(request.headers.get('origin'), settings?.allowed_origins ?? []);
  return NextResponse.json(data, {
    headers: { ...corsHeaders(origin), 'Cache-Control': 'public, max-age=60' },
  });
}
