// Ownership scope for portfolio views (TD-101): one rule, shared by the dashboard and any other
// page that filters by owner, so the same selection always means the same set of properties.
//
// URL parameter `owner`:
//   (absent)        the whole authorised portfolio
//   <owner uuid>    properties that ownership entity holds any share of
//   company|trust|individual   properties held (in whole or in part) by an owner of that type
//   shared          properties with more than one owner
// It combines with `propertyId` (intersection). Properties are the unit of scope: a shared
// property is in scope ONCE, at 100% -- operational figures (units, rent due, arrears) belong to
// the property, not to a share. Each owner's attributed share is shown on the Group overview.
// Scope only ever narrows what RLS already lets the caller read.

export type OwnerType = 'individual' | 'company' | 'trust';

export interface ScopeOwner {
  id: string;
  name: string;
  ownerType: OwnerType;
}

export interface ScopeOwnership {
  propertyId: string;
  ownerId: string;
}

export interface ScopeSelection {
  owner: string | null;
  propertyId: string | null;
}

export interface ResolvedScope {
  /** null = no narrowing (whole authorised portfolio). */
  propertyIds: Set<string> | null;
  /** Human label of the active selection, or null for the whole portfolio. */
  label: string | null;
  /** Properties in scope that have more than one owner (counted in full). */
  sharedInScope: number;
  /** The ownership value actually applied ('' when invalid or absent). */
  appliedOwner: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const OWNER_TYPE_FILTERS: Array<{ value: OwnerType; label: string }> = [
  { value: 'company', label: 'Companies' },
  { value: 'trust', label: 'Trusts' },
  { value: 'individual', label: 'Individuals' },
];

export function parseScopeSelection(params: {
  owner?: string | string[] | null;
  propertyId?: string | string[] | null;
}): ScopeSelection {
  const one = (v: string | string[] | null | undefined) =>
    (Array.isArray(v) ? v[0] : v)?.trim() || null;
  const owner = one(params.owner);
  const propertyId = one(params.propertyId);
  return {
    owner:
      owner &&
      (UUID.test(owner) || owner === 'shared' || OWNER_TYPE_FILTERS.some((t) => t.value === owner))
        ? owner
        : null,
    propertyId: propertyId && UUID.test(propertyId) ? propertyId : null,
  };
}

/** Pure: resolves a selection against the properties, owners and ownership rows the caller can see. */
export function resolveScope(input: {
  selection: ScopeSelection;
  propertyIds: string[];
  owners: ScopeOwner[];
  ownerships: ScopeOwnership[];
}): ResolvedScope {
  const { selection, owners, ownerships } = input;
  const visible = new Set(input.propertyIds);
  const ownersByProperty = new Map<string, Set<string>>();
  for (const o of ownerships) {
    if (!visible.has(o.propertyId)) continue;
    if (!ownersByProperty.has(o.propertyId)) ownersByProperty.set(o.propertyId, new Set());
    ownersByProperty.get(o.propertyId)!.add(o.ownerId);
  }
  const ownerById = new Map(owners.map((o) => [o.id, o]));
  let set: Set<string> | null = null;
  let label: string | null = null;
  let appliedOwner = '';

  if (selection.owner) {
    const owner = selection.owner;
    if (owner === 'shared') {
      set = new Set([...ownersByProperty].filter(([, s]) => s.size > 1).map(([p]) => p));
      label = 'Shared properties';
      appliedOwner = owner;
    } else if (OWNER_TYPE_FILTERS.some((t) => t.value === owner)) {
      set = new Set(
        [...ownersByProperty]
          .filter(([, s]) => [...s].some((id) => ownerById.get(id)?.ownerType === owner))
          .map(([p]) => p),
      );
      label = OWNER_TYPE_FILTERS.find((t) => t.value === owner)!.label;
      appliedOwner = owner;
    } else if (ownerById.has(owner)) {
      set = new Set([...ownersByProperty].filter(([, s]) => s.has(owner)).map(([p]) => p));
      label = ownerById.get(owner)!.name;
      appliedOwner = owner;
    }
  }
  if (selection.propertyId) {
    if (!visible.has(selection.propertyId)) {
      set = new Set();
    } else if (set === null) {
      set = new Set([selection.propertyId]);
    } else {
      set = new Set([...set].filter((p) => p === selection.propertyId));
    }
  }
  const sharedInScope = [...ownersByProperty].filter(
    ([p, s]) => s.size > 1 && (set === null || set.has(p)),
  ).length;
  return { propertyIds: set, label, sharedInScope, appliedOwner };
}

export const inScope = (scope: ResolvedScope, propertyId: string | null | undefined) =>
  scope.propertyIds === null || (propertyId != null && scope.propertyIds.has(propertyId));
