// Data layer for the provisioning tool. Every read and write goes through a client produced by
// createGuardedClient() (guards.mjs), so this file cannot send email or touch billing even by
// mistake. Each function is a single, small PostgREST/GoTrue call so the engine can stay
// idempotent step by step.

const IN_FLIGHT = ['pending', 'pending_send_failed', 'awaiting_activation'];
export const PROVISIONING_MARKER_ACTION = 'provisioning.organization_created';
export const TOOL_DISPLAY_NAME = 'Proplyst provisioning tool';

function check(result, what) {
  if (result.error) {
    const err = new Error(`${what}: ${result.error.message ?? result.error}`);
    err.cause = result.error;
    throw err;
  }
  return result.data;
}

export function createSupabaseStore(client) {
  return {
    /** Map of lower-cased email -> { id, email, emailConfirmedAt } for every auth user. */
    async loadUsersByEmail() {
      const byEmail = new Map();
      const perPage = 1000;
      for (let page = 1; page < 1000; page += 1) {
        const data = check(await client.auth.admin.listUsers({ page, perPage }), 'list users');
        const users = data?.users ?? [];
        for (const user of users) {
          if (!user.email) continue;
          byEmail.set(user.email.toLowerCase(), {
            id: user.id,
            email: user.email.toLowerCase(),
            emailConfirmedAt: user.email_confirmed_at ?? null,
          });
        }
        if (users.length < perPage) break;
      }
      return byEmail;
    },

    /** No password and not confirmed: GoTrue's admin create never sends mail. */
    async createUnconfirmedUser(email) {
      const data = check(
        await client.auth.admin.createUser({ email, email_confirm: false }),
        'create user',
      );
      return {
        id: data.user.id,
        email: data.user.email.toLowerCase(),
        emailConfirmedAt: data.user.email_confirmed_at ?? null,
      };
    },

    async generateInviteLink(email, redirectTo) {
      const data = check(
        await client.auth.admin.generateLink({ type: 'invite', email, options: { redirectTo } }),
        'generate activation link',
      );
      if (!data?.properties?.hashed_token || !data.user?.id) {
        throw new Error('generate activation link: no token returned');
      }
      return { userId: data.user.id, hashedToken: data.properties.hashed_token };
    },

    async getOrganisation(orgId) {
      return check(
        await client
          .from('organizations')
          .select(
            'id, legal_name, trading_name, org_type, status, utilities_enabled, commercial_setup_required, commercial_setup_completed_at, trial_ends_at',
          )
          .eq('id', orgId)
          .maybeSingle(),
        'read organisation',
      );
    },

    /** Case-insensitive exact match on the trimmed legal name. */
    async findOrganisationsByLegalName(legalName) {
      // ilike narrows the candidates server-side (PostgREST also treats '*' as a wildcard, so it
      // may over-match); the exact comparison below is what decides.
      const wanted = legalName.trim();
      const pattern = wanted.replace(/[\\%_]/g, (c) => `\\${c}`);
      const rows = check(
        await client.from('organizations').select('id, legal_name').ilike('legal_name', pattern),
        'search organisations by name',
      );
      return (rows ?? []).filter(
        (row) => String(row.legal_name).trim().toLowerCase() === wanted.toLowerCase(),
      );
    },

    /** Ids of organisations where this user is the active principal. */
    async listPrincipalOrganisations(userId) {
      const rows = check(
        await client
          .from('organization_members')
          .select('org_id, role, status')
          .eq('user_id', userId)
          .eq('role', 'principal')
          .eq('status', 'active'),
        'read principal memberships',
      );
      return (rows ?? []).map((row) => row.org_id);
    },

    async insertOrganisation({ id, legalName, tradingName, orgType, commercialSetupRequired }) {
      return check(
        await client
          .from('organizations')
          .insert({
            id,
            legal_name: legalName,
            trading_name: tradingName ?? null,
            org_type: orgType,
            // Only ever sent as true (gated, as create_organization() does). Omitted = the column
            // default (false), used only for an explicitly approved plan.
            ...(commercialSetupRequired ? { commercial_setup_required: true } : {}),
          })
          .select('id')
          .single(),
        'create organisation',
      );
    },

    async insertAuditEvent(row) {
      check(
        await client.from('audit_events').insert({
          actor_type: 'system',
          actor_user_id: null,
          actor_display_name: TOOL_DISPLAY_NAME,
          ...row,
        }),
        'write audit event',
      );
    },

    async countOrganisationMarkers(orgId) {
      const rows = check(
        await client
          .from('audit_events')
          .select('id')
          .eq('org_id', orgId)
          .eq('action', PROVISIONING_MARKER_ACTION),
        'read organisation audit events',
      );
      return rows.length;
    },

    async listMembers(orgId) {
      return check(
        await client
          .from('organization_members')
          .select('user_id, role, status, property_access_mode')
          .eq('org_id', orgId),
        'read members',
      );
    },

    async insertMember(row) {
      check(await client.from('organization_members').insert(row), 'create membership');
    },

    async countChartOfAccounts(orgId) {
      const rows = check(
        await client.from('chart_of_accounts').select('id').eq('org_id', orgId),
        'read chart of accounts',
      );
      return rows.length;
    },

    async seedChartOfAccounts(orgId) {
      check(
        await client.rpc('seed_chart_of_accounts', { p_org_id: orgId }),
        'seed chart of accounts',
      );
    },

    async listProvisions(orgId) {
      return check(
        await client
          .from('organization_staff_provisions')
          .select(
            'id, email, full_name, role, property_access_mode, auth_user_id, status, expires_at, resend_count',
          )
          .eq('org_id', orgId),
        'read staff provisions',
      );
    },

    async listProvisionProperties(provisionId) {
      return check(
        await client
          .from('organization_staff_provision_properties')
          .select('property_id, property_role')
          .eq('provision_id', provisionId),
        'read provision properties',
      );
    },

    async insertProvision(row) {
      return check(
        await client.from('organization_staff_provisions').insert(row).select('id').single(),
        'create staff provision',
      );
    },

    async insertProvisionProperties(rows) {
      check(
        await client.from('organization_staff_provision_properties').insert(rows),
        'create provision properties',
      );
    },

    /** Compensation only: removes a provision this run just created when its follow-up failed. */
    async deleteProvision(id) {
      check(
        await client.from('organization_staff_provisions').delete().eq('id', id),
        'undo staff provision',
      );
    },

    /** Updates a provision only while it is still in flight. Returns false when it was revoked or
     *  activated in the meantime (twelfth review: a revoke during link generation must win). */
    async updateProvision(id, patch) {
      const rows = check(
        await client
          .from('organization_staff_provisions')
          .update(patch)
          .eq('id', id)
          .in('status', IN_FLIGHT)
          .select('id'),
        'update staff provision',
      );
      return Array.isArray(rows) && rows.length > 0;
    },

    async listActiveProperties(orgId) {
      return check(
        await client
          .from('properties')
          .select('id, nickname, status')
          .eq('org_id', orgId)
          .eq('status', 'active'),
        'read properties',
      );
    },

    async listPropertyAccess(userId, propertyIds) {
      if (propertyIds.length === 0) return [];
      return check(
        await client
          .from('property_access')
          .select('property_id, property_role')
          .eq('user_id', userId)
          .in('property_id', propertyIds),
        'read property access',
      );
    },

    async insertPropertyAccess(rows) {
      check(await client.from('property_access').insert(rows), 'grant property access');
    },

    /** organization_subscriptions -> plans.feature_limits.maxStaff, as org_staff_seat_limit(). */
    async staffSeatLimit(orgId) {
      const subs = check(
        await client
          .from('organization_subscriptions')
          .select('plan_id, current_period_start, created_at')
          .eq('org_id', orgId),
        'read subscriptions',
      );
      if (!subs || subs.length === 0) return null;
      const latest = [...subs].sort(
        (a, b) =>
          String(b.current_period_start).localeCompare(String(a.current_period_start)) ||
          String(b.created_at).localeCompare(String(a.created_at)),
      )[0];
      const plan = check(
        await client.from('plans').select('feature_limits').eq('id', latest.plan_id).maybeSingle(),
        'read plan',
      );
      const max = plan?.feature_limits?.maxStaff;
      return max === undefined || max === null ? null : Number(max);
    },

    async countSubscriptions(orgId) {
      const rows = check(
        await client.from('organization_subscriptions').select('id').eq('org_id', orgId),
        'read subscriptions',
      );
      return rows.length;
    },

    async enableUtilities(orgId) {
      check(
        await client.from('organizations').update({ utilities_enabled: true }).eq('id', orgId),
        'enable utilities',
      );
    },
  };
}

export { IN_FLIGHT };
