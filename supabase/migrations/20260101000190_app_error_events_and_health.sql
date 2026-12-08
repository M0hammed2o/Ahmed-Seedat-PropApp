-- Error tracking and health check (TD-82 in part, Cemetery V2 audit finding 11; Phase 0 approved 2026-11-01).
--
-- Before this, production had no error tracking (uncaught server errors existed only in Render's rolling logs) and
-- no health endpoint. This is a deliberately small, vendor-free (R0) design:
--   * app_error_events groups server errors by fingerprint (route + error type + normalised message): one row per
--     distinct problem with an occurrence count, first/last seen and a redacted sample. Growth is bounded by the
--     number of distinct problems, not by traffic. Messages and stacks are redacted by the app before they arrive
--     (lib/errorTracking.ts) -- no tokens, e-mail addresses, phone/ID numbers or record ids.
--   * The table belongs to the platform, not to organisations: RLS on, NO policies, no grants to anon or
--     authenticated. Only the service role (server code, Platform Admin pages) can read or write it.
--   * health_check() is the one database round trip GET /api/health makes.
-- Rollback: supabase/rollback/20260101000190_down.sql.

create table public.app_error_events (
  id uuid primary key default gen_random_uuid(),
  fingerprint text not null unique check (length(fingerprint) between 8 and 128),
  source text not null check (source in ('request', 'job', 'webhook')),
  name text not null default 'Error' check (length(name) <= 120),
  message text not null check (length(message) <= 500),
  route text check (route is null or length(route) <= 300),
  method text check (method is null or length(method) <= 10),
  digest text check (digest is null or length(digest) <= 120),
  stack text check (stack is null or length(stack) <= 4000),
  occurrences bigint not null default 1 check (occurrences >= 1),
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  last_alerted_at timestamptz,
  resolved_at timestamptz
);

create index app_error_events_last_seen_idx on public.app_error_events (last_seen_at desc);

comment on table public.app_error_events is
  'Platform error tracking (migration 190): one row per distinct server error, redacted. Service role only.';

alter table public.app_error_events enable row level security;
revoke all on public.app_error_events from anon, authenticated;
grant select, insert, update, delete on public.app_error_events to service_role;

-- Records one occurrence: a new fingerprint inserts a row, a known one increments it (and re-opens it if it had been
-- marked resolved). Returns what the caller needs to decide whether to alert.
create or replace function public.record_app_error(
  p_fingerprint text,
  p_source text,
  p_name text,
  p_message text,
  p_route text default null,
  p_method text default null,
  p_digest text default null,
  p_stack text default null
)
returns table (occurrences bigint, is_new boolean, last_alerted_at timestamptz)
language sql
set search_path = public
as $$
  insert into public.app_error_events as e (fingerprint, source, name, message, route, method, digest, stack)
  values (left(p_fingerprint, 128), p_source, left(coalesce(p_name, 'Error'), 120), left(coalesce(p_message, ''), 500),
          left(p_route, 300), left(p_method, 10), left(p_digest, 120), left(p_stack, 4000))
  on conflict (fingerprint) do update
    set occurrences = e.occurrences + 1,
        last_seen_at = now(),
        message = excluded.message,
        digest = coalesce(excluded.digest, e.digest),
        stack = coalesce(excluded.stack, e.stack),
        resolved_at = null
  returning e.occurrences, (xmax = 0), e.last_alerted_at;
$$;

create or replace function public.mark_app_error_alerted(p_fingerprint text)
returns void
language sql
set search_path = public
as $$
  update public.app_error_events set last_alerted_at = now() where fingerprint = p_fingerprint;
$$;

create or replace function public.health_check()
returns jsonb
language sql
stable
set search_path = public
as $$
  select jsonb_build_object('ok', true, 'db_time', now());
$$;

revoke all on function public.record_app_error(text, text, text, text, text, text, text, text) from public, anon, authenticated;
revoke all on function public.mark_app_error_alerted(text) from public, anon, authenticated;
revoke all on function public.health_check() from public, anon, authenticated;
grant execute on function public.record_app_error(text, text, text, text, text, text, text, text) to service_role;
grant execute on function public.mark_app_error_alerted(text) to service_role;
grant execute on function public.health_check() to service_role;
