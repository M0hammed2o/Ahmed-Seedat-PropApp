export const MAX_EXTRACTION_RETRIES = 3;

export const SIGNED_URL_TTL_SECONDS = {
  preview: 300,
  download: 60,
} as const;

export const RATE_LIMITS = {
  // requests per window, per authenticated user (or per source IP for unauthenticated routes) --
  // enforced via check_rate_limit()/lib/rateLimit.ts (PWA_V1_COMPLETION_PLAN.md #19,
  // TECHNICAL_DEBT_REGISTER.md TD-10 -- was a scaffolded placeholder with no backing store until
  // this closed it).
  // TECHNICAL_DEBT_REGISTER.md TD-31, closed 2026-08-06 (Stage 7): these three now have a real
  // server-side hook point (apps/admin/app/api/v1/auth/*) to actually enforce against --
  // previously scaffolded but unreachable, since the client called Supabase Auth directly with no
  // route handler in between.
  loginAttemptsPerMinute: 10,
  signupAttemptsPerMinute: 5,
  passwordResetAttemptsPerMinute: 5,
  // Production signup/onboarding (WORKLOG.md this date): the "Check your email" screen's own
  // resend button. Lower than signup itself -- a legitimate user rarely needs more than one or
  // two resends in a minute; this is the anti-abuse floor, the UI's own client-side cooldown
  // (see CheckEmailScreen.tsx) is the primary friction a real user actually experiences.
  resendVerificationAttemptsPerMinute: 3,
  mfaVerifyAttemptsPerMinute: 10,
  // Email-confirmation cross-device-safe rewrite (WORKLOG.md this date): the explicit "Confirm
  // email address" button on /auth/confirm, POST /api/v1/auth/confirm. Same floor as MFA verify --
  // a real user needs at most a couple of clicks (the UI already disables the button after one),
  // this is the anti-abuse ceiling against a token being brute-forced.
  emailConfirmAttemptsPerMinute: 10,
  uploadRequestsPerMinute: 20,
  webhookRequestsPerMinute: 120,
  // A signed-in caller guessing invite tokens for other orgs (POST .../invites/accept) -- tokens
  // are UUIDs (impractical to brute-force regardless), this is defense in depth, not the only
  // protection.
  inviteAcceptAttemptsPerMinute: 10,
  // Provisioned-staff account model (this date): POST /api/v1/staff/activate, the unauthenticated
  // token_hash -> verifyOtp()+set-password step. Same floor as email-confirm/MFA -- a real
  // employee needs at most a couple of clicks; the ceiling is against a hashed_token being
  // brute-forced (GoTrue's own hashed_token is not a UUID, so this matters more than the
  // invite-accept case above).
  staffActivationAttemptsPerMinute: 10,
  // Phase 0 (TD-82, 2026-11-01): the public applicant routes (/api/v1/apply/:token/*) had no limit
  // at all, including OCR (a paid Google call per document) and uploads. Per token (one
  // application) and per source IP (generous: an office or a mobile carrier can put many
  // applicants behind one address). OCR is limited per hour; extraction of a completed document is
  // already idempotent, so a real applicant never needs more than a handful.
  publicApplicationRequestsPerMinutePerToken: 60,
  publicApplicationRequestsPerMinutePerIp: 120,
  publicApplicationOcrPerHourPerToken: 20,
  publicApplicationOcrPerHourPerIp: 100,
  // Cemetery public website and holder portal (migrations 200/201). Per source IP and, for submissions, per website
  // key. The database adds its own per-contact throttles behind these (3 enquiries a day, 3 sign-in codes per 15 min).
  cemeteryPublicCataloguePerMinutePerIp: 60,
  cemeteryPublicSubmitPerHourPerIp: 10,
  cemeteryPublicSubmitPerHourPerKey: 300,
  cemeteryPortalStartPer15MinPerIp: 10,
  cemeteryPortalVerifyPer15MinPerIp: 30,
  cemeteryPortalRequestsPerMinutePerIp: 60,
  // TD-103 (2026-12-06): staging a rental schedule parses and reconciles a whole workbook on the
  // server (bounded, but CPU-heavy). Signed-in principals/managers only; a real import needs a
  // handful of uploads.
  rentalScheduleStagesPerHourPerUser: 30,
} as const;

export const BIOMETRIC_LOCK_DEFAULT_TIMEOUT_SECONDS = 60;

// Commercial onboarding, R0-to-R5 revision (WORKLOG.md this date): controlled live PayFast
// production testing established that a R0.00 initial subscription amount reliably fails PayFast's
// own card-authorization step (error 06, occurring AFTER a real FNB 3D Secure approval, before any
// ITN reaches Proplyst) on this merchant/acquirer path -- reproduced twice, including after the
// card's own issuer-side limits were raised, ruling out a card-configuration cause. A R1.00 amount
// was separately rejected outright by PayFast before card entry ("subscription amount is outside
// the limits set by the merchant or PayFast") -- R5.00 is PayFast's own documented minimum for any
// non-zero subscription amount. A real R5.00 checkout with the same card completed end-to-end:
// 3D Secure approved, PayFast tokenised the card, a genuine ITN reached Proplyst, the payment
// method and provider subscription token were both persisted. This is charged ONCE, to verify the
// card genuinely works -- it is not the first subscription payment; the selected plan's recurring
// amount is only ever charged when the 30-day trial ends (see startTrialActivationCheckout()).
export const TRIAL_ACTIVATION_CARD_VERIFICATION_FEE_ZAR = 5;
