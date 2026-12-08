import { NextResponse, type NextRequest } from 'next/server';
import { z } from 'zod';
import { getServiceRoleClient } from '@/lib/supabase/server';
import { requireAdminRoleOrRespond } from '@/lib/adminApiAuth';
import { writeAuditEvent } from '@/lib/audit';

type RouteParams = { params: Promise<{ orgId: string }> };

const budgetSchema = z
  .object({
    enabled: z.boolean(),
    monthlyAllowanceZar: z.number().min(0).max(1_000_000),
    hardLimitZar: z.number().min(0).max(1_000_000).nullable(),
    requestsPerMinute: z.number().int().min(1).max(10_000),
    requestsPerDay: z.number().int().min(1).max(1_000_000),
    maxOutputTokens: z.number().int().min(64).max(128_000),
    notes: z.string().trim().max(500).nullable().optional(),
  })
  .refine((d) => d.hardLimitZar === null || d.hardLimitZar >= d.monthlyAllowanceZar, {
    message: 'The hard limit cannot be below the allowance',
    path: ['hardLimitZar'],
  });

/** PUT /api/v1/admin/ai-budgets/:orgId — set an organisation's AI fair-use allowance, hard limit and rate limits
 * (super_admin; migration 204). These are NextGen's platform controls, separate from the subscription price. */
export async function PUT(request: NextRequest, { params }: RouteParams) {
  const guard = await requireAdminRoleOrRespond('super_admin');
  if ('response' in guard) return guard.response;
  const { orgId } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(orgId)) {
    return NextResponse.json(
      { error: { code: 'not_found', message: 'Organisation not found.' } },
      { status: 404 },
    );
  }
  const parsed = budgetSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      {
        error: {
          code: 'validation_failed',
          message: 'Check the values.',
          field_errors: parsed.error.flatten().fieldErrors,
        },
      },
      { status: 400 },
    );
  }
  const d = parsed.data;
  const svc = getServiceRoleClient();
  const { error } = await svc.from('ai_org_budgets').upsert({
    org_id: orgId,
    enabled: d.enabled,
    monthly_allowance_zar: d.monthlyAllowanceZar,
    hard_limit_zar: d.hardLimitZar,
    requests_per_minute: d.requestsPerMinute,
    requests_per_day: d.requestsPerDay,
    max_output_tokens: d.maxOutputTokens,
    notes: d.notes ?? null,
    updated_by: guard.session.authUserId,
    updated_at: new Date().toISOString(),
  });
  if (error) {
    return NextResponse.json(
      { error: { code: 'ai_budget_failed', message: 'Could not save the budget.' } },
      { status: 500 },
    );
  }
  await writeAuditEvent(svc, {
    orgId,
    actorUserId: guard.session.authUserId,
    actorType: 'user',
    action: 'ai_budget.updated',
    entityType: 'ai_org_budgets',
    entityId: orgId,
    after: { ...d },
  });
  return NextResponse.json({ ok: true });
}
