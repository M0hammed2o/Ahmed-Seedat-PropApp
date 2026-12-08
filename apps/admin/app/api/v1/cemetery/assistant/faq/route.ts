import { NextResponse, type NextRequest } from 'next/server';
import { z } from 'zod';
import { parseJson } from '@/lib/smartUtility/http';
import { requireCemeteryApi } from '@/lib/cemetery/http';
import { cemeteryDbError } from '@/lib/cemetery/errors';

const schema = z.object({
  topic: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z][a-z0-9_]{2,40}$/, 'Use lower-case letters, digits and _ (e.g. opening_hours)'),
  language: z.string().regex(/^[a-z]{2,3}$/),
  question: z.string().trim().min(3).max(200),
  answer: z.string().trim().min(3).max(700),
  active: z.boolean().default(true),
});

/** POST /api/v1/cemetery/assistant/faq — publish (or withdraw) an approved answer the assistant may give, per language
 * (manager+; migration 212). Saving is the approval and records who approved it. */
export async function POST(request: NextRequest) {
  const auth = await requireCemeteryApi('manage');
  if ('response' in auth) return auth.response;
  const parsed = await parseJson(request, schema);
  if ('response' in parsed) return parsed.response;
  const d = parsed.data;
  const { data, error } = await auth.supabase.rpc('cemetery_save_faq', {
    p_org_id: auth.ctx.orgId,
    p_topic: d.topic,
    p_language: d.language,
    p_question: d.question,
    p_answer: d.answer,
    p_active: d.active,
  });
  if (error) return cemeteryDbError(error, 'Could not save the answer.', 'assistant.faq');
  return NextResponse.json({ faq: { id: data } });
}
