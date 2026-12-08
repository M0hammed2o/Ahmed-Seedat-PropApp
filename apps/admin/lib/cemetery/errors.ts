import 'server-only';
import { jsonError } from '@/lib/smartUtility/http';

// Maps the cemetery_* exceptions raised by migration 184's functions and triggers to HTTP responses. Deny-by-default
// (same rule as lib/safeError.ts): only these known codes reach the browser, with fixed wording; anything else is
// logged server-side and answered with the caller's generic fallback.

const KNOWN: Record<string, { status: number; message: string }> = {
  cemetery_site_not_found: { status: 404, message: 'Grave site not found.' },
  cemetery_section_not_found: { status: 404, message: 'Section not found.' },
  cemetery_sale_not_found: { status: 404, message: 'Sale not found.' },
  cemetery_purchaser_not_found: { status: 404, message: 'Purchaser not found.' },
  cemetery_site_already_sold: {
    status: 409,
    message: 'This grave site has already been sold. Refresh to see its current status.',
  },
  cemetery_site_unavailable: {
    status: 409,
    message: 'This grave site is marked unavailable and cannot be sold.',
  },
  cemetery_site_reserved_for_other: {
    status: 409,
    message:
      'This grave site is reserved for a different purchaser. Release the reservation first.',
  },
  cemetery_site_not_available: {
    status: 409,
    message: 'Only an available grave site can be reserved or withdrawn.',
  },
  cemetery_site_not_reserved: { status: 409, message: 'This grave site is not reserved.' },
  cemetery_site_not_unavailable: { status: 409, message: 'This grave site is not withdrawn.' },
  cemetery_site_not_sold: {
    status: 409,
    message: 'Record the sale or grant of rights before recording a burial.',
  },
  cemetery_site_full: {
    status: 409,
    message: 'This grave site has no interment left under its burial rules.',
  },
  cemetery_site_has_active_sale: { status: 409, message: 'This grave site has an active sale.' },
  cemetery_site_requires_sale: {
    status: 409,
    message: 'A site can only be marked sold by recording a sale.',
  },
  cemetery_sale_not_active: {
    status: 409,
    message: 'Payments can only be recorded against an active sale.',
  },
  cemetery_payment_exceeds_balance: {
    status: 409,
    message: 'The payment is more than the balance due.',
  },
  cemetery_invalid_price: { status: 400, message: 'The selling price must be greater than zero.' },
  cemetery_invalid_deposit: {
    status: 400,
    message: 'The deposit must be between zero and the selling price.',
  },
  cemetery_invalid_amount: {
    status: 400,
    message: 'The amount must be greater than zero.',
  },
  cemetery_reason_required: { status: 400, message: 'Give a reason.' },
  cemetery_plot_required: {
    status: 400,
    message:
      'A maintenance charge must name the plot it maintains. Use Plot maintenance to enrol plots.',
  },
  cemetery_faq_needs_staff: {
    status: 403,
    message: 'An answer is published by a signed-in staff member.',
  },
  cemetery_invalid_schedule: { status: 400, message: 'Choose a day from 1 to 28.' },
  cemetery_proposal_decided: {
    status: 409,
    message: 'This statement run has already been decided.',
  },
  cemetery_proposal_not_found: { status: 404, message: 'Statement run not found.' },
  cemetery_contact_too_old: {
    status: 400,
    message: 'A contact can be logged at most 30 days after it happened.',
  },
  cemetery_plot_not_sold: {
    status: 409,
    message: 'This plot has no active sale, so it cannot carry a maintenance charge.',
  },
  cemetery_not_rights_holder: {
    status: 409,
    message: 'That customer is not the current rights holder of this plot.',
  },
  cemetery_payer_archived: { status: 409, message: 'That customer record is archived.' },
  cemetery_responsible_unconfirmed: {
    status: 409,
    message:
      'Confirm who pays for this plot (for its current rights holder) before switching its maintenance charge on.',
  },
  cemetery_invalid_selection: { status: 400, message: 'Select between 1 and 2,000 plans.' },
  cemetery_plot_designated: {
    status: 409,
    message: 'This plot is designated internal or exempt. End the designation first.',
  },
  cemetery_plot_has_charge: {
    status: 409,
    message: "Suspend or end this plot's maintenance charge before designating it.",
  },
  cemetery_no_designation: { status: 409, message: 'This plot has no designation to end.' },
  cemetery_invalid_designation: { status: 400, message: 'Choose internal or exempt.' },
  cemetery_invalid_enrolment: { status: 400, message: 'Give a start date and a description.' },
  cemetery_reservation_end_in_past: {
    status: 400,
    message: 'The new end date must be today or later.',
  },
  cemetery_future_date: {
    status: 400,
    message: 'That date is in the future. Record only what has already happened.',
  },
  cemetery_out_of_order: {
    status: 409,
    message:
      "That date is earlier than this grave site's existing history (or the sale's last payment).",
  },
  cemetery_payment_before_sale: {
    status: 400,
    message: 'The payment date is before the sale date.',
  },
  cemetery_sale_has_burial: {
    status: 409,
    message: 'A burial is recorded under this sale, so it cannot be cancelled.',
  },
  cemetery_invalid_site_count: {
    status: 400,
    message: 'A section can have between 1 and 2,000 sites.',
  },
};

