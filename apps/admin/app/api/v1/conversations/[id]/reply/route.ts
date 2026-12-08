import { NextResponse, type NextRequest } from 'next/server';
import { z } from 'zod';
import { getServiceRoleClient } from '@/lib/supabase/server';
import { rateLimitOrRespond } from '@/lib/rateLimit';
import { staffReply } from '@/lib/tenantConversations';
import { errorResponse, readJson, requireUser } from '@/lib/tenantMessagingRoutes';

type RouteParams = { params: Promise<{ id: string }> };

const bodySchema = z.object({ body: z.string().trim().min(1).max(4096) });

/**
 * POST /api/v1/conversations/:id/reply {body} -- a staff member replies to the tenant on WhatsApp. Recorded first
 * (permission-checked in the database), sent only inside Meta's 24-hour window (409 window_closed otherwise). A
 * staff reply takes the conversation over, so the assistant stays quiet while a person handles it.
 */
export async function POST(request: NextRequest, { params }: RouteParams) {
  const { id } = await params;
  const auth = await requireUser();
  if (!auth.ok) return auth.response;
  const limited = await rateLimitOrRespond(`conversation-reply:${auth.user.id}`, 60, 300);
  if (limited) return limited;
  const parsed = bodySchema.safeParse(await readJson(request));
  if (!parsed.success) {
    return NextResponse.json(
      {
        error: { code: 'validation_failed', message: 'Write a reply of up to 4,096 characters.' },
      },
      { status: 400 },
    );
  }
  try {
    const result = await staffReply(auth.supabase, getServiceRoleClient(), {
      conversationId: id,
      body: parsed.data.body,
      userId: auth.user.id,
    });
    return NextResponse.json(result, { status: result.sent ? 201 : 502 });
  } catch (err) {
    return errorResponse(err, 'conversations.reply');
  }
}
