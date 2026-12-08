-- ROLLBACK of migration 190 (error tracking and health check). NOT a migration: run by hand, as one transaction
-- (psql -1 -v ON_ERROR_STOP=1 -f ...), together with redeploying the pre-190 app code (the health route and the error
-- capture call these functions; the capture never throws, but the health route would report 503).
-- Data: drops the recorded error groups (platform diagnostics only, no customer data).

drop function if exists public.health_check();
drop function if exists public.mark_app_error_alerted(text);
drop function if exists public.record_app_error(text, text, text, text, text, text, text, text);
drop table if exists public.app_error_events;
