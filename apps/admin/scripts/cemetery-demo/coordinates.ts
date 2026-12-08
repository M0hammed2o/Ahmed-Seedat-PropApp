// Fictional grave coordinates for the demonstration cemetery (2026-11-19). Pure and deterministic.
//
// The layout is SCHEMATIC: sections side by side, rows of graves 2.0 m apart along each row and 3.5 m between rows.
// The centre is deliberately in open Karoo veld, far from any real cemetery or town, so fictional graves are never
// placed on someone's real land. The source is 'manual', which migration 215 never lets anyone verify, so these
// points can never be shown to a customer. Real grave locations come only from a verified survey.

export const DEMO_MAP_CENTER = { latitude: -32.35, longitude: 22.58 } as const;
export const DEMO_MAP_RADIUS_M = 600;
export const DEMO_ENTRANCE = { latitude: -32.3508, longitude: 22.5788 } as const;

const M_PER_DEG_LAT = 111_320;
const mPerDegLng = (lat: number) => 111_320 * Math.cos((lat * Math.PI) / 180);
const round6 = (n: number) => Math.round(n * 1e6) / 1e6;

export interface DemoCoordinate {
  site_reference: string;
  latitude: number;
  longitude: number;
  accuracy_m: number;
}

/** One coordinate per site. Sections are placed 30 m apart (east to west); within a section, site N is in row
 * floor((N-1)/sitesPerRow), position (N-1) % sitesPerRow. References follow cemetery_generate_sites ("A-001"). */
export function demoCoordinates(
  sections: { code: string; sites: number; sitesPerRow: number }[],
): DemoCoordinate[] {
  const out: DemoCoordinate[] = [];
  const lngScale = mPerDegLng(DEMO_MAP_CENTER.latitude);
  sections.forEach((sec, i) => {
    const sectionOffsetE = (i - (sections.length - 1) / 2) * 30;
    for (let n = 1; n <= sec.sites; n += 1) {
      const row = Math.floor((n - 1) / sec.sitesPerRow);
      const pos = (n - 1) % sec.sitesPerRow;
      const east = sectionOffsetE + (pos - (sec.sitesPerRow - 1) / 2) * 2.0;
      const north = -row * 3.5;
      out.push({
        site_reference: `${sec.code}-${String(n).padStart(3, '0')}`,
        latitude: round6(DEMO_MAP_CENTER.latitude + north / M_PER_DEG_LAT),
        longitude: round6(DEMO_MAP_CENTER.longitude + east / lngScale),
        accuracy_m: 5,
      });
    }
  });
  return out;
}

/** Great-circle distance in metres (for the test's radius check). */
export function distanceM(
  a: { latitude: number; longitude: number },
  b: { latitude: number; longitude: number },
) {
  const r = 6_371_000;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(b.latitude - a.latitude);
  const dLng = toRad(b.longitude - a.longitude);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.latitude)) * Math.cos(toRad(b.latitude)) * Math.sin(dLng / 2) ** 2;
  return 2 * r * Math.asin(Math.sqrt(h));
}
