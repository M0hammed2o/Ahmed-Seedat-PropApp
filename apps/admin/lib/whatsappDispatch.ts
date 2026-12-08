import 'server-only';
import crypto from 'crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { WhatsAppNotificationType, WhatsAppProvider } from '@propvault/types';
import {
  getWhatsAppProvider,
  isWhatsAppProviderConfigured,
  WhatsAppSendError,
} from './providers/whatsapp';
import { writeAuditEvent } from './audit';
import { isWhatsAppTemplateApproved } from './whatsappTemplates';

// Wires a subset of WHATSAPP.md §2's fixed, pre-approved trigger list to the already-built
// WhatsAppProvider (TASKS.md M17) -- the provider/resolution layer existed with no dispatcher
// calling it (TD-23's WhatsApp half). WHATSAPP.md §0/§2 is explicit that this number is a scarce,
// shared platform resource and "no code path may free-text an arbitrary message through it" --
// this file is the *entire* set of call sites allowed to send, mirroring the closed-enum
// discipline: only WhatsAppNotificationType values with a real, already-existing synchronous
// trigger in this codebase are wired (owner_statement_available, payment_received_confirmation,
// maintenance_request_update, tenant_account_invitation -- PRODUCT DECISION 2, 2026-08-03, values
// renamed WORKLOG.md this date to match Mohammed's real Meta-approved templates). Types
// requiring an unbuilt scheduled-detection job
// (rent_overdue_material, lease_expiring_soon, rent_overdue_significant, ...) are deliberately
// NOT wired -- inventing an ad-hoc "check overdue on every request" trigger would be exactly the
// kind of guessed automation TASKS.md's own TD-20 note warns against.

// Overnight platform pass (WORKLOG.md this date), Phase 6: WHATSAPP.md §3 already requires every
// template to open with the org's own display name (a message from the one shared platform
// number reads as spam otherwise) -- this resolves the two branding fields
// (20260101000093: organizations.trading_name, already existed; support_contact_name, new)
// call sites pass into their template `variables`. Kept here (not duplicated per call site) so
// the "trading_name falls back to legal_name" rule lives in exactly one place.
//
// CRITICAL, disclosed limitation: Meta WhatsApp template parameters are POSITIONAL
// (MetaWhatsAppProvider.sendTemplateMessage), and no real Meta Business/WhatsApp account or
// approved template exists in this environment (external-service blocker, same as every other
// real-provider gap this session) -- the variable ORDER used at each call site below is
// provisional until the actual approved template text is designed in Meta Business Manager and
// its real placeholder order is known. Do not treat this wiring as verified against a live
// template.
export async function resolveOrgWhatsAppBranding(
  serviceClient: SupabaseClient,
  orgId: string,
): Promise<{ organizationName: string; supportName: string }> {
  const { data } = await serviceClient
    .from('organizations')
    .select('legal_name, trading_name, support_contact_name')
    .eq('id', orgId)
    .maybeSingle();
  return {
    organizationName: data?.trading_name ?? data?.legal_name ?? 'your property manager',
    supportName: data?.support_contact_name ?? '',
  };
}

// Real Meta template structure reconciliation (WORKLOG.md this date, final pre-production pass):
// Mohammed confirmed Meta template approval and provided the real approved parameter structure
// for 7 of the 8 templates directly in this conversation -- every call site below that names a
// property/unit needs a resolved label, which none of the pre-approval call sites (built before
// the real structure was known) had wired up. Three small variants because the callers reach a
// property via three different real join paths already present in the schema, not because the
// underlying concept differs.

/** Property (+ optional unit) label from a property_id the caller already has directly on hand
 * (payment_reports, maintenance_tickets, cash_receipts all carry property_id themselves). */
export async function resolvePropertyLabel(
  serviceClient: SupabaseClient,
  propertyId: string,
  unitId?: string | null,
): Promise<string> {
  const { data: property } = await serviceClient
    .from('properties')
    .select('nickname')
    .eq('id', propertyId)
    .maybeSingle();
  const nickname = property?.nickname ?? 'your property';
  if (!unitId) return nickname;
  const { data: unit } = await serviceClient
    .from('units')
    .select('unit_label')
    .eq('id', unitId)
    .maybeSingle();
  return unit?.unit_label ? `${nickname} — ${unit.unit_label}` : nickname;
}

/** Property (+ unit) label reached via a lease_id (bank_transactions/rent_schedules callers only
 * have the lease, not the property, on hand). */
export async function resolvePropertyLabelForLease(
  serviceClient: SupabaseClient,
  leaseId: string,
): Promise<string> {
  const { data } = await serviceClient
    .from('leases')
    .select('units(id, unit_label, properties(nickname))')
    .eq('id', leaseId)
    .maybeSingle();
  const unit = (
    data as unknown as {
      units: { unit_label: string; properties: { nickname: string } | null } | null;
    } | null
  )?.units;
  const nickname = unit?.properties?.nickname ?? 'your property';
  return unit?.unit_label ? `${nickname} — ${unit.unit_label}` : nickname;
}

/** Property (+ unit) label reached via a unit_id (leases_expiring_unreminded() rows only carry
 * unit_id, not property_id, on the lease itself). */
export async function resolvePropertyLabelForUnit(
  serviceClient: SupabaseClient,
  unitId: string,
): Promise<string> {
  const { data } = await serviceClient
    .from('units')
    .select('unit_label, properties(nickname)')
    .eq('id', unitId)
    .maybeSingle();
  const nickname =
    (data as unknown as { properties: { nickname: string } | null } | null)?.properties?.nickname ??
    'your property';
  return data?.unit_label ? `${nickname} — ${data.unit_label}` : nickname;
}

/** "2026-03-15" -> "March 2026" -- shared by every template that names a payment period, matching
 * ownerSummary.ts's own formatSummaryMonthLabel() exactly (kept as a separate copy here rather
 * than an import, since ownerSummary.ts is aggregation-domain and this is dispatch-domain --
 * duplicated 12-line lookup table, not duplicated logic worth a shared module for). */
const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];
export function formatPaymentPeriod(dateStr: string): string {
  // Accepts both a plain "YYYY-MM-DD" date and a full ISO timestamptz string (e.g. cash_receipts.
  // received_at) -- parsed via Date/UTC fields rather than naive string-splitting, since a
  // negative timezone offset ("...-05:00") would otherwise corrupt a split-on-'-' parse.
  const date = new Date(dateStr);
  return `${MONTH_NAMES[date.getUTCMonth()]} ${date.getUTCFullYear()}`;
}

