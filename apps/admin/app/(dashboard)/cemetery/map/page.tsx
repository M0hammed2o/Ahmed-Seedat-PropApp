import Link from 'next/link';
import { notFound } from 'next/navigation';
import { PageHeader } from '@/components/ui/PageHeader';
import { Panel } from '@/components/ui/Panel';
import { CemeteryMap, type MappableGrave } from '@/components/cemetery/map/CemeteryMap';
import { CoordinateImportForm, MapSettingsForm } from '@/components/cemetery/map/MapForms';
import { LocationVerification } from '@/components/cemetery/map/LocationVerification';
import { getServerSupabaseClient } from '@/lib/supabase/server';
import { getCemeteryContext } from '@/lib/cemetery/access';
import { loadCemeteries } from '@/lib/cemetery/data';
import { directionsUrl } from '@/lib/cemetery/locations';

export const dynamic = 'force-dynamic';

type Params = { searchParams: Promise<{ cemeteryId?: string }> };

type MapCemetery = {
  map_center_latitude: number | null;
  map_center_longitude: number | null;
  map_radius_m: number;
  entrance_latitude: number | null;
  entrance_longitude: number | null;
  publish_verified_locations: boolean;
};

/** GET /cemetery/map — graves with recorded coordinates on a satellite map, the visitor entrance, map settings and
 * coordinate import (migration 199). GPS is guidance: section / row / plot stays the authoritative location. */
export default async function CemeteryMapPage({ searchParams }: Params) {
  const ctx = await getCemeteryContext();
  if (!ctx) notFound();
  const sp = await searchParams;
  const supabase = await getServerSupabaseClient();
  const cemeteries = await loadCemeteries(supabase);
  const cemetery = cemeteries.find((c) => c.id === sp.cemeteryId) ?? cemeteries[0];
  if (!cemetery) notFound();
  const [{ data: mapData }, { data: sitesData }, { count: totalSites }] = await Promise.all([
    supabase
      .from('cemeteries')
      .select(
        'map_center_latitude, map_center_longitude, map_radius_m, entrance_latitude, entrance_longitude, publish_verified_locations',
      )
      .eq('id', cemetery.id)
      .single(),
    supabase
      .from('cemetery_sites')
      .select(
        'id, reference, latitude, longitude, sale_status, burial_status, gps_source, gps_verified_at',
      )
      .eq('cemetery_id', cemetery.id)
      .not('latitude', 'is', null)
      .order('reference')
      .limit(5000),
    supabase
      .from('cemetery_sites')
      .select('id', { count: 'exact', head: true })
      .eq('cemetery_id', cemetery.id),
  ]);
  const m = mapData as MapCemetery | null;
  const graves: MappableGrave[] = (sitesData ?? []).map((s) => ({
    id: s.id,
    reference: s.reference,
    latitude: Number(s.latitude),
    longitude: Number(s.longitude),
    status: s.sale_status,
    occupied: s.burial_status === 'occupied',
  }));
  const entrance =
    m?.entrance_latitude != null && m.entrance_longitude != null
      ? { latitude: Number(m.entrance_latitude), longitude: Number(m.entrance_longitude) }
      : null;
  const missing = (totalSites ?? 0) - graves.length;
  const located = sitesData ?? [];
  const survey = located.filter((s) => s.gps_source === 'survey');
  const unverifiedSurveyRefs = survey.filter((s) => !s.gps_verified_at).map((s) => s.reference);

  return (
    <div className="space-y-5 animate-rise">
      <PageHeader
        title="Cemetery map"
        subtitle="Graves with recorded coordinates. Section, row and plot remain the authoritative location; phone GPS is only approximate."
      />
      {cemeteries.length > 1 ? (
        <div className="flex flex-wrap gap-2 text-sm">
          {cemeteries.map((c) => (
            <Link
              key={c.id}
              href={`/cemetery/map?cemeteryId=${c.id}`}
              className={
                c.id === cemetery.id
                  ? 'font-semibold text-primary'
                  : 'text-muted-foreground hover:underline'
              }
            >
              {c.name}
            </Link>
          ))}
        </div>
      ) : null}
      <Panel
        title={cemetery.name}
        description={`${graves.length} grave(s) mapped${missing > 0 ? `; ${missing} without coordinates` : ''}.`}
        bodyClassName="p-0"
      >
        {graves.length || entrance ? (
          <CemeteryMap graves={graves} entrance={entrance} />
        ) : (
          <p className="p-4 text-sm text-muted-foreground">
            No coordinates recorded yet. Import a survey file below or record them grave by grave.
          </p>
        )}
      </Panel>
      {entrance ? (
        <p className="text-sm">
          Visitor directions to the entrance:{' '}
          <a
            href={directionsUrl(entrance.latitude, entrance.longitude)}
            target="_blank"
            rel="noopener noreferrer"
            className="text-primary hover:underline"
          >
            open in maps
          </a>
        </p>
      ) : null}
      {ctx.canManage && m ? (
        <div className="grid gap-4 lg:grid-cols-2">
          <Panel title="Map settings">
            <MapSettingsForm
              cemeteryId={cemetery.id}
              initial={{
                centerLat: m.map_center_latitude === null ? null : Number(m.map_center_latitude),
                centerLng: m.map_center_longitude === null ? null : Number(m.map_center_longitude),
                radiusM: m.map_radius_m,
                entranceLat: m.entrance_latitude === null ? null : Number(m.entrance_latitude),
                entranceLng: m.entrance_longitude === null ? null : Number(m.entrance_longitude),
              }}
            />
          </Panel>
          <Panel
            title="Import coordinates"
            description="All or nothing; every grave must already exist."
          >
            <CoordinateImportForm cemeteryId={cemetery.id} />
          </Panel>
          <Panel
            title="Verified locations"
            description="Customers only ever see a grave's location after a manager verifies survey coordinates and switches this on."
          >
            <LocationVerification
              cemeteryId={cemetery.id}
              surveyCount={survey.length}
              verifiedCount={survey.length - unverifiedSurveyRefs.length}
              unverifiedSurveyRefs={unverifiedSurveyRefs}
              otherSourceCount={located.length - survey.length}
              publish={Boolean(m.publish_verified_locations)}
            />
          </Panel>
        </div>
      ) : null}
    </div>
  );
}
