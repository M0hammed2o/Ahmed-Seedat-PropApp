// Minimal in-memory stand-in for the parts of supabase-js the provisioning store uses. Every
// GoTrue method is a vi.fn() spy, including the ones that would send email, so tests can prove
// they are never reached.

import { randomUUID } from 'node:crypto';
import { vi } from 'vitest';

const TABLES = [
  'organizations',
  'organization_members',
  'organization_staff_provisions',
  'organization_staff_provision_properties',
  'property_access',
  'audit_events',
  'chart_of_accounts',
  'properties',
  'organization_subscriptions',
  'plans',
];

const DEFAULTS = {
  organizations: () => ({
    id: randomUUID(),
    status: 'trial',
    trading_name: null,
    utilities_enabled: false,
    commercial_setup_required: false,
    commercial_setup_completed_at: null,
    trial_ends_at: null,
  }),
  organization_staff_provisions: () => ({
    id: randomUUID(),
    token_hash: null,
    resend_count: 0,
    expires_at: new Date(Date.now() + 7 * 864e5).toISOString(),
  }),
};

const UNIQUE = {
  organizations: ['id'],
  organization_members: ['org_id', 'user_id'],
  property_access: ['property_id', 'user_id'],
};

export function createFakeSupabase({ users = [] } = {}) {
  const tables = Object.fromEntries(TABLES.map((name) => [name, []]));
  const authUsers = users.map((u) => ({ id: randomUUID(), email_confirmed_at: null, ...u }));

  function from(table) {
    if (!tables[table]) throw new Error(`fake: unknown table ${table}`);
    const state = { op: 'select', filters: [], payload: null, single: null };
    const match = (row) => state.filters.every((f) => f(row));
    const finish = (list) => {
      const data = list.map((row) => ({ ...row }));
      if (state.single === 'single') {
        return data.length === 1
          ? { data: data[0], error: null }
          : { data: null, error: { message: `expected one row, got ${data.length}` } };
      }
      if (state.single === 'maybe') return { data: data[0] ?? null, error: null };
      return { data, error: null };
    };
    const exec = () => {
      if (state.op === 'insert') {
        const list = (Array.isArray(state.payload) ? state.payload : [state.payload]).map(
          (row) => ({
            ...(DEFAULTS[table] ? DEFAULTS[table]() : { id: randomUUID() }),
            ...row,
          }),
        );
        const keys = UNIQUE[table];
        for (const row of list) {
          if (keys && tables[table].some((r) => keys.every((k) => r[k] === row[k]))) {
            return { data: null, error: { message: `duplicate key on ${table}` } };
          }
        }
        tables[table].push(...list);
        return finish(list);
      }
      if (state.op === 'update') {
        const hit = tables[table].filter(match);
        hit.forEach((row) => Object.assign(row, state.payload));
        return finish(hit);
      }
      if (state.op === 'delete') {
        const removed = tables[table].filter(match);
        tables[table] = tables[table].filter((row) => !match(row));
        return finish(removed);
      }
      return finish(tables[table].filter(match));
    };
    const api = {
      select: () => api,
      insert: (payload) => Object.assign(state, { op: 'insert', payload }) && api,
      update: (payload) => Object.assign(state, { op: 'update', payload }) && api,
      upsert: (payload) => Object.assign(state, { op: 'insert', payload }) && api,
      delete: () => Object.assign(state, { op: 'delete' }) && api,
      eq: (col, val) => state.filters.push((row) => row[col] === val) && api,
      in: (col, vals) => state.filters.push((row) => vals.includes(row[col])) && api,
      ilike: (col, pattern) => {
        const want = pattern.replace(/\\([\\%_])/g, '$1').toLowerCase();
        state.filters.push((row) => String(row[col]).toLowerCase() === want);
        return api;
      },
      maybeSingle: () => Object.assign(state, { single: 'maybe' }) && api,
      single: () => Object.assign(state, { single: 'single' }) && api,
      then: (resolve, reject) => {
        try {
          resolve(exec());
        } catch (e) {
          reject(e);
        }
      },
    };
    return api;
  }

  const admin = {
    listUsers: vi.fn(async ({ page = 1, perPage = 50 } = {}) => ({
      data: { users: authUsers.slice((page - 1) * perPage, page * perPage) },
      error: null,
    })),
    createUser: vi.fn(async ({ email, email_confirm, password }) => {
      if (authUsers.some((u) => u.email === email)) {
        return { data: null, error: { message: 'email exists' } };
      }
      const user = {
        id: randomUUID(),
        email,
        email_confirmed_at: email_confirm ? new Date().toISOString() : null,
        has_password: Boolean(password),
      };
      authUsers.push(user);
      return { data: { user }, error: null };
    }),
    generateLink: vi.fn(async ({ email }) => {
      let user = authUsers.find((u) => u.email === email);
      if (user?.email_confirmed_at) return { data: null, error: { message: 'email exists' } };
      if (!user) {
        user = { id: randomUUID(), email, email_confirmed_at: null };
        authUsers.push(user);
      }
      return {
        data: { user, properties: { hashed_token: `tok_${randomUUID()}`, action_link: 'x' } },
        error: null,
      };
    }),
    inviteUserByEmail: vi.fn(async () => ({ data: null, error: null })),
    deleteUser: vi.fn(),
    updateUserById: vi.fn(),
  };
  const auth = {
    admin,
    signUp: vi.fn(),
    signInWithOtp: vi.fn(),
    signInWithPassword: vi.fn(),
    resetPasswordForEmail: vi.fn(),
    resend: vi.fn(),
    reauthenticate: vi.fn(),
    updateUser: vi.fn(),
    verifyOtp: vi.fn(),
  };
  const rpc = vi.fn(async (name, args) => {
    if (name === 'seed_chart_of_accounts') {
      for (const code of ['1000', '1010', '1100', '2000', '2100', '3000', '4000']) {
        tables.chart_of_accounts.push({ id: randomUUID(), org_id: args.p_org_id, code });
      }
      return { data: null, error: null };
    }
    return { data: null, error: { message: `fake: rpc ${name} not implemented` } };
  });
  const functions = { invoke: vi.fn() };

  const emailSpies = {
    'auth.admin.inviteUserByEmail': admin.inviteUserByEmail,
    'auth.signUp': auth.signUp,
    'auth.signInWithOtp': auth.signInWithOtp,
    'auth.resetPasswordForEmail': auth.resetPasswordForEmail,
    'auth.resend': auth.resend,
    'auth.reauthenticate': auth.reauthenticate,
    'auth.updateUser': auth.updateUser,
    'functions.invoke': functions.invoke,
  };

  return { raw: { from, auth, rpc, functions }, tables, authUsers, emailSpies };
}
