import { NextResponse, type NextRequest } from 'next/server';
import { applyRouteRateLimit } from '@/lib/applyRateLimit';
import { applicationSelfServiceSubmitSchema } from '@propvault/validation';
import { getServerSupabaseClient, getServiceRoleClient } from '@/lib/supabase/server';
import { dispatchEmail } from '@/lib/emailDispatch';
import { safeErrorMessage } from '@/lib/safeError';

type RouteParams = { params: Promise<{ token: string }> };

/**
 * POST /api/v1/apply/:token/submit (Phase 4-7, migration 20260101000132). Public, token-scoped.
 * Idempotent while the application is still invited/submitted/reviewing -- see
 * submit_application_by_token()'s own comment for exactly what it does and does not accept.
 */
export async function POST(request: NextRequest, { params }: RouteParams) {
  const { token } = await params;
  const limited = await applyRouteRateLimit(request, token);
  if (limited) return limited;
  const supabase = await getServerSupabaseClient();

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { error: { code: 'invalid_json', message: 'Request body must be valid JSON.' } },
      { status: 400 },
    );
  }

  const parsed = applicationSelfServiceSubmitSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      {
        error: {
          code: 'validation_failed',
          message: 'Check the highlighted fields.',
          field_errors: parsed.error.flatten().fieldErrors,
        },
      },
      { status: 400 },
    );
  }

  const { data, error } = await supabase
    .rpc('submit_application_by_token', {
      p_token: token,
      p_applicant_name: parsed.data.applicantName,
      p_applicant_email: parsed.data.applicantEmail ?? null,
      p_applicant_phone: parsed.data.applicantPhone ?? null,
      p_date_of_birth: parsed.data.dateOfBirth ?? null,
      p_current_address: parsed.data.currentAddress ?? null,
      p_employment_status: parsed.data.employmentStatus ?? null,
      p_employer_name: parsed.data.employerName ?? null,
      p_monthly_income: parsed.data.monthlyIncome ?? null,
      p_household_size: parsed.data.householdSize ?? null,
      p_applicant_notes: parsed.data.applicantNotes ?? null,
      p_popia_consent: parsed.data.popiaConsent,
      p_whatsapp_consent: parsed.data.whatsappConsent,
      p_whatsapp_phone: parsed.data.whatsappPhone ?? null,
    })
    .single();

  if (error) {
    return NextResponse.json(
      {
        error: {
          code: 'submission_failed',
          message: safeErrorMessage(
            error,
            'Could not submit your application. Please try again, or contact the property manager if this continues.',
            'apply.submit',
          ),
        },
      },
      { status: 500 },
    );
  }

  const row = data as {
    success: boolean;
    error_code: string | null;
    application_id: string | null;
  };
  if (!row.success) {
    const status =
      row.error_code === 'consent_required' || row.error_code === 'name_required' ? 400 : 410;
    return NextResponse.json(
      {
        error: {
          code: row.error_code ?? 'submission_refused',
          message: 'Your application could not be submitted.',
        },
      },
      { status },
    );
  }

  // Confirmation email (Phase G) -- best-effort, never blocks the submission response itself.
  if (row.application_id && parsed.data.applicantEmail) {
    const serviceClient = getServiceRoleClient();
    const { data: application } = await serviceClient
      .from('applications')
      .select(
        'org_id, organizations(trading_name, legal_name), units(unit_label, properties(nickname))',
      )
      .eq('id', row.application_id)
      .maybeSingle();
    const app = application as unknown as {
      org_id: string;
      organizations: { trading_name: string | null; legal_name: string } | null;
      units: { unit_label: string; properties: { nickname: string } | null } | null;
    } | null;
    if (app) {
      await dispatchEmail(serviceClient, {
        orgId: app.org_id,
        toAddress: parsed.data.applicantEmail,
        templateName: 'application_submitted',
        templateVars: {
          orgName:
            app.organizations?.trading_name ?? app.organizations?.legal_name ?? 'The landlord',
          propertyLabel: app.units?.properties?.nickname
            ? `${app.units.properties.nickname} — ${app.units.unit_label}`
            : (app.units?.unit_label ?? 'your rental'),
          applyUrl: `${new URL(request.url).origin}/apply/${token}`,
        },
        relatedEntityType: 'applications',
        relatedEntityId: row.application_id,
        actorUserId: null,
      });
    }
  }

  return NextResponse.json({ applicationId: row.application_id });
}