// Codes whose database message (the text after "code:") was written for people and carries no personal information:
// the rules of migrations 191 onwards (catalogue, scheduling, billing, documents). Returned as written.
const PASSTHROUGH: Record<string, number> = {
  cemetery_not_found: 404,
  cemetery_price_book_not_found: 404,
  cemetery_price_item_not_found: 404,
  cemetery_package_not_found: 404,
  cemetery_price_book_must_start_draft: 400,
  cemetery_price_book_empty: 409,
  cemetery_price_book_locked: 409,
  cemetery_price_book_not_draft: 409,
  cemetery_price_book_not_active: 409,
  cemetery_price_book_not_started: 409,
  cemetery_price_book_backdated: 409,
  cemetery_price_book_end_invalid: 400,
  cemetery_price_book_overlap: 409,
  cemetery_percent_reference_invalid: 409,
  cemetery_package_empty: 409,
  cemetery_package_invalid: 409,
  cemetery_package_item_other_book: 400,
  cemetery_package_option_invalid: 400,
  cemetery_invalid_selection: 400,
  cemetery_invalid_quantity: 400,
  cemetery_invalid_valid_from: 400,
  cemetery_duplicate_line: 400,
  cemetery_percent_base_missing: 400,
  cemetery_negative_fee: 400,
  cemetery_positive_discount: 400,
  cemetery_quote_negative: 400,
  // Migration 192: customers, consent, transfers
  cemetery_person_immutable: 400,
  cemetery_consent_immutable: 400,
  cemetery_holder_requires_transfer: 409,
  cemetery_transfer_not_found: 404,
  cemetery_transfer_same_holder: 409,
  cemetery_transfer_already_open: 409,
  cemetery_transfer_four_eyes: 409,
  cemetery_transfer_decided: 409,
  cemetery_transfer_stale: 409,
  // Migration 193: ledger
  cemetery_forbidden: 403,
  cemetery_price_book_not_in_force: 409,
  cemetery_invoice_not_found: 404,
  cemetery_invoice_not_positive: 400,
  cemetery_invalid_lines: 400,
  cemetery_invoice_void: 409,
  cemetery_invoice_has_activity: 409,
  cemetery_invoice_not_creditable: 409,
  cemetery_credit_exceeds_outstanding: 409,
  cemetery_evidence_required: 400,
  cemetery_invoice_not_payable: 409,
  cemetery_allocation_exceeds: 409,
  cemetery_payment_not_found: 404,
  cemetery_plan_fees_not_cleared: 409,
  cemetery_invalid_plan: 400,
  cemetery_plan_exists: 409,
  cemetery_plan_not_found: 404,
  cemetery_invalid_plan_status: 409,
  cemetery_future_period: 400,
  // Migration 194: scheduling
  cemetery_schedule_not_configured: 409,
  cemetery_slot_spans_days: 400,
  cemetery_slot_in_past: 400,
  cemetery_slot_notice: 409,
  cemetery_slot_too_far: 409,
  cemetery_slot_closed: 409,
  cemetery_slot_outside_hours: 409,
  cemetery_slot_full: 409,
  cemetery_invalid_source: 400,
  cemetery_urgent_reason_required: 400,
  cemetery_booking_conflict: 409,
  cemetery_booking_not_found: 404,
  cemetery_booking_not_requested: 409,
  cemetery_booking_closed: 409,
  cemetery_booking_not_confirmed: 409,
  cemetery_booking_not_started: 409,
  cemetery_burial_not_found: 404,
  cemetery_assignee_not_member: 400,
  cemetery_task_not_found: 404,
  cemetery_invalid_task_status: 400,
  // Migration 195: documents
  cemetery_document_immutable: 409,
  cemetery_document_link_required: 400,
  cemetery_document_not_found: 404,
  cemetery_document_superseded: 409,
  cemetery_document_four_eyes: 409,
  cemetery_template_not_found: 404,
  cemetery_template_not_draft: 409,
  cemetery_approval_reference_required: 400,
  cemetery_template_title_deed: 400,
  cemetery_template_immutable: 409,
  cemetery_rules_reference_required: 400,
  cemetery_invalid_document_kind: 400,
  cemetery_final_document_blocked: 409,
  cemetery_template_missing: 409,
  cemetery_document_revoked: 409,
  // Migration 196: bank reconciliation
  cemetery_bank_account_not_found: 404,
  cemetery_bank_rows_invalid: 400,
  cemetery_bank_file_already_imported: 409,
  cemetery_bank_tx_not_found: 404,
  cemetery_bank_tx_decided: 409,
  cemetery_bank_tx_debit: 400,
  cemetery_bank_tx_immutable: 409,
  cemetery_evidence_invalid: 400,
  cemetery_evidence_in_use: 409,
  cemetery_demo_payment: 400,
  cemetery_clearance_reference_required: 400,
  cemetery_resource_unavailable: 409,
  // Migration 197: messaging
  cemetery_invalid_message: 400,
  cemetery_conversation_not_found: 404,
  cemetery_invalid_conversation_state: 400,
  cemetery_invalid_language: 400,
  // Migration 198: record import
  cemetery_import_rows_invalid: 400,
  cemetery_import_duplicate_file: 409,
  cemetery_import_row_invalid: 400,
  cemetery_location_invalid: 400,
  cemetery_location_outside: 400,
  // Migration 215: verified grave locations (counts only, no personal data)
  cemetery_location_not_survey: 400,
  cemetery_import_not_found: 404,
  cemetery_import_rolled_back: 409,
  cemetery_import_history_final: 409,
  cemetery_import_in_use: 409,
};

