-- SEC-03 (docs/SECURITY_HARDENING_2026-11-22.md): check_rate_limit() becomes service-role only.
--
-- APPLY ONLY AFTER the application build containing the service-role limiter
-- (apps/admin/lib/rateLimit.ts: rateLimitOrRespond() without a client argument) is live.
-- Applied earlier, the previous build's limiter calls fail with "permission denied": most routes
-- fail open (no throttling) and the public fail-closed routes (sign-in, apply, OCR...) answer 503.
--
-- Before: anyone holding the public anon key could call check_rate_limit() with any bucket key and
-- exhaust another user's bucket (e.g. 'ai-message:<uid>'), locking them out.
--
-- Privileges only. Rollback: supabase/rollback/20260101000222_down.sql.

revoke execute on function public.check_rate_limit(text, integer, integer) from public, anon, authenticated;
grant execute on function public.check_rate_limit(text, integer, integer) to service_role;