// Platform-owned single WhatsApp Business number (WHATSAPP.md §0) -- no real Meta/BSP account
// exists yet (external-service blocker), so this is a clearly-labeled placeholder, same
// TO_BE_CONFIRMED convention SUBSCRIPTIONS.md already uses for other real commercial values.
const PLATFORM_WHATSAPP_NUMBER = '+27000000000'; // TO_BE_CONFIRMED

// WHATSAPP.md §2's trigger -> notification_preferences.category mapping table, restricted to the
// subset this dispatcher actually sends. Partial (not every dispatchable type is gated) --
// tenant_account_invitation is transactional, same as member_invited's email equivalent: a tenant
// can't meaningfully "opt out" of the one message that grants them portal access in the first
// place.
/**
 * UAT recipient override (V1 release-gate pass). Set WHATSAPP_UAT_OVERRIDE_NUMBER to an E.164
 * number and EVERY outbound WhatsApp message is redirected to it instead of the real tenant/owner,
 * so a single reviewer's handset can exercise every template and persona without needing one real
 * device per fictional tenant -- and, more importantly, without editing real tenant phone numbers
 * in the data to achieve it (which would corrupt the records themselves and outlive the test).
 *
 * Three deliberate safety properties:
 *
 * 1. PRODUCTION BLOCK BY DEFAULT, TWO-KEY OPT-IN. If NODE_ENV === 'production' the override is
 *    ignored and a loud error is logged UNLESS a second, explicit `WHATSAPP_UAT_MODE=enabled` is
 *    also present. One stray variable can therefore never arm this: a misconfigured deploy that
 *    carries only the number still behaves exactly as before. The two-key form exists because UAT
 *    has to be runnable against the PUBLIC deployment, where NODE_ENV is legitimately 'production'
 *    -- see PUBLIC_UAT_REPORT.md. A misconfigured deploy must never silently funnel every
 *    customer's rent reminder to one person's phone; that is a data-breach-shaped failure, not a
 *    test artifact. Mirrors lib/billing.ts's own `mock provider in production` guard convention.
 * 2. TRUTHFUL AUDIT TRAIL. whatsapp_messages.to_number records where the message ACTUALLY went
 *    (the override), never the address it was meant for, so the ledger never claims a tenant was
 *    contacted when they were not. The intended recipient is preserved alongside it in the audit
 *    event payload, so the redirection is reconstructable rather than erased.
 * 3. NO SILENT ACTIVATION. Every redirect logs a warning naming both numbers.
 *
 * Returns `{ kind: 'inactive' }` on the normal production path, `{ kind: 'redirect' }` when a valid
 * override applies, or `{ kind: 'blocked' }` when the variable is set but unusable.
 *
 * That last case fails CLOSED on purpose. toE164() only validates E.164, it never converts, so a
 * plausible local-format value like "083 786 6021" does not parse. Ignoring it and continuing would
 * send the message to the REAL tenant -- precisely the outcome the operator was trying to prevent by
 * setting the variable at all. A misconfigured redirect must suppress the send, never leak past it.
 */
export type WhatsAppUatOverride =
  { kind: 'inactive' } | { kind: 'redirect'; to: string } | { kind: 'blocked'; reason: string };

export function resolveWhatsAppUatOverride(intendedNumber: string): WhatsAppUatOverride {
  const override = process.env.WHATSAPP_UAT_OVERRIDE_NUMBER?.trim();
  if (!override) return { kind: 'inactive' };

  if (process.env.NODE_ENV === 'production') {
    // Public UAT 2026-09-07: testing WhatsApp against the PUBLIC deployment is impossible while
    // production ignores the override outright -- a send would go to the real recipient, which is
    // exactly what must never happen. Rather than relax the production block, activation now needs
    // a SECOND, explicit opt-in that no ordinary deploy would ever carry. Setting the number alone
    // still changes nothing in production, so a stray variable cannot arm this.
    if (process.env.WHATSAPP_UAT_MODE?.trim() !== 'enabled') {
      console.error(
        '[dispatchWhatsApp] WHATSAPP_UAT_OVERRIDE_NUMBER is set in a PRODUCTION build but ' +
          'WHATSAPP_UAT_MODE is not "enabled", so the override has been IGNORED. Leaving the number ' +
          'set in production without the explicit mode flag would otherwise redirect every customer ' +
          'message to a single number. Unset it, or set WHATSAPP_UAT_MODE=enabled deliberately for a ' +
          'supervised UAT window and unset it immediately afterwards.',
      );
      return { kind: 'inactive' };
    }
    console.warn(
      '[dispatchWhatsApp] PRODUCTION UAT MODE IS ACTIVE. Every outbound WhatsApp message is being ' +
        'redirected away from its real recipient. This must only ever be on during a supervised UAT ' +
        'window -- unset WHATSAPP_UAT_MODE as soon as it ends.',
    );
  }

  const normalized = toE164(override);
  if (!normalized) {
    console.error(
      `[dispatchWhatsApp] WHATSAPP_UAT_OVERRIDE_NUMBER is set but is not valid E.164 (${override}). ` +
        'Suppressing the send rather than delivering to the real recipient. ' +
        'Use the full international form, e.g. +27837866021 (not 083 786 6021).',
    );
    return { kind: 'blocked', reason: 'invalid_uat_override_number' };
  }
  if (normalized === intendedNumber) return { kind: 'inactive' };

  console.warn(
    `[dispatchWhatsApp] UAT OVERRIDE ACTIVE -- redirecting message intended for ${intendedNumber} to ${normalized}`,
  );
  return { kind: 'redirect', to: normalized };
}

const TEMPLATE_CATEGORY: Partial<
  Record<DispatchableWhatsAppType, 'rent' | 'maintenance' | 'lease' | 'owner_summary'>
> = {
  owner_statement_available: 'rent',
  payment_received_confirmation: 'rent',
  maintenance_request_update: 'maintenance',
  // Phase B, WhatsApp V1 completion pass: same 'rent' family as payment_received_confirmation --
  // no dedicated "accounting" category exists yet (WHATSAPP.md §2's own owner_statement_available
  // entry documents the same gap).
  payment_confirmation_required: 'rent',
  // Phase E, WhatsApp V1 completion pass -- matches WHATSAPP.md §2's own documented category table
  // for these events exactly.
  rent_payment_reminder: 'rent',
  rent_overdue_notice: 'rent',
  lease_expiry_reminder: 'lease',
  // Final pre-production pass, Phase 3/4: its own dedicated category (migration 20260101000107) --
  // deliberately NOT lumped into 'rent', so an owner can opt out of the monthly digest without
  // also silently opting out of real-time rent/payment alerts, and vice versa.
  owner_monthly_property_summary: 'owner_summary',
};

