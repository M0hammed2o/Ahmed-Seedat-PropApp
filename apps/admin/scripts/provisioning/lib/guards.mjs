// Safety guards for the organisation provisioning tool. Every guarantee the tool makes about
// production, email, money and output files is enforced here, in one place, and unit tested.

import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';

export class GuardError extends Error {
  constructor(message) {
    super(message);
    this.name = 'GuardError';
  }
}

// ---------------------------------------------------------------------------------------------
// 1. Target guard: local stack only, unless --production AND the plan hash is confirmed in env.
// ---------------------------------------------------------------------------------------------

const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

export function isLocalSupabaseUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  if (url.username || url.password) return false;
  return LOCAL_HOSTNAMES.has(url.hostname);
}

/**
 * Refuses any non-local target unless BOTH `--production` was passed AND the environment variable
 * PROVISIONING_PRODUCTION_CONFIRM equals the SHA-256 of the exact plan file being run. Also
 * refuses `--production` against a local URL, so a production run can never be rehearsed by
 * accident against the wrong stack while the operator believes it is production (or vice versa).
 */
export function assertTargetAllowed({ supabaseUrl, production, productionConfirm, planSha256 }) {
  if (!supabaseUrl) throw new GuardError('PROVISIONING_SUPABASE_URL is not set');
  let url;
  try {
    url = new URL(supabaseUrl);
  } catch {
    throw new GuardError('PROVISIONING_SUPABASE_URL is not a valid URL');
  }
  const local = isLocalSupabaseUrl(supabaseUrl);
  if (local) {
    if (production) {
      throw new GuardError('--production was given but the target is a local stack; refusing');
    }
    return { local: true, host: url.host };
  }
  if (!production) {
    throw new GuardError(
      `refusing non-local target ${url.host}: only localhost/127.0.0.1 is allowed without --production`,
    );
  }
  if (url.protocol !== 'https:') {
    throw new GuardError('a production target must use https');
  }
  if (!productionConfirm || normaliseHash(productionConfirm) !== normaliseHash(planSha256)) {
    throw new GuardError(
      'refusing production target: PROVISIONING_PRODUCTION_CONFIRM must equal the SHA-256 of this plan file',
    );
  }
  return { local: false, host: url.host };
}

// ---------------------------------------------------------------------------------------------
// 2. Confirm-hash guard for every mutating mode.
// ---------------------------------------------------------------------------------------------

function normaliseHash(value) {
  return String(value ?? '')
    .trim()
    .toLowerCase();
}

export function assertConfirmHash(confirm, planSha256) {
  if (!confirm) {
    throw new GuardError('this mode changes data: pass --confirm <sha256 of the plan file>');
  }
  if (!/^[0-9a-f]{64}$/.test(normaliseHash(confirm))) {
    throw new GuardError('--confirm must be a 64-character hex SHA-256');
  }
  if (normaliseHash(confirm) !== normaliseHash(planSha256)) {
    throw new GuardError(
      '--confirm does not match the SHA-256 of the plan file (was the plan edited after review?)',
    );
  }
}

/** Rejects an anon/authenticated key early: the tool needs the service role and says so. */
export function assertServiceRoleKey(key) {
  if (!key) throw new GuardError('PROVISIONING_SERVICE_ROLE_KEY is not set');
  if (key.startsWith('sb_secret_')) return;
  if (key.startsWith('sb_publishable_')) {
    throw new GuardError('PROVISIONING_SERVICE_ROLE_KEY is a publishable key, not a service key');
  }
  const parts = key.split('.');
  if (parts.length !== 3) throw new GuardError('PROVISIONING_SERVICE_ROLE_KEY is not a JWT');
  let role;
  try {
    role = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')).role;
  } catch {
    throw new GuardError('PROVISIONING_SERVICE_ROLE_KEY could not be decoded');
  }
  if (role !== 'service_role') {
    throw new GuardError(`PROVISIONING_SERVICE_ROLE_KEY has role "${role}", not service_role`);
  }
}

/**
 * A local target may only be used with the Supabase CLI's local demo service key (`iss`
 * "supabase-demo"). Twelfth review: the local check looks at the hostname only, and a localhost
 * port can forward anywhere -- with a hosted project's key that would skip --production and the
 * plan-hash confirmation.
 */
export function assertLocalDemoKey(key) {
  if (!key.startsWith('sb_secret_')) {
    const parts = key.split('.');
    let iss;
    try {
      iss = JSON.parse(Buffer.from(parts[1] ?? '', 'base64url').toString('utf8')).iss;
    } catch {
      iss = undefined;
    }
    if (iss === 'supabase-demo') return;
  }
  throw new GuardError(
    'a local target accepts only the local stack demo service key; this key belongs to a hosted project (use --production)',
  );
}

// ---------------------------------------------------------------------------------------------
// 3. Output-path guard: files holding personal data or activation links never land in a checkout.
// ---------------------------------------------------------------------------------------------

