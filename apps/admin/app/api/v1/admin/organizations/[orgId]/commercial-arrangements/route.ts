import { NextResponse, type NextRequest } from 'next/server';
import { commercialArrangementApprovalSchema } from '@propvault/validation';
import { getServiceRoleClient } from '@/lib/supabase/server';
import { requireAdminRoleOrRespond } from '@/lib/adminApiAuth';

type RouteParams = { params: Promise<{ orgId: string }> };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface ArrangementRow {
  id: string;
  org_id: string;
  kind: string;
  plan_id: string;
  approval_reference: string;
  notes: string | null;
  starts_on: string;
  ends_on: string;
  approved_by: string | null;
  approved_at: string;
  superseded_at: string | null;
  superseded_by: string | null;
}

function toArrangement(row: ArrangementRow) {
  return {
    id: row.id,
    orgId: row.org_id,
    kind: row.kind,
    planId: row.plan_id,
    approvalReference: row.approval_reference,
    notes: row.notes,
    startsOn: row.starts_on,
    endsOn: row.ends_on,
    approvedBy: row.approved_by,
    approvedAt: row.approved_at,
    supersededAt: row.superseded_at,
    current: row.superseded_at === null,
  };
}

// The database function raises "<code>: <message>"; these are the codes it can raise.
const ERROR_STATUS: Record<string, number> = {
  invalid_kind: 400,
  invalid_approval_reference: 400,
  invalid_notes: 400,
  invalid_end_date: 400,
  plan_not_available: 400,
  organization_not_found: 404,
  organization_archived: 409,
  card_billing_active: 409,
  checkout_pending: 409,
};

/**
 * GET /api/v1/admin/organizations/:orgId/commercial-arrangements -- support_admin+. The arrangement history,
 * newest first (TD-112, migration 244).
 */
export async function GET(_request: NextRequest, { params }: RouteParams) {
  const guard = await requireAdminRoleOrRespond('support_admin');
  if ('response' in guard) return guard.response;
  const { orgId } = await params;
  if (!UUID.test(orgId)) {
    return NextResponse.json(
      { error: { code: 'not_found', message: 'Organisation not found.' } },
      { status: 404 },
    );
  }
  const { data, error } = await getServiceRoleClient()
    .from('organization_commercial_arrangements')
    .select('*')
    .eq('org_id', orgId)
    .order('approved_at', { ascending: false })
    .limit(50);
  if (error) {
    return NextResponse.json(
      { error: { code: 'arrangements_fetch_failed', message: 'Could not load arrangements.' } },
      { status: 500 },
    );
  }
  return NextResponse.json({ arrangements: (data as ArrangementRow[]).map(toArrangement) });
}

/**
 * POST /api/v1/admin/organizations/:orgId/commercial-arrangements -- super_admin only. Records an approved
 * offline commercial arrangement: completes commercial setup without a card, applies the approved plan's
 * limits until the end date, and writes the audit row (all inside approve_offline_commercial_arrangement()).
 * Creates no payment, invoice or card record.
 */
export async function POST(request: NextRequest, { params }: RouteParams) {
  const guard = await requireAdminRoleOrRespond('super_admin');
  if ('response' in guard) return guard.response;
  const { orgId } = await params;
  if (!UUID.test(orgId)) {
    return NextResponse.json(
      { error: { code: 'not_found', message: 'Organisation not found.' } },
      { status: 404 },
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { error: { code: 'invalid_json', message: 'Request body must be valid JSON.' } },
      { status: 400 },
    );
  }
  const parsed = commercialArrangementApprovalSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      {
        error: {
          code: 'validation_failed',
          message: 'Check the highlighted fields.',
          field_errors: parsed.error.flatten().fieldErrors,
        },
      },
      { status: 400 },
    );
  }

  const { data, error } = await getServiceRoleClient().rpc(
    'approve_offline_commercial_arrangement',
    {
      p_org_id: orgId,
      p_kind: parsed.data.kind,
      p_plan_id: parsed.data.planId,
      p_ends_on: parsed.data.endsOn,
      p_approval_reference: parsed.data.approvalReference,
      p_notes: parsed.data.notes ?? null,
      p_actor_user_id: guard.session.authUserId,
    },
  );
  if (error) {
    if (error.code === '42501') {
      return NextResponse.json(
        {
          error: {
            code: 'forbidden',
            message: 'You do not have permission to perform this action.',
          },
        },
        { status: 403 },
      );
    }
    const code = /^([a-z_]+):/.exec(error.message ?? '')?.[1];
    const status = code ? ERROR_STATUS[code] : undefined;
    if (code && status) {
      return NextResponse.json(
        { error: { code, message: error.message.slice(code.length + 1).trim() } },
        { status },
      );
    }
    return NextResponse.json(
      { error: { code: 'arrangement_failed', message: 'The arrangement could not be recorded.' } },
      { status: 500 },
    );
  }
  return NextResponse.json({ arrangement: toArrangement(data as ArrangementRow) }, { status: 201 });
}
