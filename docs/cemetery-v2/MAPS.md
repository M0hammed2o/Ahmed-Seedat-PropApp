# Grave locations and the cemetery map (migration 199)

Status: built and tested on the disposable stack (`cemetery_grave_locations.test.sql`, 11 tests; `locations.test.ts`). Not deployed. No real survey data has been loaded.

## Principles

- **Section, row and plot are the authoritative location.** Consumer phone GPS is typically several metres off and cannot tell neighbouring graves apart, so the UI labels GPS as guidance.
- Every coordinate carries its source (`survey`, `drone`, `phone`, `manual`) and its accuracy, and changes are audited.
- When a cemetery centre is set, a point further than the configured radius is refused (`cemetery_location_outside`). This catches swapped or mistyped values.

## Database

- **Coordinates.** `cemetery_sites` gains `latitude`, `longitude`, `gps_accuracy_m`, `gps_source`, `gps_recorded_at` and `gps_recorded_by`. Latitude and longitude must both be set or both be empty.
- **Map settings.** `cemeteries` gains a map centre, `map_radius_m` (default 2,000 m) and an entrance point.
- **Functions:**
  - `cemetery_set_site_location`: one grave;
  - `cemetery_import_coordinates`: many graves, all or nothing, every grave must already exist;
  - `cemetery_set_map_settings`.
  - All three require manager or above.

## App

- **Map page.** `/cemetery/map` shows a Mapbox satellite map of mapped graves, coloured by sale status with occupied graves outlined, plus the entrance marker and a directions link. Managers also get the map-settings form and the coordinates CSV import (`site_reference, latitude, longitude[, accuracy_m]`).
- **Site page.** Each grave page shows its GPS with a directions link, and lets a manager record a location, optionally from the device's own GPS.
- **Directions.** Links open Google Maps with the destination only. Nothing is sent about the visitor.
- **Mapbox token.** The map needs `NEXT_PUBLIC_MAPBOX_ACCESS_TOKEN`, a public token already used by the property map. Without it, the page explains that the map is not configured.

## Not built

- A public "find a grave" page for visitors (the portal shows a holder only their own verified grave). It waits on the public-website and portal decisions, including what is shown about the deceased, which is a POPIA question for the owner.

## Verified locations (migration 215, 2026-11-19)

Owner rule: actual grave locations are published only once verified survey data is provided.

- **Verification.** `cemetery_verify_site_locations(cemetery, references, note)` is run by a signed-in manager (the
  service role cannot run it).
  - It is all or nothing: every named grave must exist and have **survey** coordinates.
  - The batch is recorded in `cemetery_location_verifications` (who, when, note, count). Those records are immutable.
- **Changes clear it.** Changing a grave's latitude, longitude or source clears its verification automatically.
- **Publishing.** `cemeteries.publish_verified_locations` is off by default and is switched by a signed-in manager
  (`cemetery_set_location_publishing`). The holder portal returns a location only for a verified grave of a
  publishing cemetery. No other customer-facing surface returns coordinates.
- **Bypasses are blocked.** Clients have INSERT/UPDATE on these tables, so triggers block direct writes of the
  verification columns and the publishing switch. They can change only inside the functions.
- **App.** The map page has a "Verified locations" panel (counts, verify, publish switch). The portal shows
  "Directions to this grave" for verified graves.
- **Demo.** The demo provisioner writes fictional, schematic coordinates in open veld (`scripts/cemetery-demo/coordinates.ts`)
  with source "manual", so they can never be verified or shown to customers.
- **Tests and rollback.** `supabase/tests/verified_grave_locations.test.sql` (20 checks). Rollback:
  `supabase/rollback/20260101000215_down.sql`; it refuses while verification records exist.

Rollback: `supabase/rollback/20260101000199_down.sql`.
