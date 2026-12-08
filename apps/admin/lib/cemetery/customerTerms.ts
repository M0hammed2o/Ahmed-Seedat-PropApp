// Customer vocabulary shared by server routes and client forms (no server-only imports here).

export const PERSON_ROLES = [
  'family',
  'beneficiary',
  'authorised_representative',
  'next_of_kin',
] as const;
export const PERSON_ROLE_LABEL: Record<(typeof PERSON_ROLES)[number], string> = {
  family: 'Family member',
  beneficiary: 'Beneficiary',
  authorised_representative: 'Authorised representative',
  next_of_kin: 'Next of kin',
};
export const CONSENT_CHANNELS = ['sms', 'whatsapp', 'email'] as const;
export const CONSENT_PURPOSES = [
  'reminders',
  'remembrance',
  'birthday',
  'marketing',
  'surveys',
] as const;
export const CONSENT_PURPOSE_LABEL: Record<(typeof CONSENT_PURPOSES)[number], string> = {
  reminders: 'Payment and maintenance reminders',
  remembrance: 'Anniversary / remembrance messages',
  birthday: 'Birthday messages',
  marketing: 'Promotions and news',
  surveys: 'Feedback surveys',
};
export const TRANSFER_REASONS = ['sale', 'inheritance', 'gift', 'correction', 'other'] as const;
