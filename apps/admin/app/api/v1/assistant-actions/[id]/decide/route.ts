import { NextResponse, type NextRequest } from 'next/server';
import { z } from 'zod';
import { getServiceRoleClient } from '@/lib/supabase/server';
import { decideAction } from '@/lib/tenantConversations';
import { errorResponse, readJson, requireUser } from '@/lib/tenantMessagingRoutes';

type RouteParams = { params: Promise<{ id: string }> };

const bodySchema = z
  .object({
    approve: z.boolean(),
    /** Optional for an inspection request: approving with a date schedules it and tells the tenant. */
    scheduledAt: z.string().datetime({ offset: true }).optional(),
  })
  .strict();

/** POST /api/v1/assistant-actions/:id/decide {approve} -- a manager approves or rejects a proposed action. Manager+
 * with property-manager access to the tenant (assistant_action_decide). An approved action is executed straight
 * away through the normal service code; the response says whether that succeeded. */
export async function POST(request: NextRequest, { params }: RouteParams) {
  const { id } = await params;
  const auth = await requireUser();
  if (!auth.ok) return auth.response;
  const parsed = bodySchema.safeParse(await readJson(request));
  if (!parsed.success) {
    return NextResponse.json(
      {
        error: {
          code: 'validation_failed',
          message: 'Send {"approve": true} or {"approve": false}.',
        },
      },
      { status: 400 },
    );
  }
  try {
    const outcome = await decideAction(auth.supabase, getServiceRoleClient(), {
      actionId: id,
      approve: parsed.data.approve,
      userId: auth.user.id,
      scheduledAt: parsed.data.scheduledAt ?? null,
    });
    return NextResponse.json(outcome);
  } catch (err) {
    return errorResponse(err, 'assistantActions.decide');
  }
}
