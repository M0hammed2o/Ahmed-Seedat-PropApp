import { describe, expect, it } from 'vitest';
import type { OrganizationMemberRole } from '@propvault/types';
import {
  canPostAccountingRecords,
  canWriteOrgRecords,
  orderMembershipsUsableFirst,
  type OrgMembership,
} from '../orgSession';

const ALL_ROLES: OrganizationMemberRole[] = [
  'viewer',
  'accountant',
  'agent',
  'manager',
  'principal',
];

describe('canWriteOrgRecords', () => {
  it('allows agent, manager, and principal', () => {
    expect(canWriteOrgRecords('agent')).toBe(true);
    expect(canWriteOrgRecords('manager')).toBe(true);
    expect(canWriteOrgRecords('principal')).toBe(true);
  });

  it('denies viewer and accountant', () => {
    expect(canWriteOrgRecords('viewer')).toBe(false);
    expect(canWriteOrgRecords('accountant')).toBe(false);
  });
});

describe('canPostAccountingRecords', () => {
  it('allows accountant, manager, and principal', () => {
    expect(canPostAccountingRecords('accountant')).toBe(true);
    expect(canPostAccountingRecords('manager')).toBe(true);
    expect(canPostAccountingRecords('principal')).toBe(true);
  });

  it('denies viewer and agent', () => {
    expect(canPostAccountingRecords('viewer')).toBe(false);
    expect(canPostAccountingRecords('agent')).toBe(false);
  });

  it('and canWriteOrgRecords are deliberately non-overlapping on agent/accountant (siblings, not a linear rank)', () => {
    const writeOnly = ALL_ROLES.filter(
      (r) => canWriteOrgRecords(r) && !canPostAccountingRecords(r),
    );
    const postOnly = ALL_ROLES.filter((r) => canPostAccountingRecords(r) && !canWriteOrgRecords(r));
    expect(writeOnly).toEqual(['agent']);
    expect(postOnly).toEqual(['accountant']);
  });
});

describe('orderMembershipsUsableFirst (production, 2026-12-09)', () => {
  const m = (orgId: string, orgStatus: OrgMembership['orgStatus']): OrgMembership => ({
    orgId,
    role: 'manager',
    status: 'active',
    orgStatus,
  });

  it('puts a working organisation before a suspended one the member owns', () => {
    const ordered = orderMembershipsUsableFirst([
      m('lapsed-own', 'suspended'),
      m('employer', 'trial'),
    ]);
    expect(ordered.find((x) => x.status === 'active')?.orgId).toBe('employer');
  });

  it('moves cancelled and archived organisations after usable ones too', () => {
    const ordered = orderMembershipsUsableFirst([
      m('a', 'cancelled'),
      m('b', 'archived'),
      m('c', 'active'),
      m('d', 'overdue'),
    ]);
    expect(ordered.map((x) => x.orgId)).toEqual(['c', 'd', 'a', 'b']);
  });

  it('keeps the existing order when every organisation is usable', () => {
    const ordered = orderMembershipsUsableFirst([
      m('x', 'active'),
      m('y', 'trial'),
      m('z', 'overdue'),
    ]);
    expect(ordered.map((x) => x.orgId)).toEqual(['x', 'y', 'z']);
  });

  it('still returns the restricted organisation when it is the only one', () => {
    expect(orderMembershipsUsableFirst([m('only', 'suspended')]).map((x) => x.orgId)).toEqual([
      'only',
    ]);
  });
});
