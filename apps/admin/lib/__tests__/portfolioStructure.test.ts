import { describe, expect, it } from 'vitest';
import { buildPortfolioStructure, type StructureInput } from '../portfolioStructure';

// Fictional group: a company owns Centre 100%; Building is shared 50% with a trust and 50%
// unallocated (the other shareholder is unknown); Houses has no owner recorded yet.
const input: StructureInput = {
  properties: [
    { id: 'p-centre', nickname: 'Centre' },
    { id: 'p-building', nickname: 'Building' },
    { id: 'p-houses', nickname: 'Houses' },
  ],
  units: [
    { id: 'c1', property_id: 'p-centre', unit_label: 'G1', status: 'occupied' }, // active lease
    { id: 'c2', property_id: 'p-centre', unit_label: 'G2', status: 'occupied' }, // occupancy G2+G3
    { id: 'c3', property_id: 'p-centre', unit_label: 'G3', status: 'occupied' },
    { id: 'c4', property_id: 'p-centre', unit_label: 'G4', status: 'vacant' }, // awaiting verification
    { id: 'c5', property_id: 'p-centre', unit_label: 'G5', status: 'archived' },
    { id: 'b1', property_id: 'p-building', unit_label: 'Shop 1', status: 'occupied' },
    { id: 'b2', property_id: 'p-building', unit_label: 'Shop 2', status: 'maintenance' },
    { id: 'h1', property_id: 'p-houses', unit_label: 'House', status: 'vacant' },
  ],
  activeLeases: [
    { unit_id: 'c1', rent_amount: '10000.00', deposit_amount: '20000.00' },
    { unit_id: 'b1', rent_amount: 5000.1, deposit_amount: 0 },
  ],
  occupancies: [
    {
      property_id: 'p-centre',
      status: 'occupied',
      lease_paperwork: 'pending',
      agreed_rent: '8000.00',
      declared_deposit_held: '16000.00',
      unit_ids: ['c2', 'c3'],
    },
    {
      property_id: 'p-centre',
      status: 'pending_verification',
      lease_paperwork: 'pending',
      agreed_rent: '4000.00',
      declared_deposit_held: null,
      unit_ids: ['c4'],
    },
  ],
  owners: [
    { id: 'o-co', name: 'Example Holdings (Pty) Ltd', owner_type: 'company' },
    { id: 'o-trust', name: 'Example Family Trust', owner_type: 'trust' },
    { id: 'o-none', name: 'Unused Owner', owner_type: 'individual' },
  ],
  propertyOwners: [
    { property_id: 'p-centre', owner_id: 'o-co', ownership_pct: '100' },
    { property_id: 'p-building', owner_id: 'o-co', ownership_pct: 50 },
    { property_id: 'p-building', owner_id: 'o-trust', ownership_pct: 50 },
  ],
};

describe('buildPortfolioStructure', () => {
  const s = buildPortfolioStructure(input);

  it('counts every property and unit once at group level', () => {
    expect(s.group).toMatchObject({
      properties: 3,
      units: 7, // archived G5 excluded
      occupied: 4,
      vacant: 1, // G4 is awaiting verification, not vacant; House is vacant
      maintenance: 1,
      awaitingVerification: 1,
      pendingLeasePaperwork: 1,
      sharedProperties: 1,
      propertiesWithoutOwner: 1,
      propertiesNotFullyAllocated: 0,
    });
    // 10 000 (lease) + 8 000 (one rent for G2+G3) + 5 000.10 (lease); the unverified 4 000 is excluded.
    expect(s.group.expectedMonthlyRentCents).toBe(2_300_010);
    expect(s.group.depositsRecordedCents).toBe(3_600_000);
    expect(s.group.occupancyRatePct).toBe(57.1);
  });

  it('attributes shared properties by percentage without double counting', () => {
    const co = s.entities.find((e) => e.ownerId === 'o-co')!;
    const trust = s.entities.find((e) => e.ownerId === 'o-trust')!;
    expect(co.full.expectedMonthlyRentCents).toBe(1_800_000 + 500_010);
    expect(co.attributed.expectedMonthlyRentCents).toBe(1_800_000 + 250_005);
    expect(trust.attributed.expectedMonthlyRentCents).toBe(250_005);
    // Shares of the shared building add back up to its full value.
    expect(co.attributed.expectedMonthlyRentCents + trust.attributed.expectedMonthlyRentCents).toBe(
      s.group.expectedMonthlyRentCents,
    );
    expect(s.entities.map((e) => e.ownerId)).not.toContain('o-none');
  });

  it('flags a property whose recorded shares do not reach 100%', () => {
    const partial = buildPortfolioStructure({
      ...input,
      propertyOwners: [{ property_id: 'p-building', owner_id: 'o-trust', ownership_pct: 50 }],
    });
    expect(partial.group.propertiesNotFullyAllocated).toBe(1);
    expect(partial.properties.find((p) => p.propertyId === 'p-building')!.ownershipTotalPct).toBe(
      50,
    );
  });
});