export type DispatchableWhatsAppType = Extract<
  WhatsAppNotificationType,
  | 'owner_statement_available'
  | 'payment_received_confirmation'
  | 'maintenance_request_update'
  | 'tenant_account_invitation'
  | 'rent_payment_reminder'
  | 'rent_overdue_notice'
  | 'lease_expiry_reminder'
  | 'payment_confirmation_required'
  | 'owner_monthly_property_summary'
  // First-tenant-workflow predeploy pass, Phase 6-8: applicant/lease events. Deliberately NOT
  // added to TEMPLATE_CATEGORY above -- an applicant has no notification_preferences row to gate
  // against (no auth.users identity); the real gate is the affirmative
  // applicant_whatsapp_consents check each call site performs BEFORE ever calling
  // dispatchWhatsApp(), see lib/applicationNotifications.ts / lib/leaseNotifications.ts.
  | 'application_invitation'
  | 'application_documents_requested'
  | 'application_approved'
  | 'application_declined'
  | 'lease_ready'
>;

function toE164(phone: string | null | undefined): string | null {
  if (!phone) return null;
  const trimmed = phone.trim();
  return /^\+[1-9]\d{6,14}$/.test(trimmed) ? trimmed : null;
}

export interface DispatchWhatsAppInput {
  orgId: string;
  toPhone: string | null;
  toUserId?: string | null;
  templateName: DispatchableWhatsAppType;
  variables: Record<string, string>;
  relatedEntityType: string;
  relatedEntityId: string;
  actorUserId: string | null;
  /** The tenant this message is for, when there is one (2026-11-22): enables the consent and
   * communication-preference checks (tenant_communication_preferences, migration 221). */
  tenantId?: string | null;
}

export interface DispatchWhatsAppResult {
  sent: boolean;
  reason?:
    | 'no_phone'
    | 'invalid_phone'
    | 'preference_disabled'
    | 'already_sent'
    | 'template_not_approved'
    | 'send_failed'
    /** WHATSAPP_UAT_OVERRIDE_NUMBER is set but unusable -- the send is suppressed rather than
     * allowed to reach the real recipient. See resolveWhatsAppUatOverride(). */
    | 'uat_override_invalid'
    /** The number sent STOP to the platform number (whatsapp_channel_blocks, migration 219). */
    | 'opted_out'
    /** The org requires recorded consent (tenant_messaging_settings.require_recorded_consent) and
     * this tenant has none, or the tenant withdrew consent (migration 221). */
    | 'consent_required'
    /** Transient provider failure: the message stays queued and the outbox retries it with
     * backoff (migration 221). Final from the caller's point of view. */
    | 'queued_for_retry';
  whatsappMessageId?: string;
  /** False whenever this dispatch went through MockWhatsAppProvider (no WHATSAPP_ACCESS_TOKEN/
   * WHATSAPP_PHONE_NUMBER_ID/WHATSAPP_WEBHOOK_SECRET configured) -- mirrors
   * DispatchEmailResult.deliveryConfigured for the same reason. */
  deliveryConfigured: boolean;
}

