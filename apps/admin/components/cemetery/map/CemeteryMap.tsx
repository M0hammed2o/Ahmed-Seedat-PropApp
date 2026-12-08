'use client';

import { useEffect, useRef } from 'react';
import { useRouter } from 'next/navigation';
import mapboxgl from 'mapbox-gl';
import 'mapbox-gl/dist/mapbox-gl.css';

export interface MappableGrave {
  id: string;
  reference: string;
  latitude: number;
  longitude: number;
  status: 'available' | 'reserved' | 'sold' | 'unavailable';
  occupied: boolean;
}

const COLOUR: Record<MappableGrave['status'], string> = {
  available: '#16A34A',
  reserved: '#D97706',
  sold: '#106ADD',
  unavailable: '#6B7280',
};

// Same Mapbox setup as components/dashboard/PropertyMap.tsx (public token by design). Only graves with recorded
// coordinates are drawn; the page lists how many have none rather than inventing positions.
export function CemeteryMap({
  graves,
  entrance,
}: {
  graves: MappableGrave[];
  entrance: { latitude: number; longitude: number } | null;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const router = useRouter();

  useEffect(() => {
    const token = process.env.NEXT_PUBLIC_MAPBOX_ACCESS_TOKEN;
    const first = graves[0] ?? entrance;
    if (!token || !containerRef.current || !first) return;
    mapboxgl.accessToken = token;
    const map = new mapboxgl.Map({
      container: containerRef.current,
      style: 'mapbox://styles/mapbox/satellite-streets-v12',
      center: [first.longitude, first.latitude],
      zoom: 18,
    });
    const bounds = new mapboxgl.LngLatBounds();
    for (const g of graves) {
      const el = document.createElement('button');
      el.type = 'button';
      el.title = g.reference;
      el.setAttribute('aria-label', `Grave ${g.reference}`);
      el.style.cssText = `width:12px;height:12px;border-radius:9999px;border:2px solid ${g.occupied ? '#111827' : '#fff'};background:${COLOUR[g.status]};cursor:pointer`;
      el.addEventListener('click', () => router.push(`/cemetery/sites/${g.id}`));
      new mapboxgl.Marker({ element: el })
        .setLngLat([g.longitude, g.latitude])
        .setPopup(new mapboxgl.Popup({ offset: 12 }).setText(g.reference))
        .addTo(map);
      bounds.extend([g.longitude, g.latitude]);
    }
    if (entrance) {
      new mapboxgl.Marker({ color: '#DC2626' })
        .setLngLat([entrance.longitude, entrance.latitude])
        .setPopup(new mapboxgl.Popup({ offset: 24 }).setText('Entrance'))
        .addTo(map);
      bounds.extend([entrance.longitude, entrance.latitude]);
    }
    if (graves.length + (entrance ? 1 : 0) > 1) map.fitBounds(bounds, { padding: 48, maxZoom: 20 });
    return () => map.remove();
    // Mounted once per navigation, as in PropertyMap.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!process.env.NEXT_PUBLIC_MAPBOX_ACCESS_TOKEN)
    return (
      <p className="p-4 text-sm text-muted-foreground">
        The map is not configured (no Mapbox token). Coordinates are still recorded and directions
        links still work.
      </p>
    );
  return <div ref={containerRef} className="h-[480px] w-full" />;
}
