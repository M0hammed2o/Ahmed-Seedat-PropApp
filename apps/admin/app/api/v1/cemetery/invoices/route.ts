import { NextResponse, type NextRequest } from 'next/server';
import { parseJson } from '@/lib/smartUtility/http';
import { requireCemeteryApi, UUID } from '@/lib/cemetery/http';
import { cemeteryDbError } from '@/lib/cemetery/errors';
import { invoiceCreateSchema, loadInvoiceBalances } from '@/lib/cemetery/ledger';

/** GET /api/v1/cemetery/invoices?purchaserId=&open=1 — invoices with paid, credited and outstanding (accountant+). */
export async function GET(request: NextRequest) {
  const auth = await requireCemeteryApi('read');
  if ('response' in auth) return auth.response;
  const sp = request.nextUrl.searchParams;
  const purchaserId = sp.get('purchaserId') ?? undefined;
  if (purchaserId && !UUID.test(purchaserId)) return NextResponse.json({ invoices: [] });
  const invoices = await loadInvoiceBalances(auth.supabase, {
    purchaserId,
    openOnly: sp.get('open') === '1',
  });
  return NextResponse.json({ invoices });
}

/** POST /api/v1/cemetery/invoices — issue an invoice from a quote of the active price book, or a manual charge with a
 * reason (manager+). Pass an idempotencyKey to make retries safe. */
export async function POST(request: NextRequest) {
  const auth = await requireCemeteryApi('manage');
  if ('response' in auth) return auth.response;
  const parsed = await parseJson(request, invoiceCreateSchema);
  if ('response' in parsed) return parsed.response;
  const d = parsed.data;
  const { data, error } =
    d.mode === 'quote'
      ? await auth.supabase.rpc('cemetery_invoice_from_quote', {
          p_purchaser_id: d.purchaserId,
          p_price_book_id: d.priceBookId,
          p_selection: d.selection,
          p_issue_date: d.issueDate ?? null,
          p_due_date: d.dueDate ?? null,
          p_sale_id: d.saleId ?? null,
          p_notes: d.notes,
          p_idempotency_key: d.idempotencyKey ?? null,
        })
      : await auth.supabase.rpc('cemetery_invoice_manual', {
          p_purchaser_id: d.purchaserId,
          p_lines: d.lines.map((l) => ({
            description: l.description,
            amount: l.amount,
            quantity: l.quantity,
            tax_treatment: l.taxTreatment,
          })),
          p_reason: d.reason,
          p_issue_date: d.issueDate ?? null,
          p_due_date: d.dueDate ?? null,
          p_sale_id: d.saleId ?? null,
          p_idempotency_key: d.idempotencyKey ?? null,
        });
  if (error) return cemeteryDbError(error, 'Could not issue the invoice.', 'invoices.create');
  return NextResponse.json({ invoice: { id: data } }, { status: 201 });
}
