import { NextResponse, type NextRequest } from 'next/server';
import { resolveTenantSession } from '@/lib/tenantSession';
import { errorResponse, readJson, requireUser } from '@/lib/tenantMessagingRoutes';
import {
  preferencesUpdateSchema,
  readPreferences,
  writePreferences,
} from '@/lib/tenantCommunicationPreferences';

/** GET/PUT /api/v1/tenant-portal/communication-preferences -- the signed-in tenant's own WhatsApp
 * consent and preferences (migration 221). The tenant id comes from the session, never the request. */
export async function GET() {
  const auth = await requireUser();
  if (!auth.ok) return auth.response;
  const session = await resolveTenantSession();
  if (!session) {
    return NextResponse.json(
      { error: { code: 'not_a_tenant', message: 'This account has no tenant identity.' } },
      { status: 403 },
    );
  }
  try {
    return NextResponse.json({
      preferences: await readPreferences(auth.supabase, session.tenantId),
    });
  } catch (err) {
    return errorResponse(err, 'tenantPortal.communicationPreferences.get');
  }
}

export async function PUT(request: NextRequest) {
  const auth = await requireUser();
  if (!auth.ok) return auth.response;
  const session = await resolveTenantSession();
  if (!session) {
    return NextResponse.json(
      { error: { code: 'not_a_tenant', message: 'This account has no tenant identity.' } },
      { status: 403 },
    );
  }
  const parsed = preferencesUpdateSchema.safeParse(await readJson(request));
  if (!parsed.success || parsed.data.consent?.evidence) {
    return NextResponse.json(
      { error: { code: 'validation_failed', message: 'Invalid preferences.' } },
      { status: 400 },
    );
  }
  try {
    const { error } = await writePreferences(
      auth.supabase,
      session.tenantId,
      parsed.data,
      'tenant_portal',
    );
    if (error) {
      return NextResponse.json({ error }, { status: error.code === 'server_error' ? 500 : 400 });
    }
    return NextResponse.json({
      preferences: await readPreferences(auth.supabase, session.tenantId),
    });
  } catch (err) {
    return errorResponse(err, 'tenantPortal.communicationPreferences.put');
  }
}
