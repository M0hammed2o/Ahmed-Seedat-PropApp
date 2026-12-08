#!/usr/bin/env bash
# Two-session check that statement runs for DIFFERENT months of one organisation are serialised (migration 211,
# round-5 finding F1). Both sessions roll back; nothing is committed. Usage:
#   ORG_ID=<a cemetery org with customers> bash supabase/tests/manual/statements_concurrency.sh
# Expected: session B reports a lock timeout while session A holds its run open.
set -u
DB=${DB_CONTAINER:-supabase_db_propvault_p0}
: "${ORG_ID:?set ORG_ID}"
A_MONTH=$(date -u -d "$(date -u +%Y-%m-01) -1 month" +%Y-%m-01)
B_MONTH=$(date -u -d "$(date -u +%Y-%m-01) -3 month" +%Y-%m-01)
auth="set local role service_role; set local \"request.jwt.claim.role\" = 'service_role';"
docker exec -i "$DB" psql -U postgres -q -X -t <<SQL > /tmp/stmt_conc_a.txt 2>&1 &
begin;
$auth
select 'A ran', public.cemetery_run_statements('$ORG_ID', '$A_MONTH', false) ->> 'period';
select pg_sleep(8);
rollback;
SQL
sleep 2
docker exec -i "$DB" psql -U postgres -q -X -t <<SQL 2>&1 | tr -s ' \n' ' '
begin;
set local lock_timeout = '3s';
$auth
select 'B ran (NOT serialised!)', public.cemetery_run_statements('$ORG_ID', '$B_MONTH', false) ->> 'period';
rollback;
SQL
wait
echo; echo "session A:"; cat /tmp/stmt_conc_a.txt | tr -s ' \n' ' '; echo
