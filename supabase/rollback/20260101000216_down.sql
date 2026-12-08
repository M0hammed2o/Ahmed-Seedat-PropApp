-- ROLLBACK of migration 216 (index only; no data change).
drop index if exists public.cemetery_invoices_credited_invoice_idx;
