import { NextResponse, type NextRequest } from 'next/server';
import { parseJson } from '@/lib/smartUtility/http';
import { requireCemeteryApi } from '@/lib/cemetery/http';
import { cemeteryDbError } from '@/lib/cemetery/errors';
import { taskCreateSchema } from '@/lib/cemetery/scheduling';

/** POST /api/v1/cemetery/tasks — create a staff task, optionally assigned and linked to a booking (manager+). */
export async function POST(request: NextRequest) {
  const auth = await requireCemeteryApi('manage');
  if ('response' in auth) return auth.response;
  const parsed = await parseJson(request, taskCreateSchema);
  if ('response' in parsed) return parsed.response;
  const d = parsed.data;
  const { data, error } = await auth.supabase.rpc('cemetery_save_task', {
    p_cemetery_id: d.cemeteryId,
    p_title: d.title,
    p_due_at: d.dueAt,
    p_kind: d.kind,
    p_assigned_to: d.assignedTo ?? null,
    p_booking_id: d.bookingId ?? null,
    p_notes: d.notes,
  });
  if (error) return cemeteryDbError(error, 'Could not create the task.', 'tasks.create');
  return NextResponse.json({ task: { id: data } }, { status: 201 });
}
