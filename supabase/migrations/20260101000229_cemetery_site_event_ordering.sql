-- 229: deterministic cemetery site history. Events written in one transaction (a sale and its burial,
-- a reservation and its sale, an import) all received the same created_at (now() is fixed for the
-- transaction), so "ORDER BY event_date, created_at" returned them in arbitrary order -- and the app
-- pages site history with that order, so ties could repeat or skip rows between pages. New events
-- take clock_timestamp() (the actual insertion time, which is strictly increasing within a session).
-- Existing rows are not changed; the app also orders by id last, so paging is stable for them too.
alter table public.cemetery_site_events alter column created_at set default clock_timestamp();
