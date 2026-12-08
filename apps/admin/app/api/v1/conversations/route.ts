import { NextResponse, type NextRequest } from 'next/server';
import { listConversations } from '@/lib/tenantConversations';
import { errorResponse, requireUser } from '@/lib/tenantMessagingRoutes';

/**
 * GET /api/v1/conversations?orgId=&state= -- the staff inbox of tenant WhatsApp conversations (migration 219).
 * Read through the caller's own client: RLS shows only conversations with tenants on properties they can access.
 */
export async function GET(request: NextRequest) {
  const auth = await requireUser();
  if (!auth.ok) return auth.response;
  const url = new URL(request.url);
  const state = url.searchParams.get('state');
  if (state && !['assistant', 'handover', 'closed'].includes(state)) {
    return NextResponse.json(
      { error: { code: 'validation_failed', message: 'Unknown state.' } },
      { status: 400 },
    );
  }
  try {
    const conversations = await listConversations(auth.supabase, {
      orgId: url.searchParams.get('orgId'),
      state,
      limit: Number(url.searchParams.get('limit') ?? 50) || 50,
    });
    return NextResponse.json({ conversations });
  } catch (err) {
    return errorResponse(err, 'conversations.list');
  }
}
