import { NextResponse, type NextRequest } from 'next/server';
import { parseJson } from '@/lib/smartUtility/http';
import { requireCemeteryApi, cemeteryNotFound, UUID } from '@/lib/cemetery/http';
import { cemeteryDbError } from '@/lib/cemetery/errors';
import { taskUpdateSchema } from '@/lib/cemetery/scheduling';

type RouteParams = { params: Promise<{ id: string }> };

/** PATCH /api/v1/cemetery/tasks/:id — change status or assignee. Managers may change any task; other cemetery staff
 * may only mark their own task done (enforced in the database). */
export async function PATCH(request: NextRequest, { params }: RouteParams) {
  const { id } = await params;
  if (!UUID.test(id)) return cemeteryNotFound('Task');
  const auth = await requireCemeteryApi('read');
  if ('response' in auth) return auth.response;
  const parsed = await parseJson(request, taskUpdateSchema);
  if ('response' in parsed) return parsed.response;
  const d = parsed.data;
  const { error } = await auth.supabase.rpc('cemetery_update_task', {
    p_task_id: id,
    p_status: d.status ?? null,
    p_assigned_to: d.assignedTo ?? null,
    p_clear_assignee: d.clearAssignee,
  });
  if (error) return cemeteryDbError(error, 'Could not update the task.', 'tasks.update');
  return NextResponse.json({ updated: true });
}
