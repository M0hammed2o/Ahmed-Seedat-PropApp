# Burial scheduling (migration 194)

Status: built and tested on the disposable stack (`cemetery_burial_scheduling.test.sql`, 46 tests). Not deployed.

## Model

- **Schedule settings per cemetery:** slot length, buffer, lead time and maximum burials per day. Also weekly operating hours and dated exceptions (closures and extra hours).
- **Resources:** for example, an excavator or a tent. A resource must be active and belong to the same cemetery as the booking.
- **Bookings:** two GiST exclusion constraints stop double-booking, one on site and time and one on resource and time. Each booking moves through these statuses:
  - `requested`
  - `confirmed`
  - `completed`
  - `cancelled`
  - `declined`
- **Checks and creation:**
  - `cemetery_check_slot` and `cemetery_available_slots` are tenant-checked. The service role is accepted only for enabled organisations.
  - `cemetery_create_booking`: bookings from messaging channels require the service role plus a staff role check.
- **Decisions and changes:**
  - `cemetery_decide_booking` re-checks the slot at approval time. On confirmation it issues an invoice from the quote (idempotency key `booking-<id>`). When the cemetery's `auto_tasks` setting is on, it also creates three tasks: open the grave, prepare the area, close the grave.
  - `cemetery_reschedule_booking`, `cemetery_cancel_booking` and `cemetery_complete_booking` manage changes after that.
- **Tasks:** created with `cemetery_save_task` and changed with `cemetery_update_task`. A manager can change any task. Anyone else can only mark a task assigned to them as done. The check is NULL-safe, so an unassigned task cannot be claimed.

## Time

Dates are SAST (`cemetery_today()`). Timestamps are built as `${date}T${time}:00+02:00`.

## Not invented

Religious or municipal rules (same-day burial, permit lead times) are not hard-coded. Each organisation configures its own lead time and hours.

## UI and API

- Calendar: `/cemetery/calendar`.
- Settings: `/cemetery/calendar/settings`.
- Routes under `/api/v1/cemetery/`: `bookings`, `availability`, `schedule/*`, `resources` and `tasks`.

Rollback: `supabase/rollback/20260101000194_down.sql`.
