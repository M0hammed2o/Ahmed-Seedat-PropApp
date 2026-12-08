import { describe, expect, it } from 'vitest';
import { inScope, parseScopeSelection, resolveScope } from '../portfolioScope';

// Fictional group: a company owns A and half of C; a trust owns B and the other half of C; an
// individual owns D. E has no owner recorded. Requirement: the same filter always means the same
// properties, a shared property appears once, and scope never widens what is visible.
const P = {
  A: '00000000-0000-4000-8000-00000000000a',
  B: '00000000-0000-4000-8000-00000000000b',
  C: '00000000-0000-4000-8000-00000000000c',
  D: '00000000-0000-4000-8000-00000000000d',
  E: '00000000-0000-4000-8000-00000000000e',
  HIDDEN: '00000000-0000-4000-8000-0000000000ff',
};
const O = {
  co: '00000000-0000-4000-9000-000000000001',
  trust: '00000000-0000-4000-9000-000000000002',
  ind: '00000000-0000-4000-9000-000000000003',
};
const base = {
  propertyIds: [P.A, P.B, P.C, P.D, P.E],
  owners: [
    { id: O.co, name: 'Example Holdings (Pty) Ltd', ownerType: 'company' as const },
    { id: O.trust, name: 'Example Family Trust', ownerType: 'trust' as const },
    { id: O.ind, name: 'A. Example', ownerType: 'individual' as const },
  ],
  ownerships: [
    { propertyId: P.A, ownerId: O.co },
    { propertyId: P.C, ownerId: O.co },
    { propertyId: P.B, ownerId: O.trust },
    { propertyId: P.C, ownerId: O.trust },
    { propertyId: P.D, ownerId: O.ind },
    { propertyId: P.HIDDEN, ownerId: O.co }, // not visible to the caller
  ],
};
const ids = (s: Set<string> | null) => (s === null ? null : [...s].sort());

describe('portfolio ownership scope', () => {
  it('whole portfolio means no narrowing', () => {
    const r = resolveScope({ ...base, selection: { owner: null, propertyId: null } });
    expect(r.propertyIds).toBeNull();
    expect(r.sharedInScope).toBe(1);
  });

  it('an entity scope includes every property it holds any share of, once', () => {
    const r = resolveScope({ ...base, selection: { owner: O.co, propertyId: null } });
    expect(ids(r.propertyIds)).toEqual([P.A, P.C].sort());
    expect(r.label).toBe('Example Holdings (Pty) Ltd');
    expect(r.sharedInScope).toBe(1);
  });

  it('owner types, shared properties and the property filter combine as intersections', () => {
    expect(
      ids(resolveScope({ ...base, selection: { owner: 'trust', propertyId: null } }).propertyIds),
    ).toEqual([P.B, P.C].sort());
    expect(
      ids(resolveScope({ ...base, selection: { owner: 'shared', propertyId: null } }).propertyIds),
    ).toEqual([P.C]);
    expect(
      ids(
        resolveScope({ ...base, selection: { owner: 'individual', propertyId: null } }).propertyIds,
      ),
    ).toEqual([P.D]);
    expect(
      ids(resolveScope({ ...base, selection: { owner: O.co, propertyId: P.B } }).propertyIds),
    ).toEqual([]);
    expect(
      ids(resolveScope({ ...base, selection: { owner: O.co, propertyId: P.C } }).propertyIds),
    ).toEqual([P.C]);
  });

  it('never reaches a property the caller cannot see', () => {
    const r = resolveScope({ ...base, selection: { owner: O.co, propertyId: null } });
    expect(inScope(r, P.HIDDEN)).toBe(false);
    expect(
      ids(resolveScope({ ...base, selection: { owner: null, propertyId: P.HIDDEN } }).propertyIds),
    ).toEqual([]);
  });

  it('ignores malformed or unknown selections instead of guessing', () => {
    expect(parseScopeSelection({ owner: "x' or 1=1", propertyId: 'nope' })).toEqual({
      owner: null,
      propertyId: null,
    });
    const unknown = resolveScope({
      ...base,
      selection: { owner: '00000000-0000-4000-9000-0000000000ee', propertyId: null },
    });
    expect(unknown.propertyIds).toBeNull();
    expect(unknown.appliedOwner).toBe('');
  });
});
