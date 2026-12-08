import 'server-only';

// Landlord/staff launch-hardening pass (WORKLOG.md 2026-08-26), Section 34: two real production
// bugs were manually found where a raw Postgres/PostgREST error string ("null value in column
// account_id...", "DELETE requires a WHERE clause") reached the end user directly, because the
// calling route did `message: error.message` straight from a Supabase/RPC error object. That
// pattern exists at ~80 call sites across this app (a full sweep is scoped as a P1 follow-up, not
// this pass) -- this helper is the one new, reusable mechanism, applied first to the two routes
// with a manually-confirmed leak (expense recording, owner-statement generation).
//
// Deny-by-default, not a blocklist of "known-bad" patterns: unless the message matches one of
// this codebase's own established prefixed-exception convention (`raise exception
// 'some_code: friendly text'`, already used by commercial_setup_required/property_limit_reached/
// owner_subscription_required/chart_of_accounts_incomplete), the caller-supplied fallback is
// always returned instead -- never the raw message. The real error is still logged server-side
// (visible in Render/Supabase logs), so nothing is hidden from engineering, only from the browser.
const KNOWN_SAFE_PREFIXES = [
  'commercial_setup_required:',
  'property_limit_reached:',
  'owner_subscription_required:',
  'chart_of_accounts_incomplete:',
  // Property/unit lifecycle pass (WORKLOG.md this date, migration 20260101000148):
  // get_property_deletion_blockers()/get_unit_deletion_blockers()/hard_delete_property()/
  // hard_delete_unit()/archive_unit()/restore_unit()'s own raised messages.
  'not_found:',
  'insufficient_permission:',
  'property_deletion_blocked:',
  'unit_deletion_blocked:',
  'unit_has_active_lease:',
  'unit_not_archived:',
  // Property archive/restore RPC pass (WORKLOG.md this date, migration 20260101000149):
  // archive_property()/restore_property()'s own raised messages.
  'property_has_active_leases:',
  'property_not_archived:',
  // Occupancy without a lease (migration 233) and rental-schedule imports (234): every message
  // after these prefixes is written for end users in the SQL itself.
  'unit_has_current_occupancy:',
  'unit_already_occupied:',
  'unit_archived:',
  'occupancy_unit_mismatch:',
  'occupancy_closed:',
  'invalid_units:',
  'invalid_balance:',
  'invalid_field:',
  'invalid_plan:',
  'invalid_rows:',
  'import_not_staged:',
  'import_not_committed:',
  // Rental agreements without a signed lease (migration 238, TD-99).
  'occupancy_not_verified:',
  'rent_tracking_backdated:',
  'rent_vat_required:',
  'rent_tracking_already_started:',
  'unit_already_leased:',
  // Accounting cutover (migration 239, TD-100).
  'cutover_not_draft:',
  'cutover_not_approved:',
  'cutover_changed:',
  'cutover_blocked:',
  'cutover_not_posted:',
  'cutover_in_use:',
  'opening_balance_locked:',
  'opening_credit_locked:',
];

export function safeErrorMessage(
  error: { message: string },
  fallback: string,
  context?: string,
): string {
  for (const prefix of KNOWN_SAFE_PREFIXES) {
    if (error.message.startsWith(prefix)) {
      return error.message.slice(prefix.length).trim();
    }
  }
  console.error(`[safeError]${context ? ` ${context}:` : ''}`, error.message);
  return fallback;
}