/** Idempotent, preference-aware WhatsApp dispatch -- the one call site every trigger uses. */
export async function dispatchWhatsApp(
  serviceClient: SupabaseClient,
  input: DispatchWhatsAppInput,
): Promise<DispatchWhatsAppResult> {
  const deliveryConfigured = isWhatsAppProviderConfigured();
  const toNumber = toE164(input.toPhone);
  if (!input.toPhone) return { sent: false, reason: 'no_phone', deliveryConfigured };
  if (!toNumber) return { sent: false, reason: 'invalid_phone', deliveryConfigured };

  // STOP (WA-09, migration 219): a number that opted out of the shared platform number receives no
  // template until it sends START. Checked before anything else is recorded. A failed lookup is
  // treated as "blocked" for this attempt (fail closed), and the caller retries on its next run.
  if (await isWhatsAppNumberBlocked(serviceClient, toNumber)) {
    return { sent: false, reason: 'opted_out', deliveryConfigured };
  }

  if (input.tenantId) {
    const gate = await tenantCommunicationGate(
      serviceClient,
      input.orgId,
      input.tenantId,
      input.templateName,
    );
    if (gate) return { sent: false, reason: gate, deliveryConfigured };
  }

  // Idempotency: one message per (entity, template). A row that FAILED to send does not count, so a
  // retry after a provider outage can still deliver. `.limit(1)` rather than `.maybeSingle()`
  // (audit 2026-11-21, docs/WHATSAPP_AI_AUDIT.md WA-04): maybeSingle() returns data=null with an
  // error when TWO rows already exist, which this check used to read as "nothing sent yet" -- so
  // once a duplicate existed, every later call sent the message yet again.
  const { data: existingRows } = await serviceClient
    .from('whatsapp_messages')
    .select('id')
    .eq('related_entity_type', input.relatedEntityType)
    .eq('related_entity_id', input.relatedEntityId)
    .eq('template_name', input.templateName)
    .neq('status', 'failed')
    .limit(1);
  const existing = existingRows?.[0];
  if (existing) {
    return {
      sent: false,
      reason: 'already_sent',
      whatsappMessageId: existing.id,
      deliveryConfigured,
    };
  }

  const category = TEMPLATE_CATEGORY[input.templateName];
  if (category) {
    // Org-level default (Phase 5, 20260101000093) checked first -- same "org narrows, user can
    // only narrow further" reasoning as dispatchEmail()'s mirrored check.
    const { data: orgSetting } = await serviceClient
      .from('organization_notification_settings')
      .select('whatsapp_enabled')
      .eq('org_id', input.orgId)
      .eq('category', category)
      .maybeSingle();
    if (orgSetting && orgSetting.whatsapp_enabled === false) {
      return { sent: false, reason: 'preference_disabled', deliveryConfigured };
    }

    if (input.toUserId) {
      const { data: pref } = await serviceClient
        .from('notification_preferences')
        .select('whatsapp_enabled')
        .eq('user_id', input.toUserId)
        .eq('category', category)
        .maybeSingle();
      // Missing row = default enabled (whatsapp_enabled defaults to true, WHATSAPP.md §2's "even
      // a listed trigger is suppressed if the recipient opted out" rule -- this only runs for
      // categorized types; tenant_invitation has no category above, so it skips this block
      // entirely, same as the exempt account_security_event).
      if (pref && pref.whatsapp_enabled === false) {
        return { sent: false, reason: 'preference_disabled', deliveryConfigured };
      }
    }
  }

  // Phase K, WhatsApp V1 completion pass: fail fast, locally, observably for a template Mohammed
  // hasn't confirmed Active/Approved -- never rely on Meta's own API rejection as the only thing
  // standing between "in review" and a real send attempt. Gated on deliveryConfigured
  // specifically, not unconditionally: the registry only matters the moment a REAL Meta API call
  // would otherwise be made -- MockWhatsAppProvider (every local/CI run, no real credentials) never
  // talks to Meta at all, so approval status is meaningless there, and gating it unconditionally
  // would make every existing dispatch test require editing this registry to pass. See
  // whatsappTemplates.ts's own header comment for why this became urgent this pass (Render now
  // carries real Meta credentials).
  if (deliveryConfigured && !isWhatsAppTemplateApproved(input.templateName)) {
    return { sent: false, reason: 'template_not_approved', deliveryConfigured };
  }

  // Launch-completion pass (WORKLOG.md 2026-08-27): flipping a template's `approved` flag to true
  // makes this the first moment a REAL Meta API call can happen for it -- before that, the
  // template_not_approved short-circuit above meant sendTemplateMessage() was never actually
  // reached. A network failure calling Meta, or a genuine whatsapp_messages insert failure, must
  // never throw up into the caller: every dispatch call site fires this AFTER its own core
  // business action (approve/decline/send/invite) has already succeeded and committed --
  // an uncaught exception here would turn a successful approval into a misleading 500 to the
  // staff member, not roll back anything real, just lie about the outcome. Fail soft, once,
  // centrally, for every current and future caller of this single dispatch function.
  // UAT override is applied at this single choke point -- after every preference/approval gate, so
  // a redirected test message still obeys exactly the same suppression rules a real one would, and
  // before the provider call, so nothing downstream can observe the original address.
  const uatOverride = resolveWhatsAppUatOverride(toNumber);
  if (uatOverride.kind === 'blocked') {
    return { sent: false, reason: 'uat_override_invalid', deliveryConfigured };
  }
  const deliveredTo = uatOverride.kind === 'redirect' ? uatOverride.to : toNumber;

  // Record BEFORE send (audit 2026-11-21, docs/WHATSAPP_AI_AUDIT.md WA-03). The row used to be
  // inserted only after Meta accepted the message, so (a) a DB failure after a successful send left
  // a delivered message with no record, and the next trigger sent it again, and (b) the window for
  // two concurrent triggers to both pass the idempotency check above spanned a whole network round
  // trip. Now the 'queued' row exists first; the provider id is attached once Meta answers, and a
  // provider failure marks the row 'failed' (visible for monitoring, and ignored by the idempotency
  // check so a later retry can still deliver). The whatsapp_messages outbound unique index
  // (migration 218) refuses a concurrent duplicate at this insert.
  let reservedId: string | null = null;
  try {
    const { data: reserved, error: reserveError } = await serviceClient
      .from('whatsapp_messages')
      .insert({
        org_id: input.orgId,
        direction: 'outbound',
        // Where it ACTUALLY went -- never the intended address when redirected, so the ledger can
        // never imply a tenant was contacted when the message went to a UAT handset instead.
        to_number: deliveredTo,
        from_number: PLATFORM_WHATSAPP_NUMBER,
        related_entity_type: input.relatedEntityType,
        related_entity_id: input.relatedEntityId,
        template_name: input.templateName,
        status: 'queued',
        // Outbox (migration 221): the payload lets the outbox retry a transient failure; the lease
        // keeps the outbox from claiming this row while this inline attempt is in flight.
        message_kind: 'template',
        payload: { variables: input.variables },
        attempt_count: 1,
        lease_until: new Date(Date.now() + OUTBOX_INLINE_LEASE_MS).toISOString(),
        next_attempt_at: new Date().toISOString(),
        to_user_id: input.toUserId ?? null,
        actor_user_id: input.actorUserId ?? null,
      })
      .select('id')
      .single();
    if (reserveError) {
      if (reserveError.code === '23505') {
        return { sent: false, reason: 'already_sent', deliveryConfigured };
      }
      throw new Error(reserveError.message);
    }
    reservedId = reserved.id as string;

    const provider = getWhatsAppProvider();
    const result = await provider.sendTemplateMessage({
      to: deliveredTo,
      templateName: input.templateName,
      variables: input.variables,
      orgId: input.orgId,
    });

    // The message HAS gone out. If recording that fails it is logged and still reported as sent --
    // never retried, which would deliver a duplicate (settleOutboundSend then attaches the
    // provider id directly so status callbacks still match).
    await settleOutboundSend(serviceClient, reservedId, {
      ok: true,
      providerMessageId: result.providerMessageId,
    });
    const message = { id: reservedId };

    await writeAuditEvent(serviceClient, {
      orgId: input.orgId,
      actorUserId: input.actorUserId,
      actorType: input.actorUserId ? 'user' : 'system',
      action: 'whatsapp_sent',
      entityType: input.relatedEntityType,
      entityId: input.relatedEntityId,
      after: {
        templateName: input.templateName,
        toNumber: deliveredTo,
        status: 'sent',
        // Present only during UAT, so the redirection is reconstructable from the audit trail
        // rather than erased by it.
        ...(uatOverride.kind === 'redirect'
          ? { uatOverride: true, intendedRecipient: toNumber }
          : {}),
      },
    });

    return { sent: true, whatsappMessageId: message.id, deliveryConfigured };
  } catch (err) {
    // Real cause (provider payload, network error, DB error) logged server-side only -- never
    // surfaced to the caller/end user, matching this pass's "no provider error payloads to users"
    // rule.
    console.error('[dispatchWhatsApp] send failed', {
      templateName: input.templateName,
      relatedEntityType: input.relatedEntityType,
      relatedEntityId: input.relatedEntityId,
      message: err instanceof Error ? err.message : String(err),
    });
    if (reservedId) {
      // Transient failures stay queued for the outbox (backoff, then dead letter); permanent ones
      // are dead-lettered now. Only a generic, redacted reason is stored.
      const settled = await settleOutboundSend(serviceClient, reservedId, {
        ok: false,
        error: err,
      });
      if (settled === 'retrying') {
        return {
          sent: false,
          reason: 'queued_for_retry',
          whatsappMessageId: reservedId,
          deliveryConfigured,
        };
      }
    }
    return { sent: false, reason: 'send_failed', deliveryConfigured };
  }
}

