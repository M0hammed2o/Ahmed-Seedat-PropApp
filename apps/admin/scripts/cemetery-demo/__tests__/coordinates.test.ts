import { describe, expect, it } from 'vitest';
import {
  DEMO_ENTRANCE,
  DEMO_MAP_CENTER,
  DEMO_MAP_RADIUS_M,
  demoCoordinates,
  distanceM,
} from '../coordinates';

const SECTIONS = ['A', 'B', 'C'].map((code) => ({ code, sites: 40, sitesPerRow: 10 }));

describe('fictional demo grave coordinates', () => {
  const coords = demoCoordinates(SECTIONS);

  it('gives every generated site exactly one coordinate, with matching references', () => {
    expect(coords).toHaveLength(120);
    expect(new Set(coords.map((c) => c.site_reference)).size).toBe(120);
    expect(coords[0]!.site_reference).toBe('A-001');
    expect(coords[119]!.site_reference).toBe('C-040');
  });

  it('keeps every grave and the entrance inside the map radius, so the database accepts them', () => {
    for (const c of coords) expect(distanceM(DEMO_MAP_CENTER, c)).toBeLessThan(DEMO_MAP_RADIUS_M);
    expect(distanceM(DEMO_MAP_CENTER, DEMO_ENTRANCE)).toBeLessThan(DEMO_MAP_RADIUS_M);
  });

  it('never puts two graves within 1.5 m of each other', () => {
    let min = Infinity;
    for (let i = 0; i < coords.length; i += 1)
      for (let j = i + 1; j < coords.length; j += 1)
        min = Math.min(min, distanceM(coords[i]!, coords[j]!));
    expect(min).toBeGreaterThan(1.5);
  });

  it('is deterministic and rounded to six decimals like the database', () => {
    expect(demoCoordinates(SECTIONS)).toEqual(coords);
    for (const c of coords) {
      expect(Number(c.latitude.toFixed(6))).toBe(c.latitude);
      expect(Number(c.longitude.toFixed(6))).toBe(c.longitude);
    }
  });

  it('is placed in open veld, far from the demo address town (Hillcrest, KwaZulu-Natal)', () => {
    expect(distanceM(DEMO_MAP_CENTER, { latitude: -29.78, longitude: 30.77 })).toBeGreaterThan(
      400_000,
    );
  });
});
