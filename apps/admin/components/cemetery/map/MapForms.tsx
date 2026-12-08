'use client';

import { useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/Button';
import { ErrorBox, Field, inputClass, sendJson } from '@/components/cemetery/formBits';
import { GPS_SOURCES, GPS_SOURCE_LABEL, type GpsSource } from '@/lib/cemetery/locations';

const num = (v: string) => (v.trim() === '' ? null : Number(v.replace(',', '.')));

/** Record one grave's coordinates (decimal degrees) with their source. */
export function SiteLocationForm({
  siteId,
  latitude,
  longitude,
}: {
  siteId: string;
  latitude: number | null;
  longitude: number | null;
}) {
  const router = useRouter();
  const [lat, setLat] = useState(latitude?.toString() ?? '');
  const [lng, setLng] = useState(longitude?.toString() ?? '');
  const [source, setSource] = useState<GpsSource>('survey');
  const [accuracy, setAccuracy] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const res = await sendJson(`/api/v1/cemetery/sites/${siteId}/location`, 'PUT', {
      latitude: num(lat),
      longitude: num(lng),
      source,
      accuracyM: num(accuracy),
    });
    setBusy(false);
    if (!res.ok) setError(res.message);
    else router.refresh();
  }

  function fillFromDevice() {
    if (!navigator.geolocation) return setError('This device cannot share its location.');
    navigator.geolocation.getCurrentPosition(
      (p) => {
        setLat(p.coords.latitude.toFixed(6));
        setLng(p.coords.longitude.toFixed(6));
        setAccuracy(Math.round(p.coords.accuracy).toString());
        setSource('phone');
      },
      () => setError('Location permission was refused or unavailable.'),
      { enableHighAccuracy: true, timeout: 15000 },
    );
  }

  return (
    <form onSubmit={submit} className="space-y-3">
      <ErrorBox message={error} />
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Latitude">
          <input
            value={lat}
            onChange={(e) => setLat(e.target.value)}
            required
            inputMode="decimal"
            placeholder="-28.161234"
            className={inputClass}
          />
        </Field>
        <Field label="Longitude">
          <input
            value={lng}
            onChange={(e) => setLng(e.target.value)}
            required
            inputMode="decimal"
            placeholder="30.231234"
            className={inputClass}
          />
        </Field>
        <Field label="Source">
          <select
            value={source}
            onChange={(e) => setSource(e.target.value as GpsSource)}
            className={inputClass}
          >
            {GPS_SOURCES.map((s) => (
              <option key={s} value={s}>
                {GPS_SOURCE_LABEL[s]}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Accuracy (metres, optional)">
          <input
            value={accuracy}
            onChange={(e) => setAccuracy(e.target.value)}
            inputMode="decimal"
            className={inputClass}
          />
        </Field>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" size="sm" disabled={busy}>
          {busy ? 'Saving…' : 'Save location'}
        </Button>
        <Button type="button" size="sm" variant="secondary" onClick={fillFromDevice}>
          Use this device&apos;s location
        </Button>
      </div>
    </form>
  );
}

/** Map centre, sanity radius and visitor entrance for one cemetery. */
export function MapSettingsForm({
  cemeteryId,
  initial,
}: {
  cemeteryId: string;
  initial: {
    centerLat: number | null;
    centerLng: number | null;
    radiusM: number;
    entranceLat: number | null;
    entranceLng: number | null;
  };
}) {
  const router = useRouter();
  const [v, setV] = useState({
    centerLat: initial.centerLat?.toString() ?? '',
    centerLng: initial.centerLng?.toString() ?? '',
    radiusM: initial.radiusM.toString(),
    entranceLat: initial.entranceLat?.toString() ?? '',
    entranceLng: initial.entranceLng?.toString() ?? '',
  });
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const set = (k: keyof typeof v) => (e: { target: { value: string } }) =>
    setV({ ...v, [k]: e.target.value });

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setSaved(false);
    const res = await sendJson(`/api/v1/cemetery/cemeteries/${cemeteryId}/map`, 'PUT', {
      centerLat: num(v.centerLat),
      centerLng: num(v.centerLng),
      radiusM: Number(v.radiusM),
      entranceLat: num(v.entranceLat),
      entranceLng: num(v.entranceLng),
    });
    if (!res.ok) setError(res.message);
    else {
      setSaved(true);
      router.refresh();
    }
  }

  return (
    <form onSubmit={submit} className="space-y-3">
      <ErrorBox message={error} />
      {saved ? <p className="text-sm text-success">Saved.</p> : null}
      <div className="grid gap-3 sm:grid-cols-5">
        <Field label="Centre latitude">
          <input
            value={v.centerLat}
            onChange={set('centerLat')}
            inputMode="decimal"
            className={inputClass}
          />
        </Field>
        <Field label="Centre longitude">
          <input
            value={v.centerLng}
            onChange={set('centerLng')}
            inputMode="decimal"
            className={inputClass}
          />
        </Field>
        <Field label="Radius (m)">
          <input
            value={v.radiusM}
            onChange={set('radiusM')}
            required
            inputMode="numeric"
            className={inputClass}
          />
        </Field>
        <Field label="Entrance latitude">
          <input
            value={v.entranceLat}
            onChange={set('entranceLat')}
            inputMode="decimal"
            className={inputClass}
          />
        </Field>
        <Field label="Entrance longitude">
          <input
            value={v.entranceLng}
            onChange={set('entranceLng')}
            inputMode="decimal"
            className={inputClass}
          />
        </Field>
      </div>
      <p className="text-[11px] text-muted-foreground">
        A grave coordinate further than the radius from the centre is refused (catches swapped or
        mistyped values).
      </p>
      <Button type="submit" size="sm">
        Save map settings
      </Button>
    </form>
  );
}

type Preview = { rowCount: number; errors: { line: number; message: string }[] };

/** Preview, then commit, a coordinates CSV for one cemetery. */
export function CoordinateImportForm({ cemeteryId }: { cemeteryId: string }) {
  const router = useRouter();
  const [file, setFile] = useState<File | null>(null);
  const [source, setSource] = useState<GpsSource>('survey');
  const [preview, setPreview] = useState<Preview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function send(commit: boolean) {
    if (!file) return;
    setBusy(true);
    setError(null);
    setDone(null);
    const form = new FormData();
    form.set('file', file);
    form.set('source', source);
    form.set('commit', commit ? 'true' : 'false');
    try {
      const res = await fetch(`/api/v1/cemetery/cemeteries/${cemeteryId}/coordinates`, {
        method: 'POST',
        body: form,
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) setError(json.error?.message ?? 'The import failed.');
      else if (commit) {
        setDone(`Saved coordinates for ${json.updated} grave(s).`);
        setPreview(null);
        router.refresh();
      } else setPreview(json.preview as Preview);
    } catch {
      setError('The request failed. Check your connection and try again.');
    }
    setBusy(false);
  }

  return (
    <form
      onSubmit={(e: FormEvent) => {
        e.preventDefault();
        send(false);
      }}
      className="space-y-3"
    >
      <ErrorBox message={error} />
      {done ? <p className="text-sm text-success">{done}</p> : null}
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Source">
          <select
            value={source}
            onChange={(e) => setSource(e.target.value as GpsSource)}
            className={inputClass}
          >
            {GPS_SOURCES.map((s) => (
              <option key={s} value={s}>
                {GPS_SOURCE_LABEL[s]}
              </option>
            ))}
          </select>
        </Field>
        <Field label="CSV file">
          <input
            type="file"
            required
            accept=".csv,text/csv"
            onChange={(e) => {
              setFile(e.target.files?.[0] ?? null);
              setPreview(null);
            }}
            className={inputClass}
          />
        </Field>
      </div>
      <p className="text-[11px] text-muted-foreground">
        Columns: <strong>site_reference, latitude, longitude</strong> (optional: accuracy_m),
        decimal degrees.
      </p>
      <Button type="submit" size="sm" variant="secondary" disabled={busy || !file}>
        {busy ? 'Checking…' : 'Preview'}
      </Button>
      {preview ? (
        <div className="space-y-2 rounded-lg border border-border p-3 text-sm">
          <p>
            {preview.rowCount} valid row(s); {preview.errors.length} problem(s).
          </p>
          {preview.errors.length ? (
            <ul className="max-h-40 overflow-y-auto text-xs text-destructive">
              {preview.errors.map((e) => (
                <li key={`${e.line}-${e.message}`}>
                  Line {e.line}: {e.message}
                </li>
              ))}
            </ul>
          ) : (
            <Button
              type="button"
              size="sm"
              disabled={busy || preview.rowCount === 0}
              onClick={() => send(true)}
            >
              Save {preview.rowCount} coordinate(s)
            </Button>
          )}
        </div>
      ) : null}
    </form>
  );
}