// V1 communications productionisation (WORKLOG.md this date): closes TECHNICAL_DEBT_REGISTER.md
/** How long an inline send attempt holds its outbox lease (the outbox skips the row meanwhile). */
export const OUTBOX_INLINE_LEASE_MS = 2 * 60 * 1000;

/** Templates that are reminders (a tenant can switch these off in their preferences). */
const REMINDER_TEMPLATES = new Set<string>([
  'rent_payment_reminder',
  'rent_overdue_notice',
  'lease_expiry_reminder',
]);

/**
 * Consent and preference gate for a message to a tenant (migration 221). Returns the refusal
 * reason, or null to proceed. A failed lookup refuses (fail closed), like the STOP check.
 * - consent withdrawn: nothing is sent;
 * - org requires recorded consent: only tenants with consent 'granted';
 * - tenant switched reminders off: reminder templates are not sent.
 */
export async function tenantCommunicationGate(
  serviceClient: SupabaseClient,
  orgId: string,
  tenantId: string,
  templateName: string,
): Promise<'consent_required' | 'preference_disabled' | null> {
  const [prefsRes, settingsRes] = await Promise.all([
    serviceClient
      .from('tenant_communication_preferences')
      .select('whatsapp_consent, reminders_enabled')
      .eq('tenant_id', tenantId)
      .maybeSingle(),
    serviceClient
      .from('tenant_messaging_settings')
      .select('require_recorded_consent')
      .eq('org_id', orgId)
      .maybeSingle(),
  ]);
  if (prefsRes.error || settingsRes.error) return 'consent_required';
  const prefs = prefsRes.data as { whatsapp_consent: string; reminders_enabled: boolean } | null;
  const requireConsent = Boolean(
    (settingsRes.data as { require_recorded_consent?: boolean } | null)?.require_recorded_consent,
  );
  if (prefs?.whatsapp_consent === 'withdrawn') return 'consent_required';
  if (requireConsent && prefs?.whatsapp_consent !== 'granted') return 'consent_required';
  if (prefs && prefs.reminders_enabled === false && REMINDER_TEMPLATES.has(templateName)) {
    return 'preference_disabled';
  }
  return null;
}

/** Whether a provider error is worth retrying. Unknown errors (network, timeouts) are transient. */
export function isPermanentSendError(err: unknown): boolean {
  return err instanceof WhatsAppSendError && err.permanent;
}

/** A short, non-sensitive description of a send failure for the database. */
export function redactedSendError(err: unknown): string {
  if (err instanceof WhatsAppSendError) {
    return [
      err.permanent ? 'permanent' : 'transient',
      err.httpStatus ? `http_${err.httpStatus}` : null,
      err.providerCode ? `code_${err.providerCode}` : null,
    ]
      .filter(Boolean)
      .join(' ');
  }
  return 'transient network_or_unknown';
}

/**
 * Record the outcome of one send attempt through whatsapp_record_send_result (migration 221).
 * Returns 'sent', 'retrying' (still queued, backoff scheduled) or 'dead' (dead-lettered).
 * If the RPC itself fails after a SUCCESSFUL send, the provider id is attached directly so status
 * callbacks still match; after a failed send the row is marked failed (the pre-221 behaviour).
 */
export async function settleOutboundSend(
  serviceClient: SupabaseClient,
  messageId: string,
  outcome: { ok: true; providerMessageId: string } | { ok: false; error: unknown },
): Promise<'sent' | 'retrying' | 'dead'> {
  const permanent = !outcome.ok && isPermanentSendError(outcome.error);
  const { data, error } = await serviceClient.rpc('whatsapp_record_send_result', {
    p_message_id: messageId,
    p_ok: outcome.ok,
    p_provider_message_id: outcome.ok ? outcome.providerMessageId : null,
    // Only a generic class of error is stored; the raw provider text stays in the server log.
    p_error: outcome.ok ? null : redactedSendError(outcome.error),
    p_permanent: permanent,
  });
  if (!error && data) {
    const row = data as { status: string };
    if (row.status === 'sent') return 'sent';
    if (row.status === 'queued') return 'retrying';
    return 'dead';
  }
  console.error('[whatsapp] recording the send result failed', {
    whatsappMessageId: messageId,
    message: error?.message ?? 'no row returned',
  });
  await Promise.resolve(
    serviceClient
      .from('whatsapp_messages')
      .update(
        outcome.ok
          ? { provider_message_id: outcome.providerMessageId }
          : {
              status: 'failed',
              failed_at: new Date().toISOString(),
              failure_reason: 'send_failed',
            },
      )
      .eq('id', messageId),
  ).catch(() => undefined);
  return outcome.ok ? 'sent' : 'dead';
}

/** True when the number sent STOP (migration 219). Errors count as blocked: never risk messaging
 * someone who opted out because a lookup failed. */
export async function isWhatsAppNumberBlocked(
  serviceClient: SupabaseClient,
  phoneE164: string,
): Promise<boolean> {
  const { data, error } = await serviceClient
    .from('whatsapp_channel_blocks')
    .select('phone_e164')
    .eq('phone_e164', phoneE164)
    .limit(1);
  if (error) {
    console.error('[whatsapp] STOP list lookup failed; treating the number as blocked', {
      message: error.message,
    });
    return true;
  }
  return (data ?? []).length > 0;
}

export interface SendWhatsAppReplyInput {
  orgId: string;
  toPhone: string;
  body: string;
  /** What the reply belongs to, e.g. 'tenant_conversation' + the conversation id. */
  relatedEntityType: string;
  relatedEntityId: string;
  actorUserId: string | null;
  /** Store this instead of the real text (the real text is still sent). For a message whose
   * content must not be readable by the organisation it is filed under (senderContext.ts). Such a
   * message is not retried by the outbox (no payload is kept). */
  redactBody?: string;
}

export interface SendWhatsAppReplyResult {
  sent: boolean;
  reason?: 'invalid_phone' | 'uat_override_invalid' | 'send_failed' | 'queued_for_retry';
  whatsappMessageId?: string;
  deliveryConfigured: boolean;
}

/**
 * Free-text reply to someone who messaged the platform number. Meta allows free text only inside
 * the 24-hour customer-service window the person opened; the CALLER checks that window (the
 * conversation's last_inbound_at) before calling this. Replies are not subject to the STOP list:
 * they answer a message the person has just sent (a STOP confirmation included). The same UAT
 * redirect as dispatchWhatsApp() applies, and the row is recorded before the send (WA-03).
 */