/**
 * Throws when `target` is inside a checkout of this monorepo (any ancestor directory holding both
 * `.git` and `pnpm-workspace.yaml`, which also catches git worktrees and the main checkout), or
 * inside `extraForbiddenRoot` (the repository containing this script).
 */
export function assertOutsideRepository(target, extraForbiddenRoot) {
  const absolute = resolve(target);
  // Check both the path as given and its real location (a junction or symlink in an ancestor
  // could otherwise point back into a checkout).
  for (const candidate of new Set([absolute, realLocation(absolute)])) {
    if (extraForbiddenRoot) {
      const roots = new Set([
        resolve(extraForbiddenRoot),
        realLocation(resolve(extraForbiddenRoot)),
      ]);
      for (const root of roots) {
        const prefix = root.endsWith(sep) ? root : root + sep;
        if (sameOrInside(candidate, root, prefix)) {
          throw new GuardError(
            `refusing to write ${absolute}: it is inside the repository ${root}`,
          );
        }
      }
    }
    let dir = dirname(candidate);
    for (;;) {
      if (existsSync(resolve(dir, '.git')) && existsSync(resolve(dir, 'pnpm-workspace.yaml'))) {
        throw new GuardError(`refusing to write ${absolute}: it is inside the checkout ${dir}`);
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return absolute;
}

function sameOrInside(candidate, root, prefix) {
  const a = process.platform === 'win32' ? candidate.toLowerCase() : candidate;
  const r = process.platform === 'win32' ? root.toLowerCase() : root;
  const p = process.platform === 'win32' ? prefix.toLowerCase() : prefix;
  return a === r || a.startsWith(p);
}

/** realpath of the nearest existing ancestor, with the not-yet-existing remainder re-attached. */
function realLocation(absolute) {
  let existing = absolute;
  const rest = [];
  while (!existsSync(existing)) {
    const parent = dirname(existing);
    if (parent === existing) return absolute;
    rest.unshift(basename(existing));
    existing = parent;
  }
  try {
    return join(realpathSync.native(existing), ...rest);
  } catch {
    return absolute;
  }
}

/** Walks up from `start` to the first directory containing `.git`; null when none. */
export function findRepositoryRoot(start) {
  let dir = resolve(start);
  for (;;) {
    if (existsSync(resolve(dir, '.git'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

// ---------------------------------------------------------------------------------------------
// 4. Guarded Supabase client: the only client the tool's data layer ever sees.
//
// - No email can be sent: inviteUserByEmail, resetPasswordForEmail, signInWithOtp, signUp, resend
//   and every other GoTrue call that can mail a user are replaced by functions that throw. Only
//   listUsers, createUser (no password, never pre-confirmed) and generateLink({type:'invite'})
//   (which returns a link and sends nothing) are passed through, and generateLink only when the
//   caller explicitly enabled the --issue-activation-links step.
// - No money can move: billing tables are not reachable for writes at all, and only an explicit
//   allow-list of tables/RPCs is reachable for anything.
// - Edge functions, storage and realtime are not exposed.
// ---------------------------------------------------------------------------------------------

export const EMAIL_SENDING_AUTH_METHODS = [
  'signUp',
  'signInWithOtp',
  'signInWithPassword',
  'signInWithOAuth',
  'signInWithSSO',
  'signInWithIdToken',
  'signInAnonymously',
  'resetPasswordForEmail',
  'resend',
  'reauthenticate',
  'updateUser',
  'verifyOtp',
];
export const EMAIL_SENDING_ADMIN_METHODS = ['inviteUserByEmail'];

/** Tables the tool may read; `write` lists the operations it may perform on each. */
export const TABLE_POLICY = {
  organizations: { write: ['insert', 'update'] },
  organization_members: { write: ['insert'] },
  organization_staff_provisions: { write: ['insert', 'update', 'delete'] },
  organization_staff_provision_properties: { write: ['insert'] },
  property_access: { write: ['insert'] },
  audit_events: { write: ['insert'] },
  chart_of_accounts: { write: [] },
  properties: { write: [] },
  // Read-only, used to prove "no subscription change" and to honour staff seat limits.
  organization_subscriptions: { write: [] },
  plans: { write: [] },
};
export const RPC_ALLOW = new Set(['seed_chart_of_accounts']);
const WRITE_OPERATIONS = ['insert', 'update', 'upsert', 'delete'];
// Columns of `organizations` the tool may ever write in an update. Anything billing-related
// (status, trial_ends_at, commercial_setup_*) is deliberately absent.
export const ORGANIZATION_UPDATABLE_COLUMNS = new Set(['utilities_enabled']);
// Columns the tool may set when it creates an organisation. commercial_setup_required may only be
// sent as true (the gated state create_organization() produces); see assertOrganizationWrite().
export const ORGANIZATION_INSERTABLE_COLUMNS = new Set([
  'id',
  'legal_name',
  'trading_name',
  'org_type',
  'commercial_setup_required',
]);

/**
 * `readOnly: true` (used by dry-run) additionally refuses every write, createUser and
 * generateLink, so a dry-run cannot change anything even through a bug in the engine.
 */
export function createGuardedClient(raw, { allowInviteLinks = false, readOnly = false } = {}) {
  const forbidden = (name) => () => {
    throw new GuardError(`${name} is disabled in the provisioning tool (it can send email)`);
  };
  const readOnlyRefusal = (name) => {
    throw new GuardError(`${name} is not allowed in a dry-run`);
  };
  const auth = Object.fromEntries(
    EMAIL_SENDING_AUTH_METHODS.map((name) => [name, forbidden(`auth.${name}`)]),
  );
  const admin = Object.fromEntries(
    EMAIL_SENDING_ADMIN_METHODS.map((name) => [name, forbidden(`auth.admin.${name}`)]),
  );
  admin.listUsers = (params) => raw.auth.admin.listUsers(params);
  admin.createUser = (attributes = {}) => {
    if (readOnly) readOnlyRefusal('auth.admin.createUser');
    const allowed = new Set(['email']);
    for (const key of Object.keys(attributes)) {
      if (!allowed.has(key) && !(key === 'email_confirm' && attributes[key] === false)) {
        throw new GuardError(`auth.admin.createUser: attribute "${key}" is not allowed`);
      }
    }
    if (!attributes.email) throw new GuardError('auth.admin.createUser: email is required');
    return raw.auth.admin.createUser({ email: attributes.email, email_confirm: false });
  };
  admin.generateLink = (params = {}) => {
    if (readOnly) readOnlyRefusal('auth.admin.generateLink');
    if (!allowInviteLinks) {
      throw new GuardError('generateLink is only available in the --issue-activation-links step');
    }
    if (params.type !== 'invite') {
      throw new GuardError(`generateLink type "${params.type}" is not allowed (invite only)`);
    }
    return raw.auth.admin.generateLink({
      type: 'invite',
      email: params.email,
      ...(params.options?.redirectTo ? { options: { redirectTo: params.options.redirectTo } } : {}),
    });
  };
  for (const name of ['deleteUser', 'updateUserById', 'signOut', 'mfa']) {
    admin[name] = forbidden(`auth.admin.${name}`);
  }
  auth.admin = Object.freeze(admin);

  return Object.freeze({
    auth: Object.freeze(auth),
    from(table) {
      const policy = TABLE_POLICY[table];
      if (!policy)
        throw new GuardError(`table "${table}" is not reachable from the provisioning tool`);
      const builder = raw.from(table);
      return new Proxy(builder, {
        get(target, prop) {
          if (typeof prop === 'string' && WRITE_OPERATIONS.includes(prop)) {
            if (readOnly) readOnlyRefusal(`${prop} on "${table}"`);
            if (!policy.write.includes(prop)) {
              throw new GuardError(`${prop} on "${table}" is not allowed`);
            }
            return (values, ...rest) => {
              if (table === 'organizations') assertOrganizationWrite(prop, values);
              return target[prop](values, ...rest);
            };
          }
          const value = target[prop];
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    },
    rpc(name, args) {
      if (!RPC_ALLOW.has(name)) throw new GuardError(`rpc "${name}" is not allowed`);
      if (readOnly) readOnlyRefusal(`rpc "${name}"`);
      return raw.rpc(name, args);
    },
    functions: Object.freeze({ invoke: forbidden('functions.invoke') }),
  });
}

function assertOrganizationWrite(operation, values) {
  const rows = Array.isArray(values) ? values : [values];
  const allowed =
    operation === 'insert' ? ORGANIZATION_INSERTABLE_COLUMNS : ORGANIZATION_UPDATABLE_COLUMNS;
  for (const row of rows) {
    for (const column of Object.keys(row ?? {})) {
      if (!allowed.has(column)) {
        throw new GuardError(`organizations.${column} may not be written by the provisioning tool`);
      }
    }
    // The tool may gate an organisation it creates, never mark one as commercially exempt.
    if ('commercial_setup_required' in (row ?? {}) && row.commercial_setup_required !== true) {
      throw new GuardError('organizations.commercial_setup_required may only be inserted as true');
    }
  }
}

// ---------------------------------------------------------------------------------------------
// 5. Redaction for anything printed to the terminal.
// ---------------------------------------------------------------------------------------------

export function maskEmail(email) {
  if (typeof email !== 'string' || !email.includes('@')) return email;
  const [local, domain] = email.split('@');
  const labels = domain.split('.');
  const tld = labels.length > 1 ? labels.slice(1).join('.') : '';
  return `${local.slice(0, 1)}***@${labels[0].slice(0, 1)}***${tld ? `.${tld}` : ''}`;
}
