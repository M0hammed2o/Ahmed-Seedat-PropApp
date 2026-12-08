import { NextResponse, type NextRequest } from 'next/server';
import { errorResponse, readJson, requireUser } from '@/lib/tenantMessagingRoutes';
import {
  preferencesUpdateSchema,
  readPreferences,
  writePreferences,
} from '@/lib/tenantCommunicationPreferences';

type RouteParams = { params: Promise<{ id: string }> };

/** GET/PUT /api/v1/tenants/:id/communication-preferences -- staff view and record a tenant's
 * WhatsApp consent, reply language, reminder and assistant switches (migration 221). Reads follow
 * RLS (viewer+ with property access); writes need agent+ with property-manager access, and a
 * consent change recorded by staff needs evidence (enforced by record_tenant_consent()). */
export async function GET(_request: NextRequest, { params }: RouteParams) {
  const { id } = await params;
  const auth = await requireUser();
  if (!auth.ok) return auth.response;
  try {
    const { data: tenant } = await auth.supabase
      .from('tenants')
      .select('id')
      .eq('id', id)
      .maybeSingle();
    if (!tenant) {
      return NextResponse.json(
        { error: { code: 'not_found', message: 'Tenant not found.' } },
        { status: 404 },
      );
    }
    return NextResponse.json({ preferences: await readPreferences(auth.supabase, id) });
  } catch (err) {
    return errorResponse(err, 'tenantCommunicationPreferences.get');
  }
}

export async function PUT(request: NextRequest, { params }: RouteParams) {
  const { id } = await params;
  const auth = await requireUser();
  if (!auth.ok) return auth.response;
  const parsed = preferencesUpdateSchema.safeParse(await readJson(request));
  if (!parsed.success) {
    return NextResponse.json(
      { error: { code: 'validation_failed', message: 'Invalid preferences.' } },
      { status: 400 },
    );
  }
  try {
    const { error } = await writePreferences(auth.supabase, id, parsed.data, 'staff_recorded');
    if (error) {
      const status = error.code === 'not_found' ? 404 : error.code === 'server_error' ? 500 : 400;
      return NextResponse.json({ error }, { status });
    }
    return NextResponse.json({ preferences: await readPreferences(auth.supabase, id) });
  } catch (err) {
    return errorResponse(err, 'tenantCommunicationPreferences.put');
  }
}