export async function sendWhatsAppReply(
  serviceClient: SupabaseClient,
  input: SendWhatsAppReplyInput,
): Promise<SendWhatsAppReplyResult> {
  const deliveryConfigured = isWhatsAppProviderConfigured();
  const toNumber = toE164(input.toPhone);
  if (!toNumber) return { sent: false, reason: 'invalid_phone', deliveryConfigured };
  const uatOverride = resolveWhatsAppUatOverride(toNumber);
  if (uatOverride.kind === 'blocked') {
    return { sent: false, reason: 'uat_override_invalid', deliveryConfigured };
  }
  const deliveredTo = uatOverride.kind === 'redirect' ? uatOverride.to : toNumber;

  let reservedId: string | null = null;
  try {
    const { data: reserved, error: reserveError } = await serviceClient
      .from('whatsapp_messages')
      .insert({
        org_id: input.orgId,
        direction: 'outbound',
        to_number: deliveredTo,
        from_number: PLATFORM_WHATSAPP_NUMBER,
        related_entity_type: input.relatedEntityType,
        related_entity_id: input.relatedEntityId,
        template_name: null,
        body: input.redactBody ?? input.body,
        status: 'queued',
        message_kind: 'text',
        payload: input.redactBody ? null : { body: input.body },
        attempt_count: 1,
        lease_until: new Date(Date.now() + OUTBOX_INLINE_LEASE_MS).toISOString(),
        next_attempt_at: new Date().toISOString(),
        actor_user_id: input.actorUserId ?? null,
      })
      .select('id')
      .single();
    if (reserveError) throw new Error(reserveError.message);
    reservedId = reserved.id as string;

    const result = await getWhatsAppProvider().sendFreeformMessage({
      to: deliveredTo,
      body: input.body,
      orgId: input.orgId,
    });
    await settleOutboundSend(serviceClient, reservedId, {
      ok: true,
      providerMessageId: result.providerMessageId,
    });
    await writeAuditEvent(serviceClient, {
      orgId: input.orgId,
      actorUserId: input.actorUserId,
      actorType: input.actorUserId ? 'user' : 'system',
      action: 'whatsapp_reply_sent',
      entityType: input.relatedEntityType,
      entityId: input.relatedEntityId,
      after: {
        whatsappMessageId: reservedId,
        ...(uatOverride.kind === 'redirect' ? { uatOverride: true } : {}),
      },
    });
    return { sent: true, whatsappMessageId: reservedId, deliveryConfigured };
  } catch (err) {
    console.error('[sendWhatsAppReply] send failed', {
      relatedEntityType: input.relatedEntityType,
      relatedEntityId: input.relatedEntityId,
      message: err instanceof Error ? err.message : String(err),
    });
    if (reservedId) {
      // A reply retried by the outbox is re-checked against the 24-hour window before each attempt.
      const settled = await settleOutboundSend(serviceClient, reservedId, {
        ok: false,
        error: err,
      });
      if (settled === 'retrying') {
        return {
          sent: false,
          reason: 'queued_for_retry',
          whatsappMessageId: reservedId,
          deliveryConfigured,
        };
      }
    }
    return {
      sent: false,
      reason: 'send_failed',
      ...(reservedId ? { whatsappMessageId: reservedId } : {}),
      deliveryConfigured,
    };
  }
}

// TD-38's inbound half -- POST /api/v1/webhooks/whatsapp calls this, mirroring
// processResendWebhookEvent's (emailDispatch.ts) exact structure: verify signature first, classify
// the event, insert into a webhook_events idempotency ledger before touching anything else, treat
// a 23505 unique-violation as "already processed," and only then apply the real effect.

/** Thrown only for a signature-verification failure -- the one case the caller (the route) must
 * distinguish for WHATSAPP.md §4 point 2's specific handling (401 + a security audit_events row),
 * as opposed to every other failure here. */
export class WhatsAppWebhookSignatureError extends Error {}

/** The body is authentic (signature verified) but not JSON -- a permanent fault the route answers
 * with 400. Every other processing failure (a database error, an RPC failure) is transient and is
 * answered with 500 so Meta redelivers; the idempotency ledger makes redelivery safe. */
export class WhatsAppWebhookPayloadError extends Error {}

export interface ProcessWhatsAppWebhookResult {
  /** True only when EVERY event in the delivery had already been processed. */
  alreadyProcessed: boolean;
  /** The first event's type (kept for existing callers); `events` has the per-event detail. */
  eventType: 'message' | 'status_callback' | 'unknown';
  events?: { eventType: 'message' | 'status_callback' | 'unknown'; alreadyProcessed: boolean }[];
}

// Forward-only status ranking (WHATSAPP.md §6: "an out-of-order or redelivered callback can only
// move status forward... never regress it"). read/failed are both terminal at the same rank --
// once either is reached, no further callback may change status, matching
// processResendWebhookEvent's delivered/bounced/failed convention.
const WHATSAPP_STATUS_RANK: Record<string, number> = {
  queued: 0,
  sent: 1,
  delivered: 2,
  read: 3,
  failed: 3,
};

async function resolveWhatsAppSender(
  serviceClient: SupabaseClient,
  phoneE164: string,
): Promise<{ orgId: string; entityType: string; entityId: string }[]> {
  const { data, error } = await serviceClient.rpc('resolve_whatsapp_sender', {
    p_phone_number_e164: phoneE164,
  });
  if (error) throw new Error(error.message);
  return (data ?? []).map((row: { org_id: string; entity_type: string; entity_id: string }) => ({
    orgId: row.org_id,
    entityType: row.entity_type,
    entityId: row.entity_id,
  }));
}

