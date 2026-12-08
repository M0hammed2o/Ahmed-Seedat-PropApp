import { NextResponse, type NextRequest } from 'next/server';
import { z } from 'zod';
import { getConversationDetail, setConversationState } from '@/lib/tenantConversations';
import { errorResponse, readJson, requireUser } from '@/lib/tenantMessagingRoutes';

type RouteParams = { params: Promise<{ id: string }> };

/** GET /api/v1/conversations/:id -- the full thread (messages both ways, the assistant's intents) and its actions. */
export async function GET(_request: NextRequest, { params }: RouteParams) {
  const { id } = await params;
  const auth = await requireUser();
  if (!auth.ok) return auth.response;
  try {
    return NextResponse.json(await getConversationDetail(auth.supabase, id));
  } catch (err) {
    return errorResponse(err, 'conversations.get');
  }
}

const patchSchema = z.object({ state: z.enum(['assistant', 'handover', 'closed']) });

/** PATCH /api/v1/conversations/:id {state} -- take over (handover), hand back to the assistant, or close.
 * Agent+ with property-manager access to the tenant (tenant_conversation_set_state checks it). */
export async function PATCH(request: NextRequest, { params }: RouteParams) {
  const { id } = await params;
  const auth = await requireUser();
  if (!auth.ok) return auth.response;
  const parsed = patchSchema.safeParse(await readJson(request));
  if (!parsed.success) {
    return NextResponse.json(
      {
        error: {
          code: 'validation_failed',
          message: 'Give a state: assistant, handover or closed.',
        },
      },
      { status: 400 },
    );
  }
  try {
    const conversation = await setConversationState(auth.supabase, id, parsed.data.state);
    return NextResponse.json({ conversation });
  } catch (err) {
    return errorResponse(err, 'conversations.patch');
  }
}
