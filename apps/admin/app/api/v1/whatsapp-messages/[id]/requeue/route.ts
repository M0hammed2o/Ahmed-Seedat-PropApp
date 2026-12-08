import { NextResponse, type NextRequest } from 'next/server';
import { errorResponse, requireUser } from '@/lib/tenantMessagingRoutes';

type RouteParams = { params: Promise<{ id: string }> };

const MESSAGES: Record<string, [number, string]> = {
  not_found: [404, 'Message not found.'],
  not_requeueable: [409, 'Only a failed template message can be re-queued.'],
  recipient_opted_out: [409, 'This number has opted out (STOP).'],
  variables_required: [409, 'This message can no longer be re-queued (its details were purged).'],
};

/** POST /api/v1/whatsapp-messages/:id/requeue -- a manager re-queues a dead-lettered template
 * message (whatsapp_requeue_dead_letter: manager+, STOP re-checked, one-per-entity rule kept).
 * The outbox sends it on its next run. */
export async function POST(_request: NextRequest, { params }: RouteParams) {
  const { id } = await params;
  const auth = await requireUser();
  if (!auth.ok) return auth.response;
  try {
    const { data, error } = await auth.supabase.rpc('whatsapp_requeue_dead_letter', {
      p_message_id: id,
    });
    if (error) {
      const key = Object.keys(MESSAGES).find((k) => error.message.includes(k));
      if (key) {
        const [status, message] = MESSAGES[key]!;
        return NextResponse.json({ error: { code: key, message } }, { status });
      }
      if (error.code === '23505') {
        return NextResponse.json(
          {
            error: {
              code: 'already_queued',
              message: 'An equivalent message is already queued or sent.',
            },
          },
          { status: 409 },
        );
      }
      throw new Error(error.message);
    }
    return NextResponse.json({ messageId: data });
  } catch (err) {
    return errorResponse(err, 'whatsappMessages.requeue');
  }
}
