import { NextResponse, type NextRequest } from 'next/server';
import { getServiceRoleClient } from '@/lib/supabase/server';
import { requireOrgRole } from '@/lib/portfolio';
import { loadWhatsAppStatus } from '@/lib/whatsappStatus';
import { errorResponse, requireUser } from '@/lib/tenantMessagingRoutes';

type RouteParams = { params: Promise<{ orgId: string }> };

/** GET /api/v1/organizations/:orgId/whatsapp-status -- what WhatsApp will actually do for this
 * organisation (provider live or mock, which settings are present, template approvals, last 7 days
 * of delivery outcomes, last scheduled-job runs). Manager+. Never returns secret values. */
export async function GET(_request: NextRequest, { params }: RouteParams) {
  const { orgId } = await params;
  const auth = await requireUser();
  if (!auth.ok) return auth.response;
  try {
    if (!(await requireOrgRole(auth.supabase, orgId, 'manager'))) {
      return NextResponse.json(
        { error: { code: 'forbidden', message: 'Managers only.' } },
        { status: 403 },
      );
    }
    return NextResponse.json({ status: await loadWhatsAppStatus(getServiceRoleClient(), orgId) });
  } catch (err) {
    return errorResponse(err, 'whatsappStatus.get');
  }
}
