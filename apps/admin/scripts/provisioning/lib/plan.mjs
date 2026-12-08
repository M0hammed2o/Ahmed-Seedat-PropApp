// Organisation provisioning plan: schema, validation, hashing and PENDING detection.
//
// A plan is a JSON file. The literal string "PENDING" is accepted for every value that a human
// still has to decide; a step that depends on a PENDING value is blocked and reported, never
// guessed. Unknown keys are rejected (a typo such as "utilites" must not silently disable a guard).

import { createHash } from 'node:crypto';
import { z } from 'zod';

export const PENDING = 'PENDING';
export const PLAN_SCHEMA_VERSION = 1;

/** Organisation roles a plan may give a staff member (never 'principal': that is the account holder). */
export const STAFF_ORG_ROLES = ['manager', 'agent', 'accountant', 'viewer'];
/** Property roles the "Add staff member" flow offers (packages/types STAFF_PROPERTY_ROLES). */
export const STAFF_PROPERTY_ROLES = [
  'administrator',
  'property_manager',
  'accountant',
  'maintenance_manager',
  'read_only',
];
export const ORG_TYPES = ['owner_managed', 'agency'];

const pendingOr = (schema) => z.union([z.literal(PENDING), schema]);
const keySchema = z.string().regex(/^[a-z][a-z0-9_-]{1,39}$/, 'use 2-40 chars: a-z, 0-9, _ or -');
const emailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .max(254)
  .pipe(z.email({ message: 'invalid email address' }));
const nameSchema = z.string().trim().min(1).max(200);

const personSchema = z.strictObject({
  key: keySchema,
  fullName: pendingOr(nameSchema),
  email: pendingOr(emailSchema),
  // true only once someone has confirmed the mailbox is used by this person alone. An activation
  // link sent to a shared mailbox would give everyone who reads it this person's access.
  mailboxOwnershipConfirmed: z.union([z.literal(true), z.literal(PENDING)]),
  notes: z.string().max(2000).optional(),
});

const propertyRefSchema = z
  .strictObject({
    label: z.string().trim().min(1).max(200).optional(),
    propertyId: z.uuid().optional(),
    propertyRole: pendingOr(z.enum(STAFF_PROPERTY_ROLES)),
  })
  .superRefine((ref, ctx) => {
    if ((ref.label === undefined) === (ref.propertyId === undefined)) {
      ctx.addIssue({ code: 'custom', message: 'give exactly one of "label" or "propertyId"' });
    }
  });

const propertyAccessSchema = pendingOr(
  z.discriminatedUnion('mode', [
    z.strictObject({ mode: z.literal('all') }),
    z.strictObject({
      mode: z.literal('selected'),
      properties: z.array(propertyRefSchema).min(1).max(500),
    }),
  ]),
);

const memberSchema = z.strictObject({
  personKey: keySchema,
  role: pendingOr(z.enum(STAFF_ORG_ROLES)),
  propertyAccess: propertyAccessSchema,
  notes: z.string().max(2000).optional(),
});

export const planSchema = z
  .strictObject({
    schemaVersion: z.literal(PLAN_SCHEMA_VERSION),
    provisioningKey: z
      .string()
      .regex(/^[a-z0-9][a-z0-9-]{2,63}$/, 'use 3-64 chars: a-z, 0-9 or -, starting alphanumeric'),
    organisation: z.strictObject({
      legalName: pendingOr(nameSchema),
      tradingName: pendingOr(nameSchema).nullable().optional(),
      orgType: pendingOr(z.enum(ORG_TYPES)),
      // Bind to an organisation that already exists (for example one the owner created through
      // self-service sign-up). Never created; verified against legalName and the principal.
      existingOrgId: z.uuid().nullable().optional(),
      // A new organisation is refused when the account holder already runs another one (a likely
      // sign that it exists under a slightly different name). Set true only when a second
      // organisation for the same person is intended.
      allowSecondOrganisationForHolder: z.boolean().optional(),
    }),
    people: z.array(personSchema).min(1).max(50),
    accountHolder: z.strictObject({
      personKey: pendingOr(keySchema),
      candidates: z.array(keySchema).max(10).optional(),
    }),
    members: z.array(memberSchema).max(50).default([]),
    utilities: z.strictObject({ enabled: pendingOr(z.boolean()) }),
    subscription: z.strictObject({
      approved: pendingOr(z.boolean()),
      approvalReference: pendingOr(z.string().trim().min(3).max(200)).nullable().optional(),
    }),
    activation: z.strictObject({ appUrl: pendingOr(z.url()) }),
    notes: z.array(z.string().max(2000)).max(50).optional(),
  })
  .superRefine((plan, ctx) => {
    const issue = (path, message) => ctx.addIssue({ code: 'custom', path, message });
    const keys = new Set();
    const emails = new Set();
    plan.people.forEach((person, i) => {
      if (keys.has(person.key)) issue(['people', i, 'key'], `duplicate person key "${person.key}"`);
      keys.add(person.key);
      if (person.email !== PENDING) {
        if (emails.has(person.email)) issue(['people', i, 'email'], 'duplicate email');
        emails.add(person.email);
      }
    });
    const holderKey = plan.accountHolder.personKey;
    if (holderKey !== PENDING && !keys.has(holderKey)) {
      issue(['accountHolder', 'personKey'], `no person with key "${holderKey}"`);
    }
    (plan.accountHolder.candidates ?? []).forEach((key, i) => {
      if (!keys.has(key)) issue(['accountHolder', 'candidates', i], `no person with key "${key}"`);
    });
    const memberKeys = new Set();
    plan.members.forEach((member, i) => {
      if (!keys.has(member.personKey)) {
        issue(['members', i, 'personKey'], `no person with key "${member.personKey}"`);
      }
      if (memberKeys.has(member.personKey)) {
        issue(['members', i, 'personKey'], `"${member.personKey}" is listed twice`);
      }
      memberKeys.add(member.personKey);
      if (holderKey !== PENDING && member.personKey === holderKey) {
        issue(
          ['members', i, 'personKey'],
          'the account holder is the principal; remove their staff-member entry',
        );
      }
      if (member.propertyAccess !== PENDING && member.propertyAccess.mode === 'selected') {
        const seen = new Set();
        member.propertyAccess.properties.forEach((ref, j) => {
          const id = ref.propertyId ? `id:${ref.propertyId}` : `label:${ref.label}`;
          if (seen.has(id)) issue(['members', i, 'propertyAccess', 'properties', j], 'duplicate');
          seen.add(id);
        });
      }
    });
    if (plan.subscription.approved === true) {
      const ref = plan.subscription.approvalReference;
      if (typeof ref !== 'string' || ref === PENDING) {
        issue(
          ['subscription', 'approvalReference'],
          'an approved subscription needs an approval reference',
        );
      }
    }
    if (plan.activation.appUrl !== PENDING) {
      const url = new URL(plan.activation.appUrl);
      const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
      if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) {
        issue(['activation', 'appUrl'], 'must be https (http only for localhost)');
      }
      if (url.pathname !== '/' || url.search || url.hash || url.username || url.password) {
        issue(['activation', 'appUrl'], 'give the bare origin, e.g. https://app.example.invalid');
      }
    }
  });

