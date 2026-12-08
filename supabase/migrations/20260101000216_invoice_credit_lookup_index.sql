-- Performance (found 2026-11-19 by the 1,200-plot scale test, supabase/tests/manual/cemetery_maintenance_scale.psql).
-- cemetery_invoice_balances computes each invoice's credited amount with
--   select sum(c.gross_total) from cemetery_invoices c where c.credited_invoice_id = i.id and c.status = 'issued'
-- and nothing indexed credited_invoice_id, so every invoice scanned the whole invoice table: quadratic in the number of
-- invoices. At 2,850 invoices the balances view took 2.3 s (owner) to 6.3 s (signed-in user, with row security), and
-- the arrears call list over 20 s; at a year of R150 monthly billing for ~1,000 plots (~12,000 invoices) it would take
-- minutes. Every screen built on invoice balances is affected (arrears, statements, portal, collections).
-- Partial: only credit notes carry credited_invoice_id. No behaviour change. Rollback: supabase/rollback/20260101000216_down.sql.

create index if not exists cemetery_invoices_credited_invoice_idx
  on public.cemetery_invoices (credited_invoice_id, status)
  where credited_invoice_id is not null;