async function processStatusCallback(
  serviceClient: SupabaseClient,
  provider: WhatsAppProvider,
  parsedBody: unknown,
): Promise<ProcessWhatsAppWebhookResult> {
  const callback = provider.parseStatusCallback(parsedBody);

  const { data: message } = await serviceClient
    .from('whatsapp_messages')
    .select('id, org_id, status')
    .eq('provider_message_id', callback.providerMessageId)
    .maybeSingle();

  // Meta doesn't assign status callbacks their own separate stable event id the way Resend's
  // svix-id does -- (providerMessageId, status) is the natural dedup key: a redelivery of the
  // exact same status for the exact same message is what "already processed" means here.
  const providerEventId = `${callback.providerMessageId}:${callback.status}`;

  const { error: insertError } = await serviceClient.from('whatsapp_webhook_events').insert({
    org_id: message?.org_id ?? null,
    whatsapp_message_id: message?.id ?? null,
    provider_name: 'meta',
    provider_event_id: providerEventId,
    event_type: `status:${callback.status}`,
    payload: parsedBody as object,
  });
  if (insertError) {
    if (insertError.code === '23505') {
      return { alreadyProcessed: true, eventType: 'status_callback' };
    }
    throw new Error(insertError.message);
  }

  if (!message) {
    // Authentic callback for a message this app never sent (or a different environment sharing
    // the same Meta app) -- recorded above for audit; nothing local to update.
    return { alreadyProcessed: false, eventType: 'status_callback' };
  }

  const currentRank = WHATSAPP_STATUS_RANK[message.status] ?? 0;
  const newRank = WHATSAPP_STATUS_RANK[callback.status] ?? 0;
  if (newRank >= currentRank && currentRank < 3) {
    // When the PROVIDER says it happened (Meta's statuses[].timestamp), falling back to now --
    // provider_event_at is documented as the provider's time, not ours (audit 2026-11-21, WA-06).
    const at = callback.providerTimestamp ?? new Date().toISOString();
    const timestampColumn =
      callback.status === 'delivered'
        ? 'delivered_at'
        : callback.status === 'read'
          ? 'read_at'
          : callback.status === 'failed'
            ? 'failed_at'
            : null;
    const { error: updateError } = await serviceClient
      .from('whatsapp_messages')
      .update({
        status: callback.status,
        provider_event_at: at,
        last_provider_event: callback.status,
        ...(timestampColumn ? { [timestampColumn]: at } : {}),
        ...(callback.status === 'failed'
          ? {
              failure_reason: callback.failureCode
                ? `${callback.failureCode}: ${callback.failureReason ?? 'unknown'}`
                : (callback.failureReason ?? 'unknown'),
            }
          : {}),
      })
      .eq('id', message.id);
    if (updateError) {
      // Undo the ledger row so Meta's redelivery is processed instead of being skipped as
      // "already processed" -- otherwise one transient DB error loses this status permanently
      // (audit 2026-11-21, WA-05). The route answers 500, which makes Meta redeliver.
      await serviceClient
        .from('whatsapp_webhook_events')
        .delete()
        .eq('provider_name', 'meta')
        .eq('provider_event_id', providerEventId);
      throw new Error(updateError.message);
    }

    await writeAuditEvent(serviceClient, {
      orgId: message.org_id,
      actorUserId: null,
      actorType: 'system',
      action: 'whatsapp_status_updated',
      entityType: 'whatsapp_messages',
      entityId: message.id,
      after: { status: callback.status },
    });
  }

  return { alreadyProcessed: false, eventType: 'status_callback' };
}

async function processInboundMessage(
  serviceClient: SupabaseClient,
  provider: WhatsAppProvider,
  parsedBody: unknown,
): Promise<ProcessWhatsAppWebhookResult> {
  const event = provider.parseInboundEvent(parsedBody);
  const fromNumber = toE164(event.from);

  // WHATSAPP.md §1.2 steps 1-2: normalize + resolve, service-role, unscoped by org (org is what
  // we're trying to find). A missing/unparseable sender number cannot be resolved at all --
  // treated as UNAUTHENTICATED (0 matches) rather than thrown: a real, signature-verified webhook
  // call with an odd "from" value is still an authentic event worth acknowledging with 200, not
  // an error that makes Meta retry forever.
  const matches = fromNumber ? await resolveWhatsAppSender(serviceClient, fromNumber) : [];
  const resolvedOrgId = matches.length === 1 ? matches[0]!.orgId : null;

  const providerEventId = event.providerMessageId ?? crypto.randomUUID();

  const { error: insertError } = await serviceClient.from('whatsapp_webhook_events').insert({
    org_id: resolvedOrgId,
    whatsapp_message_id: null,
    provider_name: 'meta',
    provider_event_id: providerEventId,
    event_type: 'inbound_message',
    payload: parsedBody as object,
  });
  if (insertError) {
    if (insertError.code === '23505') {
      return { alreadyProcessed: true, eventType: 'message' };
    }
    throw new Error(insertError.message);
  }

  // WHATSAPP.md §1.2: RESOLVED (exactly 1 match) is the only branch that creates a real,
  // org-scoped whatsapp_messages row -- an UNAUTHENTICATED (0 matches) or AMBIGUOUS (2+ matches)
  // inbound message has no single org to attribute a row to (whatsapp_messages.org_id is NOT
  // NULL, correctly, since it's an org-scoped, RLS-visible table). Both non-resolved outcomes are
  // still durably recorded above via whatsapp_webhook_events for audit purposes -- nothing is
  // silently dropped, it's just not promoted into org-scoped business data without a resolved org.
  //
  // Conversational disambiguation/auto-reply (WHATSAPP.md §1.2-1.3) is not built here. Correction
  // (audit 2026-11-21): verified_phone_numbers IS populated by migration 106's OTP flow, so a
  // verified tenant's message resolves today; the two-way assistant is planned in
  // docs/WHATSAPP_AI_AUDIT.md. Media messages arrive with a readable body ("[image] caption") and
  // their media handle stays in the ledger payload; nothing is downloaded here.
  let inboundMessageId: string | null = null;
  if (matches.length === 1) {
    const match = matches[0]!;
    const { data: inboundRow, error: messageError } = await serviceClient
      .from('whatsapp_messages')
      .insert({
        org_id: match.orgId,
        direction: 'inbound',
        to_number: PLATFORM_WHATSAPP_NUMBER,
        from_number: fromNumber,
        related_entity_type: match.entityType,
        related_entity_id: match.entityId,
        body: event.body ?? null,
        status: 'delivered',
        provider_message_id: providerEventId,
        provider_event_at: event.providerTimestamp ?? null,
      })
      .select('id')
      .maybeSingle();
    inboundMessageId = (inboundRow?.id as string | undefined) ?? null;
    if (messageError && messageError.code !== '23505') {
      // Same reasoning as processStatusCallback (WA-05): undo the ledger row so the redelivery
      // Meta makes after our 500 actually records the tenant's message instead of skipping it.
      await serviceClient
        .from('whatsapp_webhook_events')
        .delete()
        .eq('provider_name', 'meta')
        .eq('provider_event_id', providerEventId);
      throw new Error(messageError.message);
    }
  }

  // After the message is durably recorded: STOP / START, then the tenant assistant (migration 219).
  // Neither may fail the webhook -- the event is already recorded, and a 500 would only make Meta
  // redeliver an event the ledger now skips.
  try {
    await afterInboundRecorded(serviceClient, {
      fromNumber,
      matches,
      event,
      providerEventId,
      inboundMessageId,
    });
  } catch (err) {
    console.error('[whatsapp] post-processing of an inbound message failed', {
      message: err instanceof Error ? err.message : String(err),
    });
  }

  return { alreadyProcessed: false, eventType: 'message' };
}