export class PlanError extends Error {
  constructor(message, issues = []) {
    super(message);
    this.name = 'PlanError';
    this.issues = issues;
  }
}

export function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Every JSON path whose value is the literal "PENDING", e.g. "people[1].email". */
export function findPendingPaths(value, path = '') {
  if (value === PENDING) return [path || '(root)'];
  if (Array.isArray(value)) {
    return value.flatMap((item, i) => findPendingPaths(item, `${path}[${i}]`));
  }
  if (value && typeof value === 'object') {
    return Object.entries(value).flatMap(([key, item]) =>
      findPendingPaths(item, path ? `${path}.${key}` : key),
    );
  }
  return [];
}

/**
 * Parses and validates plan bytes. The SHA-256 is computed over exactly the bytes that are parsed,
 * so the value an operator confirms is the plan that runs.
 */
/** First key repeated within one object of an already-valid JSON text, or null. */
function findRepeatedKey(text) {
  const stack = [];
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"')
        j += text.charCodeAt(j) === 92 /* backslash */ ? 2 : 1;
      const top = stack[stack.length - 1];
      if (top?.keys && top.expectKey) {
        const key = JSON.parse(text.slice(i, j + 1));
        if (top.keys.has(key)) return key;
        top.keys.add(key);
        top.expectKey = false;
      }
      i = j;
    } else if (c === '{') stack.push({ keys: new Set(), expectKey: true });
    else if (c === '[') stack.push({ keys: null, expectKey: false });
    else if (c === '}' || c === ']') stack.pop();
    else if (c === ',' && stack[stack.length - 1]?.keys) stack[stack.length - 1].expectKey = true;
  }
  return null;
}

export function parsePlan(bytes) {
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(String(bytes), 'utf8');
  const planSha256 = sha256Hex(buffer);
  let raw;
  try {
    raw = JSON.parse(buffer.toString('utf8').replace(/^\uFEFF/, ''));
  } catch (err) {
    throw new PlanError(`plan is not valid JSON: ${err.message}`);
  }
  // JSON.parse keeps the LAST of repeated keys, so a reviewer reading the file could see a different
  // value from the one that runs (twelfth review). Refuse any repeated key.
  const repeated = findRepeatedKey(buffer.toString('utf8').replace(/^\uFEFF/, ''));
  if (repeated !== null) throw new PlanError(`plan repeats the key "${repeated}" in one object`);
  const result = planSchema.safeParse(raw);
  if (!result.success) {
    const issues = result.error.issues.map((i) => `${formatPath(i.path)}: ${i.message}`);
    throw new PlanError(`plan is invalid (${issues.length} issue(s))`, issues);
  }
  return { plan: result.data, planSha256, pendingPaths: findPendingPaths(raw) };
}

function formatPath(path) {
  const text = path.reduce(
    (acc, part) => (typeof part === 'number' ? `${acc}[${part}]` : acc ? `${acc}.${part}` : part),
    '',
  );
  return text || '(root)';
}

/** Fields of a person that block any step involving that person. */
export function personPendingFields(person, index) {
  const out = [];
  for (const field of ['fullName', 'email', 'mailboxOwnershipConfirmed']) {
    if (person[field] === PENDING) out.push(`people[${index}].${field}`);
  }
  return out;
}
