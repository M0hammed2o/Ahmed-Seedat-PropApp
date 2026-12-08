import { z } from 'zod';
import { splitCsvLine } from '@/lib/cemetery/bankStatement';

// Grave locations (migration 199): coordinate CSV preview, request schemas and the directions link. Pure functions
// (unit tested). The database checks again on write (range, both-or-neither, distance from the cemetery centre).
// Phone GPS is typically several metres off, so the UI always shows section / row / plot first and GPS as guidance.

export const GPS_SOURCES = ['survey', 'drone', 'phone', 'manual'] as const;
export type GpsSource = (typeof GPS_SOURCES)[number];

export const GPS_SOURCE_LABEL: Record<GpsSource, string> = {
  survey: 'Land survey',
  drone: 'Drone / aerial',
  phone: 'Phone GPS (approximate)',
  manual: 'Entered by hand',
};

const lat = z.number().min(-90).max(90);
const lng = z.number().min(-180).max(180);

export const siteLocationSchema = z.object({
  latitude: lat,
  longitude: lng,
  source: z.enum(GPS_SOURCES),
  accuracyM: z.number().min(0).max(1000).nullable().optional(),
});

export const mapSettingsSchema = z
  .object({
    centerLat: lat.nullable(),
    centerLng: lng.nullable(),
    radiusM: z.number().int().min(50).max(20000),
    entranceLat: lat.nullable(),
    entranceLng: lng.nullable(),
  })
  .refine((d) => (d.centerLat === null) === (d.centerLng === null), {
    message: 'Give both the centre latitude and longitude, or neither.',
    path: ['centerLat'],
  })
  .refine((d) => (d.entranceLat === null) === (d.entranceLng === null), {
    message: 'Give both the entrance latitude and longitude, or neither.',
    path: ['entranceLat'],
  });

export interface CoordinateRow {
  site_reference: string;
  latitude: number;
  longitude: number;
  accuracy_m: number | null;
}

export interface CoordinatePreview {
  rows: CoordinateRow[];
  errors: { line: number; message: string }[];
}

const HEADER_ALIASES: Record<keyof CoordinateRow, string[]> = {
  site_reference: ['site_reference', 'reference', 'grave', 'grave_reference'],
  latitude: ['latitude', 'lat'],
  longitude: ['longitude', 'lng', 'lon', 'long'],
  accuracy_m: ['accuracy_m', 'accuracy'],
};

/** Parse a coordinates CSV (site_reference, latitude, longitude, optional accuracy_m) in decimal degrees. */
export function previewCoordinates(text: string): CoordinatePreview {
  const lines = text
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0);
  if (lines.length < 2)
    return {
      rows: [],
      errors: [{ line: 1, message: 'The file needs a header row and at least one data row.' }],
    };
  const delimiter = lines[0]!.split(';').length > lines[0]!.split(',').length ? ';' : ',';
  const headers = splitCsvLine(lines[0]!, delimiter).map((h) =>
    h.trim().toLowerCase().replace(/\s+/g, '_'),
  );
  const col = (k: keyof CoordinateRow) => headers.findIndex((h) => HEADER_ALIASES[k].includes(h));
  const idx = {
    ref: col('site_reference'),
    lat: col('latitude'),
    lng: col('longitude'),
    acc: col('accuracy_m'),
  };
  if (idx.ref < 0 || idx.lat < 0 || idx.lng < 0)
    return {
      rows: [],
      errors: [
        { line: 1, message: 'Missing column(s): needs site_reference, latitude and longitude.' },
      ],
    };
  // A ',' delimiter cannot carry decimal commas; a ';' file may ("-28,123456").
  const num = (raw: string) => {
    const s = raw.trim().replace(/\s/g, '');
    if (!/^-?\d+([.,]\d+)?$/.test(s)) return null;
    return Number(s.replace(',', '.'));
  };
  const rows: CoordinateRow[] = [];
  const errors: { line: number; message: string }[] = [];
  const seen = new Set<string>();
  for (let i = 1; i < lines.length; i += 1) {
    const cells = splitCsvLine(lines[i]!, delimiter);
    const line = i + 1;
    const ref = (cells[idx.ref] ?? '').trim().toUpperCase();
    const la = num(cells[idx.lat] ?? '');
    const ln = num(cells[idx.lng] ?? '');
    const accRaw = idx.acc >= 0 ? (cells[idx.acc] ?? '').trim() : '';
    const acc = accRaw ? num(accRaw) : null;
    if (!ref) {
      errors.push({ line, message: 'Grave reference is empty.' });
      continue;
    }
    if (la === null || ln === null || Math.abs(la) > 90 || Math.abs(ln) > 180) {
      errors.push({
        line,
        message: `${ref}: latitude and longitude must be decimal degrees (e.g. -28.16, 30.23).`,
      });
      continue;
    }
    if (accRaw && (acc === null || acc < 0 || acc > 1000)) {
      errors.push({
        line,
        message: `${ref}: accuracy "${accRaw}" must be metres between 0 and 1000.`,
      });
      continue;
    }
    if (seen.has(ref)) {
      errors.push({ line, message: `${ref} appears twice in the file.` });
      continue;
    }
    seen.add(ref);
    rows.push({ site_reference: ref, latitude: la, longitude: ln, accuracy_m: acc });
  }
  return { rows, errors };
}

/** Turn-by-turn directions in the visitor's own maps app (no key, no tracking of the visitor by us). */
export function directionsUrl(latitude: number, longitude: number): string {
  return `https://www.google.com/maps/dir/?api=1&destination=${latitude.toFixed(6)},${longitude.toFixed(6)}`;
}
