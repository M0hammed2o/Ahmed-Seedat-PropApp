import { describe, expect, it } from 'vitest';
import {
  directionsUrl,
  mapSettingsSchema,
  previewCoordinates,
  siteLocationSchema,
} from '../locations';

describe('previewCoordinates', () => {
  it('parses a comma file with aliases, upper-cases references and keeps accuracy', () => {
    const p = previewCoordinates(
      'Reference,Lat,Lng,Accuracy\na-001,-28.161234,30.231234,2.5\nA-002,-28.1613,30.2313,\n',
    );
    expect(p.errors).toEqual([]);
    expect(p.rows).toEqual([
      { site_reference: 'A-001', latitude: -28.161234, longitude: 30.231234, accuracy_m: 2.5 },
      { site_reference: 'A-002', latitude: -28.1613, longitude: 30.2313, accuracy_m: null },
    ]);
  });

  it('accepts decimal commas in a semicolon file and strips a BOM', () => {
    const p = previewCoordinates('\uFEFFsite_reference;latitude;longitude\nB-010;-28,16;30,23\n');
    expect(p.rows).toEqual([
      { site_reference: 'B-010', latitude: -28.16, longitude: 30.23, accuracy_m: null },
    ]);
  });

  it('reports bad numbers, out-of-range values, bad accuracy and duplicates by line', () => {
    const p = previewCoordinates(
      'site_reference,latitude,longitude,accuracy_m\nA-1,28°S,30.2,\nA-2,-95,30.2,\nA-3,-28.1,30.2,5000\nA-4,-28.1,30.2,\na-4,-28.1,30.2,\n,-28.1,30.2,\n',
    );
    expect(p.rows.map((r) => r.site_reference)).toEqual(['A-4']);
    expect(p.errors.map((e) => e.line)).toEqual([2, 3, 4, 6, 7]);
  });

  it('refuses a file without the required columns', () => {
    expect(previewCoordinates('grave,x,y\nA-1,1,2').errors[0]!.message).toMatch(/Missing column/);
    expect(previewCoordinates('site_reference,latitude,longitude').errors[0]!.message).toMatch(
      /header row/,
    );
  });
});

describe('schemas and links', () => {
  it('validates a site location', () => {
    expect(
      siteLocationSchema.safeParse({ latitude: -28.1, longitude: 30.2, source: 'survey' }).success,
    ).toBe(true);
    expect(
      siteLocationSchema.safeParse({ latitude: -91, longitude: 30.2, source: 'survey' }).success,
    ).toBe(false);
    expect(
      siteLocationSchema.safeParse({ latitude: -28.1, longitude: 30.2, source: 'guess' }).success,
    ).toBe(false);
  });

  it('requires coordinate pairs in map settings', () => {
    const base = {
      centerLat: -28.1,
      centerLng: 30.2,
      radiusM: 800,
      entranceLat: null,
      entranceLng: null,
    };
    expect(mapSettingsSchema.safeParse(base).success).toBe(true);
    expect(mapSettingsSchema.safeParse({ ...base, centerLng: null }).success).toBe(false);
    expect(mapSettingsSchema.safeParse({ ...base, entranceLat: -28.1 }).success).toBe(false);
    expect(mapSettingsSchema.safeParse({ ...base, radiusM: 10 }).success).toBe(false);
  });

  it('builds a directions link with six decimals', () => {
    expect(directionsUrl(-28.16, 30.2)).toBe(
      'https://www.google.com/maps/dir/?api=1&destination=-28.160000,30.200000',
    );
  });
});
