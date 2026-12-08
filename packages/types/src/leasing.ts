import type {
  TenantStatus,
  ApplicationScreeningStatus,
  ApplicationStatus,
  ApplicationDecision,
  RentFrequency,
  LeaseStatus,
  LeaseSource,
  RentScheduleStatus,
  LeaseTemplateStatus,
  TenantInvitationDeliveryChannel,
  OwnerInvitationDeliveryChannel,
} from './enums';

// Leasing-domain types (DATABASE.md §4). `Tenant` is the first of this family (TASKS.md M8);
// Application/Lease/LeaseTenant/RentSchedule join it here (TASKS.md M9/M10) rather than growing
// portfolio.ts (§3) past its own domain.

export interface Tenant {
  id: string;
  orgId: string;
  userId: string | null;
  fullName: string;
  email: string | null;
  phone: string | null;
  /** Pointer into `encrypted_secrets` (DATABASE.md §11) -- never a plaintext ID number. */
  idNumberRef: string | null;
  status: TenantStatus;
  emergencyContactName: string | null;
  emergencyContactPhone: string | null;
  emergencyContactRelationship: string | null;
  createdAt: string;
  updatedAt: string;
}

export type TenantDraft = Pick<Tenant, 'fullName' | 'email' | 'phone'>;

export interface Application {
  id: string;
  orgId: string;
  propertyId: string;
  unitId: string;
  applicantName: string;
  applicantEmail: string | null;
  applicantPhone: string | null;
  popiaConsentAt: string | null;
  screeningConsentAt: string | null;
  screeningStatus: ApplicationScreeningStatus;
  status: ApplicationStatus;
  decision: ApplicationDecision | null;
  decisionReason: string | null;
  decidedBy: string | null;
  decidedAt: string | null;
  /** Internal landlord/staff notes -- V1 simplification, 2026-08-01. Never applicant-visible. */
  notes: string | null;
  // Applicant self-service fields (migration 20260101000132) -- filled in by the applicant
  // themselves via submit_application_by_token(), or left null for a staff-entered application.
  dateOfBirth: string | null;
  currentAddress: string | null;
  employmentStatus: string | null;
  employerName: string | null;
  monthlyIncome: number | null;
  householdSize: number | null;
  /** Free text the APPLICANT wrote about themselves -- distinct from `notes` (staff-internal). */
  applicantNotes: string | null;
  submittedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface Lease {
  id: string;
  orgId: string;
  unitId: string;
  startDate: string;
  endDate: string | null;
  rentAmount: number;
  rentFrequency: RentFrequency;
  depositAmount: number;
  status: LeaseStatus;
  source: LeaseSource;
  sourceDocumentId: string | null;
  sourceApplicationId: string | null;
  /** Migration 238 (TD-99): 'unsigned_agreement' = a rental agreement recorded for billing without a
   *  signed lease document; startDate is then the confirmed billing start. */
  agreementBasis?: 'standard' | 'unsigned_agreement';
  /** Unsigned agreements only: whether the signed lease is now on file. */
  paperworkStatus?: 'pending' | 'on_file' | null;
  /** false = no automatic rent schedules (utility and manual invoices still work). */
  recurringRentInvoicing?: boolean;
  rentAmountExclVat?: number | null;
  rentVatPercent?: number | null;
  billingAuthorisedAt?: string | null;
  agreementGroupId?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface LeaseTenant {
  leaseId: string;
  tenantId: string;
  isPrimary: boolean;
  createdAt: string;
}

// PWA_V1_COMPLETION_PLAN.md #9. supersedesId links a replacement back to the row it replaced --
// the version-history mechanism: replacing never mutates/deletes the old row (so a lease already
// created against it stays valid), it archives the old row and inserts a new one pointing back.
export interface LeaseTemplate {
  id: string;
  orgId: string;
  name: string;
  storagePath: string;
  originalFileName: string;
  mimeType: string;
  fileSizeBytes: number;
  isDefault: boolean;
  status: LeaseTemplateStatus;
  supersedesId: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

// PRODUCT DECISION 2 (2026-08-03). Never carries token_hash/short_code_hash -- those exist only
// in the DB and are never returned to any client except the one-time plaintext at creation
// (CreateTenantInvitationResult below).
export interface TenantInvitation {
  id: string;
  orgId: string;
  tenantId: string;
  deliveryChannel: TenantInvitationDeliveryChannel;
  destinationHint: string | null;
  expiresAt: string;
  acceptedAt: string | null;
  acceptedByUserId: string | null;
  revokedAt: string | null;
  createdByUserId: string;
  failedAttemptCount: number;
  resendCount: number;
  createdAt: string;
}

// Shared-access architecture pass (WORKLOG.md this date) -- mirrors TenantInvitation exactly,
// minus the short-code fields tenant invitations alone need (an owner invitation is always a
// single token, delivered to the owner directly by staff, never a walkthrough-typed code).
export interface OwnerInvitation {
  id: string;
  orgId: string;
  ownerId: string;
  deliveryChannel: OwnerInvitationDeliveryChannel;
  destinationHint: string | null;
  expiresAt: string;
  acceptedAt: string | null;
  acceptedByUserId: string | null;
  revokedAt: string | null;
  createdByUserId: string;
  resendCount: number;
  createdAt: string;
}

// The one-time plaintext response from create_tenant_invitation()/regenerate_tenant_invitation()
// -- shortCode is null unless it was explicitly requested.
export interface CreateTenantInvitationResult {
  invitationId: string;
  token: string;
  shortCode: string | null;
  expiresAt: string;
}

export interface RentSchedule {
  id: string;
  orgId: string;
  leaseId: string;
  dueDate: string;
  amount: number;
  status: RentScheduleStatus;
  generatedAt: string;
}
