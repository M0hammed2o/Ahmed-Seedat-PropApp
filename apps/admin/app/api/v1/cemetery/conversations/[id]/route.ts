import { NextResponse, type NextRequest } from 'next/server';
import { z } from 'zod';
import { parseJson } from '@/lib/smartUtility/http';
import { requireCemeteryApi, cemeteryNotFound, UUID } from '@/lib/cemetery/http';
import { cemeteryDbError } from '@/lib/cemetery/errors';

type RouteParams = { params: Promise<{ id: string }> };
const schema = z.object({
  state: z.enum(['assistant', 'handover', 'closed']).optional().nullable(),
  assignedTo: z.guid().optional().nullable(),
  language: z.enum(['en', 'zu']).optional().nullable(),
});

/** PATCH /api/v1/cemetery/conversations/:id — take over from the assistant, hand back, close, assign or set the
 * language (manager+). */
export async function PATCH(request: NextRequest, { params }: RouteParams) {
  const { id } = await params;
  if (!UUID.test(id)) return cemeteryNotFound('Conversation');
  const auth = await requireCemeteryApi('manage');
  if ('response' in auth) return auth.response;
  const parsed = await parseJson(request, schema);
  if ('response' in parsed) return parsed.response;
  const { error } = await auth.supabase.rpc('cemetery_set_conversation', {
    p_conversation_id: id,
    p_state: parsed.data.state ?? null,
    p_assigned_to: parsed.data.assignedTo ?? null,
    p_language: parsed.data.language ?? null,
  });
  if (error)
    return cemeteryDbError(error, 'Could not update the conversation.', 'conversations.update');
  return NextResponse.json({ updated: true });
}