async function afterInboundRecorded(
  serviceClient: SupabaseClient,
  input: {
    fromNumber: string | null;
    matches: { orgId: string; entityType: string; entityId: string }[];
    event: ReturnType<WhatsAppProvider['parseInboundEvent']>;
    providerEventId: string;
    inboundMessageId: string | null;
  },
): Promise<void> {
  const { fromNumber, matches, event } = input;
  if (!fromNumber) return;
  const { optOutKeyword } = await import('./tenantAssistant/intents');
  const keyword = event.body ? optOutKeyword(event.body) : null;
  const single = matches.length === 1 ? matches[0]! : null;

  if (keyword) {
    // The number is shared by every organisation, so STOP is platform-wide and works for any sender,
    // verified or not. A confirmation is sent only when the sender resolves to one organisation
    // (whatsapp_messages rows are org-scoped).
    if (keyword === 'stop') {
      const { error } = await serviceClient
        .from('whatsapp_channel_blocks')
        .upsert({ phone_e164: fromNumber, keyword: 'stop' }, { onConflict: 'phone_e164' });
      if (error) throw new Error(`STOP could not be recorded: ${error.message}`);
    } else {
      const { error } = await serviceClient
        .from('whatsapp_channel_blocks')
        .delete()
        .eq('phone_e164', fromNumber);
      if (error) throw new Error(`START could not be recorded: ${error.message}`);
    }
    // Consent record (migration 221): every tenancy verified for this number gets the event, so
    // each organisation's consent log shows the withdrawal/grant. Best effort: the block above is
    // what stops messages.
    for (const m of matches.filter((x) => x.entityType === 'tenant')) {
      const { error: consentError } = await serviceClient.rpc('record_tenant_consent', {
        p_tenant_id: m.entityId,
        p_event: keyword === 'stop' ? 'withdrawn' : 'granted',
        p_source: keyword === 'stop' ? 'stop_keyword' : 'start_keyword',
        p_consent_text_version: null,
        p_evidence: `WhatsApp keyword from the verified number (message ${input.providerEventId})`,
      });
      if (consentError) {
        console.error('[whatsapp] consent event not recorded', { message: consentError.message });
      }
    }
    if (single) {
      const { replies } = await import('./tenantAssistant/replies');
      await sendWhatsAppReply(serviceClient, {
        orgId: single.orgId,
        toPhone: fromNumber,
        body: keyword === 'stop' ? replies.stopped() : replies.started(),
        relatedEntityType: 'whatsapp_opt_out',
        relatedEntityId: single.entityId,
        actorUserId: null,
      });
    }
    return;
  }

  // Only senders matched to tenants through an OTP-verified number get the assistant. Unverified
  // senders (no match) get no automatic reply: nothing about anyone may be disclosed. A number
  // verified for SEVERAL tenancies chooses one explicitly (senderContext.ts) -- never a guess.
  const tenantMatches = matches.filter((m) => m.entityType === 'tenant');
  if (tenantMatches.length === 0) return;
  let target: { orgId: string; tenantId: string };
  if (tenantMatches.length === 1) {
    target = { orgId: tenantMatches[0]!.orgId, tenantId: tenantMatches[0]!.entityId };
  } else {
    const { resolveTenancy } = await import('./tenantAssistant/senderContext');
    const resolution = await resolveTenancy(
      serviceClient,
      fromNumber,
      tenantMatches,
      event.body ?? null,
    );
    if (resolution.kind === 'handled') return;
    target = { orgId: resolution.orgId, tenantId: resolution.tenantId };
  }
  const { handleTenantWhatsAppMessage } = await import('./tenantAssistant/assistant');
  await handleTenantWhatsAppMessage(serviceClient, {
    orgId: target.orgId,
    tenantId: target.tenantId,
    phoneE164: fromNumber,
    providerMessageId: input.providerEventId,
    body: event.body ?? null,
    messageType: event.messageType ?? null,
    media: event.media?.id
      ? { id: event.media.id, mimeType: event.media.mimeType, caption: event.media.caption }
      : null,
    whatsappMessageId: input.inboundMessageId,
  });
}

/** Idempotent, signature-verified inbound WhatsApp webhook processing -- the one call site
 * POST /api/v1/webhooks/whatsapp uses. Handles both event shapes Meta sends through the same
 * endpoint (delivery-status callbacks for outbound sends, and genuinely inbound messages). */
export async function processWhatsAppWebhookEvent(
  serviceClient: SupabaseClient,
  input: { rawBody: string; signatureHeader: string },
): Promise<ProcessWhatsAppWebhookResult> {
  const provider = getWhatsAppProvider();

  if (!provider.verifyWebhookSignature(input.rawBody, input.signatureHeader)) {
    throw new WhatsAppWebhookSignatureError('Invalid WhatsApp webhook signature');
  }

  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(input.rawBody);
  } catch {
    throw new WhatsAppWebhookPayloadError('WhatsApp webhook payload is not valid JSON');
  }

  // One delivery can batch several events (WA-02). They are processed in order; each is
  // independently idempotent, so if one fails part-way the route answers 500, Meta redelivers the
  // whole batch, and the events already recorded are skipped as already processed.
  const events: NonNullable<ProcessWhatsAppWebhookResult['events']> = [];
  for (const single of provider.splitWebhookPayload(parsedBody)) {
    const kind = provider.classifyWebhookEvent(single);
    if (kind === 'status_callback') {
      events.push(await processStatusCallback(serviceClient, provider, single));
    } else if (kind === 'message') {
      events.push(await processInboundMessage(serviceClient, provider, single));
    } else {
      // Unrecognized event shape (e.g. a template-status update this integration doesn't model)
      // -- accept and ignore. A real signature already proved authenticity; Meta should not keep
      // retrying an event this app deliberately doesn't act on.
      events.push({ alreadyProcessed: false, eventType: 'unknown' });
    }
  }

  return {
    alreadyProcessed: events.length > 0 && events.every((e) => e.alreadyProcessed),
    eventType: events[0]?.eventType ?? 'unknown',
    events: events.map((e) => ({ eventType: e.eventType, alreadyProcessed: e.alreadyProcessed })),
  };
}