/** Registers further pass-through codes (used by later cemetery modules for their own rule messages). */
export function registerCemeteryErrorCodes(codes: Record<string, number>) {
  Object.assign(PASSTHROUGH, codes);
}

export function cemeteryDbError(
  error: { message: string; code?: string },
  fallback: string,
  context: string,
) {
  const code = error.message.split(':')[0]?.trim() ?? '';
  const passthrough = PASSTHROUGH[code];
  if (passthrough) {
    const detail = error.message.slice(code.length + 1).trim();
    return jsonError(
      passthrough,
      code,
      detail ? `${detail.charAt(0).toUpperCase()}${detail.slice(1)}.` : 'That is not allowed.',
    );
  }
  const known = KNOWN[code];
  if (known) {
    // The balance message carries the amount still due, which is useful and not sensitive (the caller can read it).
    const detail =
      code === 'cemetery_payment_exceeds_balance'
        ? error.message.split(':').slice(1).join(':').trim()
        : '';
    return jsonError(
      known.status,
      code,
      detail
        ? `${known.message} (${detail.replace('balance due is', 'Balance due: R')})`
        : known.message,
    );
  }
  if (error.code === '42501')
    return jsonError(403, 'forbidden', 'You do not have permission to do that.');
  if (error.code === '23505') return jsonError(409, 'conflict', 'That record already exists.');
  console.error(`[cemetery] ${context}: ${error.message}`);
  return jsonError(500, 'cemetery_error', fallback);
}
