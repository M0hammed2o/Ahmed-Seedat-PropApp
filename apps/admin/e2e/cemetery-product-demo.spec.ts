import fs from 'node:fs';
import path from 'node:path';
import { createHmac } from 'node:crypto';
import {
  test,
  expect,
  request as pwRequest,
  type APIRequestContext,
  type Page,
} from '@playwright/test';
import { BASE_URL } from '../playwright.config';
import { COLD_ROUTE_MS, setUpOrg, signIn } from './fixtures/orgWorkflow';
import { createConfirmedTestUser, type TestUser } from './fixtures/testUser';
import { completeLegalConsentAndProfile } from './fixtures/onboarding';

// Cemetery product end-to-end demonstration (owner brief 2026-11-09, priority 4) on FICTIONAL data, through the real
// API routes and pages against local Supabase: import → sale + invoice → evidence-backed payment reconciled from a bank
// statement (second person) → provisional rights document → death certificate upload (real ClamAV scan) and
// verification (second person) → final document only once the test rules are met → burial request, approval (fees +
// tasks), reschedule, cancel → maintenance billing and reminders (consent) → map → simulated SMS conversation and staff
// handover → public enquiry form and holder portal with a TEST payment. Every step checks the database, and the run
// checks audit rows, permissions and phone/tablet layouts. Nothing real is sent or charged: messaging uses the mock
// provider, the portal code is shown only because CEMETERY_PORTAL_TEST_CODES is set, and test payments never touch the
// ledger. Requires a local ClamAV (CLAMAV_HOST/CLAMAV_PORT in the shell) for the document upload.

const SUPABASE_URL = 'http://127.0.0.1:54321';
const SERVICE_KEY = () => process.env.SUPABASE_SERVICE_ROLE_KEY!;
const CRON = 'e2e-cron-secret-not-a-real-secret';
const SMS_SECRET = 'e2e-sms-webhook-secret-not-real';
const ORIGIN = { Origin: BASE_URL };
const slowExpect = expect.configure({ timeout: COLD_ROUTE_MS });
const OUT = process.env.CI
  ? path.resolve(__dirname, '../test-results/cemetery-demo')
  : path.resolve(__dirname, '../../../docs/qa/cemetery-demo-2026-11-09');
fs.mkdirSync(OUT, { recursive: true });
const shot = (page: Page, name: string) =>
  page.screenshot({ path: path.join(OUT, `${name}.png`), fullPage: true });
const sast = (days = 0) =>
  new Date(Date.now() + 2 * 3_600_000 + days * 86_400_000).toISOString().slice(0, 10);
const TODAY = sast();
const FIRST_OF_MONTH = `${TODAY.slice(0, 8)}01`;
const shared: { layoutPages: string[]; principal?: TestUser } = { layoutPages: [] };
const evidence: Record<string, unknown> = { run_at: new Date().toISOString(), data: 'fictional' };

async function sr<T = unknown>(pathAndQuery: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`${SUPABASE_URL}${pathAndQuery}`, {
    ...init,
    headers: {
      apikey: SERVICE_KEY(),
      Authorization: `Bearer ${SERVICE_KEY()}`,
      'Content-Type': 'application/json',
      ...(init.headers ?? {}),
    },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${pathAndQuery} ${res.status}: ${text}`);
  return (text ? JSON.parse(text) : null) as T;
}
const one = async <T>(q: string) => (await sr<T[]>(q))[0] as T;

async function addMember(orgId: string, user: TestUser, role: 'manager' | 'accountant') {
  await sr('/rest/v1/organization_members', {
    method: 'POST',
    headers: { Prefer: 'return=minimal' },
    body: JSON.stringify({
      org_id: orgId,
      user_id: user.id,
      role,
      status: 'active',
      joined_at: new Date().toISOString(),
    }),
  });
  const ctx = await pwRequest.newContext({ baseURL: BASE_URL });
  await signIn(ctx, user.email, user.password);
  await completeLegalConsentAndProfile(ctx);
  return ctx;
}

async function ok(res: Awaited<ReturnType<APIRequestContext['post']>>, label: string) {
  if (!res.ok()) throw new Error(`${label}: ${res.status()} ${await res.text()}`);
  return res.json();
}

const csv = (name: string, text: string) => ({
  name,
  mimeType: 'text/csv',
  buffer: Buffer.from(text),
});
// A tiny valid PDF standing in for a (fictional) death certificate.
const PDF = Buffer.from(
  '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj ' +
    '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n',
);

test.describe.serial('Cemetery product demonstration (fictional data)', () => {
  test('all eleven workflows, the public site and the holder portal, with database, audit and permission checks', async ({
    page,
  }) => {
    test.setTimeout(3_600_000);
    const a = page.request; // principal (creates the organisation)
    const { orgId, user: principal } = await setUpOrg(a, 'cemdemo');
    await sr(`/rest/v1/organizations?id=eq.${orgId}`, {
      method: 'PATCH',
      body: JSON.stringify({ cemetery_enabled: true }),
    });
    const managerUser = await createConfirmedTestUser('cemdemo-mgr2');
    const accountantUser = await createConfirmedTestUser('cemdemo-acct');
    const b = await addMember(orgId, managerUser, 'manager'); // the second person for four-eyes steps
    const c = await addMember(orgId, accountantUser, 'accountant');
    evidence.org_id = orgId;

    // ================= 1. Import existing graves and customers =================
    const cem = await ok(
      await a.post('/api/v1/cemetery/cemeteries', {
        headers: ORIGIN,
        data: {
          name: 'Demo Hillside Memorial Park',
          city: 'Dundee',
          province: 'KwaZulu-Natal',
          tenureModel: 'burial_rights',
          sections: [
            { code: 'A', name: 'Section A', siteCount: 6, sitesPerRow: 6, listPrice: 12000 },
          ],
        },
      }),
      'create cemetery',
    );
    const cemeteryId: string = cem.cemetery.id;
    const graves = await ok(
      await a.post('/api/v1/cemetery/imports', {
        headers: ORIGIN,
        multipart: {
          kind: 'graves',
          cemeteryId,
          commit: 'true',
          file: csv(
            'graves.csv',
            'section_code,section_name,site_number,site_type\nB,Section B,1,single\nB,Section B,2,double\nB,Section B,3,child\nB,Section B,4,single\n',
          ),
        },
      }),
      'import graves',
    );
    expect(graves.batch.created).toBe(4);
    const holders = await ok(
      await a.post('/api/v1/cemetery/imports', {
        headers: ORIGIN,
        multipart: {
          kind: 'holders',
          commit: 'true',
          file: csv(
            'holders.csv',
            'full_name,phone,email\nGrace Demo-Ndlovu,082 000 0101,grace.demo@example.test\n',
          ),
        },
      }),
      'import holders',
    );
    expect(holders.batch.created).toBe(1);
    const sales = await ok(
      await a.post('/api/v1/cemetery/imports', {
        headers: ORIGIN,
        multipart: {
          kind: 'sales',
          cemeteryId,
          commit: 'true',
          file: csv(
            'sales.csv',
            `site_reference,holder_name,price,sale_date,amount_paid\nA-001,Grace Demo-Ndlovu,9000,${sast(-400)},9000\n`,
          ),
        },
      }),
      'import sales',
    );
    expect(sales.batch.created).toBe(1);
    const siteCount = await sr<{ id: string }[]>(
      `/rest/v1/cemetery_sites?org_id=eq.${orgId}&select=id`,
    );
    expect(siteCount.length).toBe(10);
    const a001 = await one<{ sale_status: string }>(
      `/rest/v1/cemetery_sites?org_id=eq.${orgId}&reference=eq.A-001&select=sale_status`,
    );
    expect(a001.sale_status).toBe('sold');
    evidence.import = { graves: 4, holders: 1, historic_sales: 1, sites_total: 10 };

    // ================= 2. Grave sale and invoice =================
    await ok(
      await a.put('/api/v1/cemetery/pricing/settings', {
        headers: ORIGIN,
        data: { vatRegistered: false, vatRate: 0, pricesIncludeVat: true },
      }),
      'pricing settings',
    );
    const book = await ok(
      await a.post('/api/v1/cemetery/pricing/books', {
        headers: ORIGIN,
        data: { cemeteryId, name: 'Demo prices', validFrom: TODAY },
      }),
      'book',
    );
    const bookId: string = book.book.id;
    for (const item of [
      { code: 'GRAVE', name: 'Grave rights', category: 'grave', amount: 12000 },
      { code: 'OPENING', name: 'Grave opening', category: 'opening', amount: 2500 },
      { code: 'PREP', name: 'Grave preparation', category: 'preparation', amount: 800 },
    ]) {
      await ok(
        await a.post(`/api/v1/cemetery/pricing/books/${bookId}/items`, {
          headers: ORIGIN,
          data: { ...item, basis: 'fixed' },
        }),
        `item ${item.code}`,
      );
    }
    await ok(
      await a.post(`/api/v1/cemetery/pricing/books/${bookId}/packages`, {
        headers: ORIGIN,
        data: {
          code: 'STD',
          name: 'Standard burial',
          lines: [{ itemCode: 'GRAVE' }, { itemCode: 'OPENING' }],
        },
      }),
      'package',
    );
    await ok(
      await a.post(`/api/v1/cemetery/pricing/books/${bookId}/actions`, {
        headers: ORIGIN,
        data: { action: 'activate' },
      }),
      'activate',
    );

    const a002 = await one<{ id: string }>(
      `/rest/v1/cemetery_sites?org_id=eq.${orgId}&reference=eq.A-002&select=id`,
    );
    const sale = await ok(
      await a.post('/api/v1/cemetery/sales', {
        headers: ORIGIN,
        data: {
          siteId: a002.id,
          newPurchaser: {
            fullName: 'Sipho Demo-Mthembu',
            phone: '082 000 0202',
            email: 'sipho.demo@example.test',
          },
          price: 12000,
          saleDate: TODAY,
          deposit: 0,
        },
      }),
      'sale',
    );
    const saleId: string = sale.sale.sale_id;
    const holder = await one<{ purchaser_id: string }>(
      `/rest/v1/cemetery_sales?id=eq.${saleId}&select=purchaser_id`,
    );
    const holderId = holder.purchaser_id;
    const inv = await ok(
      await a.post('/api/v1/cemetery/invoices', {
        headers: ORIGIN,
        data: {
          mode: 'quote',
          purchaserId: holderId,
          priceBookId: bookId,
          selection: { items: [{ code: 'GRAVE' }] },
          saleId,
          idempotencyKey: 'demo-grave-invoice-1',
        },
      }),
      'invoice',
    );
    const graveInvoiceId: string = inv.invoice.id;
    const graveInvoice = await one<{ number: string; outstanding: number }>(
      `/rest/v1/cemetery_invoice_balances?invoice_id=eq.${graveInvoiceId}&select=number,outstanding`,
    );
    expect(Number(graveInvoice.outstanding)).toBe(12000);
    const cDenied = await c.post('/api/v1/cemetery/sales', {
      headers: ORIGIN,
      data: { siteId: a002.id, purchaserId: holderId, price: 1, saleDate: TODAY },
    });
    expect(cDenied.status()).toBe(403);
    evidence.sale = {
      sale_id: saleId,
      invoice: graveInvoice.number,
      accountant_sale_attempt: cDenied.status(),
    };

    // ================= 3. Payment with evidence, reconciled from the bank statement (second person) =================
    const acct = await ok(
      await a.post('/api/v1/cemetery/bank-accounts', {
        headers: ORIGIN,
        data: { label: 'Demo cheque account', bank: 'fnb', accountLast4: '0000' },
      }),
      'bank account',
    );
    const imp = await ok(
      await a.post('/api/v1/cemetery/bank-imports', {
        headers: ORIGIN,
        multipart: {
          bankAccountId: acct.account.id,
          file: csv(
            'statement.csv',
            `Date,Description,Reference,Amount,Balance\n${TODAY.replace(/-/g, '/')},EFT CREDIT S MTHEMBU,${graveInvoice.number},12000.00,50000.00\n`,
          ),
        },
      }),
      'bank import',
    );
    expect(imp.import.rows_new).toBe(1);
    const line = await one<{ id: string; status: string }>(
      `/rest/v1/cemetery_bank_transactions?import_id=eq.${imp.import.import_id}&select=id,status`,
    );
    const selfConfirm = await a.post(`/api/v1/cemetery/bank-transactions/${line.id}`, {
      headers: ORIGIN,
      data: {
        action: 'confirm',
        purchaserId: holderId,
        allocations: [{ invoiceId: graveInvoiceId, amount: 12000 }],
      },
    });
    expect(selfConfirm.ok()).toBe(false); // the importer may not confirm their own line
    const confirmed = await ok(
      await b.post(`/api/v1/cemetery/bank-transactions/${line.id}`, {
        headers: ORIGIN,
        data: {
          action: 'confirm',
          purchaserId: holderId,
          allocations: [{ invoiceId: graveInvoiceId, amount: 12000 }],
        },
      }),
      'confirm bank line',
    );
    const paidInvoice = await one<{ outstanding: number }>(
      `/rest/v1/cemetery_invoice_balances?invoice_id=eq.${graveInvoiceId}&select=outstanding`,
    );
    expect(Number(paidInvoice.outstanding)).toBe(0);
    const pay = await one<{ evidence_type: string; bank_transaction_id: string }>(
      `/rest/v1/cemetery_ledger_payments?id=eq.${confirmed.payment.payment_id}&select=evidence_type,bank_transaction_id`,
    );
    expect(pay).toEqual({ evidence_type: 'bank_statement_line', bank_transaction_id: line.id });
    expect(
      (
        await one<{ status: string }>(
          `/rest/v1/cemetery_bank_transactions?id=eq.${line.id}&select=status`,
        )
      ).status,
    ).toBe('matched');
    evidence.payment = {
      receipt: confirmed.payment.receipt_number,
      self_confirm_status: selfConfirm.status(),
      evidence_type: pay.evidence_type,
    };

    // ================= 4. Provisional rights document =================
    for (const kind of ['provisional_rights', 'final_rights'] as const) {
      const t = await ok(
        await a.post('/api/v1/cemetery/document-templates', {
          headers: ORIGIN,
          data: {
            kind,
            title: `${kind === 'final_rights' ? 'Final' : 'Provisional'} grant (TEST template)`,
            body: `TEST TEMPLATE - NOT ATTORNEY-APPROVED WORDING.\n${kind === 'final_rights' ? 'Final' : 'Provisional'} grant {{document_number}} of {{issue_date}}: right of interment in grave {{grave_reference}} ({{cemetery_name}}) granted to {{holder_name}}. Paid {{paid}} of {{price}}.`,
          },
        }),
        `template ${kind}`,
      );
      await ok(
        await a.post(`/api/v1/cemetery/document-templates/${t.template.id}`, {
          headers: ORIGIN,
          data: { approvalReference: 'TEST ONLY - demo approval, not attorney-approved' },
        }),
        `approve ${kind}`,
      );
    }
    await ok(
      await a.put('/api/v1/cemetery/rights-rules', {
        headers: ORIGIN,
        data: {
          finalRequiresFullPayment: true,
          finalRequiredDocuments: ['death_certificate'],
          finalRequiresBurial: false,
          confirm: true,
          rulesReference: 'TEST RULES - demo only, not client-approved',
        },
      }),
      'rights rules',
    );
    const prov = await ok(
      await a.post(`/api/v1/cemetery/sales/${saleId}/rights-documents`, {
        headers: ORIGIN,
        data: { kind: 'provisional' },
      }),
      'provisional',
    );
    expect(prov.document.number).toMatch(/^RD-/);

    // ================= 5 + 6. Death certificate (scanned, second-person verified) → final document =================
    const blocked = await a.post(`/api/v1/cemetery/sales/${saleId}/rights-documents`, {
      headers: ORIGIN,
      data: { kind: 'final' },
    });
    expect(blocked.ok()).toBe(false);
    const blockers = await (
      await a.get(`/api/v1/cemetery/sales/${saleId}/rights-documents`)
    ).json();
    expect(blockers.finalBlockers).toEqual(['No verified death certificate.']);
    const upload = await a.post('/api/v1/cemetery/documents', {
      headers: ORIGIN,
      multipart: {
        docType: 'death_certificate',
        title: 'Death certificate (fictional test file)',
        saleId,
        file: { name: 'death-certificate-test.pdf', mimeType: 'application/pdf', buffer: PDF },
      },
    });
    const uploaded = await ok(upload, 'upload death certificate (needs local ClamAV)');
    const docId: string = uploaded.document.id;
    const scan = await sr<{ verdict?: string }[]>(
      `/rest/v1/cemetery_documents?id=eq.${docId}&select=storage_path,sha256`,
    );
    expect(scan.length).toBe(1);
    const selfVerify = await a.post(`/api/v1/cemetery/documents/${docId}/verify`, {
      headers: ORIGIN,
      data: { verified: true },
    });
    expect(selfVerify.ok()).toBe(false); // the uploader may not verify their own document
    await ok(
      await b.post(`/api/v1/cemetery/documents/${docId}/verify`, {
        headers: ORIGIN,
        data: { verified: true, note: 'Checked against the original (test)' },
      }),
      'verify',
    );
    const fin = await ok(
      await a.post(`/api/v1/cemetery/sales/${saleId}/rights-documents`, {
        headers: ORIGIN,
        data: { kind: 'final' },
      }),
      'final',
    );
    const rightsDocs = await sr<{ kind: string; status: string }[]>(
      `/rest/v1/cemetery_rights_documents?sale_id=eq.${saleId}&select=kind,status&order=issued_at`,
    );
    expect(rightsDocs.map((d) => d.kind)).toEqual(['provisional', 'final']);
    evidence.rights = {
      provisional: prov.document.number,
      final_blocked_first: blocked.status(),
      final: fin.document.number,
      self_verify_status: selfVerify.status(),
    };

    // ================= 7 + 8. Burial request → approve (fees + tasks) → reschedule → cancel =================
    await ok(
      await a.put('/api/v1/cemetery/schedule/settings', {
        headers: ORIGIN,
        data: {
          cemeteryId,
          schedulingMode: 'approval',
          slotMinutes: 60,
          minNoticeHours: 0,
          maxAdvanceDays: 90,
          autoTasks: true,
          hours: [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({
            weekday,
            opens: '07:00',
            closes: '17:00',
            capacity: 3,
          })),
        },
      }),
      'schedule settings',
    );
    // A request arriving from a customer channel (the same definer function the SMS assistant calls).
    const req = await sr<{ booking_id: string; reference: string; status: string }>(
      '/rest/v1/rpc/cemetery_create_booking',
      {
        method: 'POST',
        body: JSON.stringify({
          p_cemetery_id: cemeteryId,
          p_starts_at: `${sast(3)}T10:00:00+02:00`,
          p_deceased_name: 'Thandeka Demo-Mthembu (fictional)',
          p_contact_name: 'Sipho Demo-Mthembu',
          p_source: 'web',
          p_contact_phone: '+27820000202',
          p_site_id: a002.id,
          p_sale_id: saleId,
          p_purchaser_id: holderId,
          p_price_book_id: bookId,
          p_price_selection: { items: [{ code: 'OPENING' }, { code: 'PREP' }] },
        }),
      },
    );
    expect(req.status).toBe('requested');
    expect(
      (
        await one<{ invoice_id: string | null }>(
          `/rest/v1/cemetery_burial_bookings?id=eq.${req.booking_id}&select=invoice_id`,
        )
      ).invoice_id,
    ).toBeNull();
    const cApprove = await c.post(`/api/v1/cemetery/bookings/${req.booking_id}/actions`, {
      headers: ORIGIN,
      data: { action: 'approve' },
    });
    expect(cApprove.status()).toBe(403);
    await ok(
      await b.post(`/api/v1/cemetery/bookings/${req.booking_id}/actions`, {
        headers: ORIGIN,
        data: { action: 'approve', reason: 'Plot and documents in order (test)' },
      }),
      'approve booking',
    );
    const approved = await one<{ status: string; invoice_id: string }>(
      `/rest/v1/cemetery_burial_bookings?id=eq.${req.booking_id}&select=status,invoice_id`,
    );
    expect(approved.status).toBe('confirmed');
    const feeInvoice = await one<{ gross_total: number; number: string }>(
      `/rest/v1/cemetery_invoices?id=eq.${approved.invoice_id}&select=gross_total,number`,
    );
    expect(Number(feeInvoice.gross_total)).toBe(3300); // opening 2,500 + preparation 800
    const tasks = await sr<{ kind: string; due_at: string; status: string }[]>(
      `/rest/v1/cemetery_tasks?booking_id=eq.${req.booking_id}&select=kind,due_at,status&order=kind`,
    );
    expect(tasks.map((t) => t.kind)).toEqual(['closing', 'grave_opening', 'preparation']);
    await ok(
      await a.post(`/api/v1/cemetery/bookings/${req.booking_id}/actions`, {
        headers: ORIGIN,
        data: {
          action: 'reschedule',
          date: sast(4),
          time: '11:00',
          reason: 'Family asked for the next day (test)',
        },
      }),
      'reschedule',
    );
    const moved = await one<{ starts_at: string }>(
      `/rest/v1/cemetery_burial_bookings?id=eq.${req.booking_id}&select=starts_at`,
    );
    expect(new Date(moved.starts_at).toISOString()).toBe(
      new Date(`${sast(4)}T11:00:00+02:00`).toISOString(),
    );
    const movedTasks = await sr<{ due_at: string }[]>(
      `/rest/v1/cemetery_tasks?booking_id=eq.${req.booking_id}&kind=eq.grave_opening&select=due_at`,
    );
    expect(new Date(movedTasks[0]!.due_at).getTime()).toBe(
      new Date(`${sast(3)}T11:00:00+02:00`).getTime(),
    );
    await ok(
      await a.post(`/api/v1/cemetery/bookings/${req.booking_id}/actions`, {
        headers: ORIGIN,
        data: { action: 'cancel', reason: 'Demo cancellation (test)' },
      }),
      'cancel',
    );
    const cancelled = await one<{ status: string }>(
      `/rest/v1/cemetery_burial_bookings?id=eq.${req.booking_id}&select=status`,
    );
    expect(cancelled.status).toBe('cancelled');
    const openTasks = await sr<unknown[]>(
      `/rest/v1/cemetery_tasks?booking_id=eq.${req.booking_id}&status=eq.open&select=id`,
    );
    expect(openTasks.length).toBe(0);
    // The fee invoice stays (ledger history is immutable); staff credit it.
    await ok(
      await a.post(`/api/v1/cemetery/invoices/${approved.invoice_id}/actions`, {
        headers: ORIGIN,
        data: { action: 'credit', amount: 3300, reason: 'Burial cancelled (test)' },
      }),
      'credit fees',
    );
    const feeBalance = await one<{ outstanding: number }>(
      `/rest/v1/cemetery_invoice_balances?invoice_id=eq.${approved.invoice_id}&select=outstanding`,
    );
    expect(Number(feeBalance.outstanding)).toBe(0);
    evidence.burial = {
      booking: req.reference,
      fee_invoice: feeInvoice.number,
      fees: 3300,
      tasks: tasks.length,
      rescheduled_to: moved.starts_at,
      final_status: cancelled.status,
      accountant_approve_status: cApprove.status(),
    };

    // ================= 9. Maintenance billing and reminders =================
    const created = await ok(
      await a.post('/api/v1/cemetery/maintenance-plans', {
        headers: ORIGIN,
        data: {
          purchaserId: holderId,
          saleId,
          description: 'Grave maintenance (demo)',
          amount: 300,
          frequency: 'monthly',
          startDate: FIRST_OF_MONTH,
        },
      }),
      'maintenance plan',
    );
    // Since migration 205 a new plan is pending until a manager confirms who pays; only then is it billed.
    const payerConfirmed = await ok(
      await a.post('/api/v1/cemetery/maintenance-plans/confirm', {
        headers: ORIGIN,
        data: { planIds: [created.plan.id], note: 'Payer confirmed (demo)' },
      }),
      'confirm maintenance payer',
    );
    expect(payerConfirmed.result).toEqual({ confirmed: 1, skipped: 0 });
    const run1 = await ok(
      await a.post('/api/v1/cemetery/maintenance-plans/run', {
        headers: ORIGIN,
        data: { period: FIRST_OF_MONTH },
      }),
      'billing run',
    );
    const run2 = await ok(
      await a.post('/api/v1/cemetery/maintenance-plans/run', {
        headers: ORIGIN,
        data: { period: FIRST_OF_MONTH },
      }),
      'billing rerun',
    );
    expect(run1.invoicesCreated).toBe(1);
    expect(run2.invoicesCreated).toBe(0);
    const maintInvoice = await one<{ id: string; number: string }>(
      `/rest/v1/cemetery_invoices?purchaser_id=eq.${holderId}&source=eq.maintenance&select=id,number`,
    );
    await ok(
      await a.post(`/api/v1/cemetery/purchasers/${holderId}/consents`, {
        headers: ORIGIN,
        data: {
          channel: 'sms',
          purpose: 'reminders',
          granted: true,
          source: 'paper_form',
          evidence: 'Signed consent form (fictional)',
        },
      }),
      'consent',
    );
    const reminder = await ok(
      await a.post('/api/v1/cemetery/messages', {
        headers: ORIGIN,
        data: {
          purchaserId: holderId,
          channel: 'sms',
          body: `Reminder (test): maintenance invoice ${maintInvoice.number} for R300 is due.`,
          purpose: 'reminders',
        },
      }),
      'reminder',
    );
    expect(reminder.message.status).toBe('queued');
    const grace = await one<{ id: string }>(
      `/rest/v1/cemetery_purchasers?org_id=eq.${orgId}&full_name=eq.Grace%20Demo-Ndlovu&select=id`,
    );
    const noConsent = await ok(
      await a.post('/api/v1/cemetery/messages', {
        headers: ORIGIN,
        data: {
          purchaserId: grace.id,
          channel: 'sms',
          body: 'Reminder (test): maintenance is due.',
          purpose: 'reminders',
        },
      }),
      'reminder without consent',
    );
    expect(noConsent.message.status).toBe('blocked');
    evidence.maintenance = {
      invoice: maintInvoice.number,
      first_run: run1.invoicesCreated,
      repeat_run: run2.invoicesCreated,
      reminder: reminder.message.status,
      reminder_without_consent: noConsent.message.status,
    };

    // ================= 10. Locate a grave on the map =================
    await ok(
      await a.put(`/api/v1/cemetery/cemeteries/${cemeteryId}/map`, {
        headers: ORIGIN,
        data: {
          centerLat: -28.16,
          centerLng: 30.23,
          radiusM: 500,
          entranceLat: -28.161,
          entranceLng: 30.229,
        },
      }),
      'map settings',
    );
    await ok(
      await a.put(`/api/v1/cemetery/sites/${a002.id}/location`, {
        headers: ORIGIN,
        data: { latitude: -28.16012, longitude: 30.23034, source: 'survey', accuracyM: 0.05 },
      }),
      'grave location',
    );
    const wrong = await a.put(`/api/v1/cemetery/sites/${a002.id}/location`, {
      headers: ORIGIN,
      data: { latitude: 30.23034, longitude: -28.16012, source: 'phone' },
    });
    expect(wrong.status()).toBe(400); // swapped coordinates fall outside the radius
    await page.goto(`/cemetery/sites/${a002.id}`);
    await slowExpect(page.getByRole('heading', { name: 'A-002' })).toBeVisible();
    await expect(page.locator('a[href*="google.com/maps"]').first()).toBeVisible();
    await shot(page, '10-grave-with-directions');
    await page.goto('/cemetery/map');
    await slowExpect(page.getByRole('heading', { name: /map/i }).first()).toBeVisible();
    await shot(page, '10-cemetery-map');

    // ================= 11. Simulated SMS conversation and staff handover =================
    await ok(
      await a.put('/api/v1/cemetery/messaging/settings', {
        headers: ORIGIN,
        data: {
          smsProvider: 'mock',
          whatsappProvider: 'mock',
          quietHoursStart: '21:00',
          quietHoursEnd: '07:00',
          assistantEnabled: true,
        },
      }),
      'messaging settings',
    );
    const inbound = async (body: string, messageId: string) => {
      const raw = JSON.stringify({ orgId, from: '082 000 0202', body, messageId });
      const res = await a.post('/api/v1/webhooks/cemetery/sms', {
        headers: {
          'Content-Type': 'application/json',
          'x-cemetery-signature': createHmac('sha256', SMS_SECRET).update(raw).digest('hex'),
        },
        data: raw,
      });
      return ok(res, `inbound ${messageId}`);
    };
    const forged = await a.post('/api/v1/webhooks/cemetery/sms', {
      headers: { 'Content-Type': 'application/json', 'x-cemetery-signature': '0'.repeat(64) },
      data: JSON.stringify({
        orgId,
        from: '0820000202',
        body: 'forged',
        messageId: `forged-${orgId}`,
      }),
    });
    expect(forged.status()).toBe(401);
    // No staff-approved answer for opening hours exists (migration 212), so the assistant does not compose one: it hands
    // the conversation to a person. Everything after that goes to staff only.
    const first = await inbound('Hello, what are your opening hours?', `demo-sms-1-${orgId}`);
    expect(first.action).toBe('reply');
    const second = await inbound('STAFF', `demo-sms-2-${orgId}`);
    expect(second.action).toBe('staff');
    const convo = await one<{ id: string; state: string; purchaser_id: string }>(
      `/rest/v1/cemetery_conversations?org_id=eq.${orgId}&channel=eq.sms&select=id,state,purchaser_id`,
    );
    expect(convo.state).toBe('handover');
    expect(convo.purchaser_id).toBe(holderId);
    // Once handed over, further messages go to staff only: no assistant reply is queued.
    const third = await inbound(
      'My mother passed away last night, please call me.',
      `demo-sms-3-${orgId}`,
    );
    expect(third.action).toBe('staff');
    await ok(
      await b.patch(`/api/v1/cemetery/conversations/${convo.id}`, {
        headers: ORIGIN,
        data: { assignedTo: managerUser.id },
      }),
      'assign',
    );
    await ok(
      await b.post('/api/v1/cemetery/messages', {
        headers: ORIGIN,
        data: {
          conversationId: convo.id,
          body: 'Hello Sipho, this is the cemetery office (test message). How can we help?',
        },
      }),
      'staff reply',
    );
    const outbox = await ok(
      await a.post('/api/v1/system/cemetery-outbox', {
        headers: { Authorization: `Bearer ${CRON}` },
      }),
      'outbox',
    );
    expect(outbox.result.sent).toBeGreaterThanOrEqual(2);
    const sent = await sr<{ sender: string; provider: string; status: string }[]>(
      `/rest/v1/cemetery_messages?conversation_id=eq.${convo.id}&direction=eq.outbound&select=sender,provider,status`,
    );
    expect(sent.every((m) => m.provider === 'mock')).toBe(true);
    expect(sent.some((m) => m.sender === 'staff' && m.status === 'sent')).toBe(true);
    await page.goto('/cemetery/messages');
    await slowExpect(page.getByText('Sipho Demo-Mthembu').first()).toBeVisible();
    await shot(page, '11-messages-handover');
    evidence.messaging = {
      first_action: first.action,
      second_action: second.action,
      after_handover_action: third.action,
      forged_status: forged.status(),
      outbox: outbox.result,
      outbound: sent,
    };

    // ================= Public website form and holder portal (mock payment) =================
    await ok(
      await a.put('/api/v1/cemetery/public-settings', {
        headers: ORIGIN,
        data: {
          enabled: true,
          publishPrices: true,
          publishAvailability: true,
          acceptEnquiries: true,
          acceptReservationRequests: true,
          publishedCemeteryIds: [cemeteryId],
          publishedPackageCodes: ['STD'],
          enquiryConsentText:
            'TEST WORDING (not client-approved): I agree that the cemetery may contact me about this enquiry.',
          allowedOrigins: ['https://www.example.co.za'],
          portalEnabled: true,
          portalShowBurials: false,
          mockPaymentsEnabled: true,
        },
      }),
      'public settings',
    );
    const key = (
      await one<{ public_key: string }>(
        `/rest/v1/cemetery_public_settings?org_id=eq.${orgId}&select=public_key`,
      )
    ).public_key;
    const catalogue = await (await a.get(`/api/v1/public/cemetery/catalogue?key=${key}`)).json();
    expect(catalogue.cemeteries[0].packages[0].total).toBe(14500);
    expect(JSON.stringify(catalogue)).not.toContain('Sipho');
    const evilOrigin = await a.post('/api/v1/public/cemetery/enquiries', {
      headers: { Origin: 'https://evil.example' },
      data: {
        key,
        kind: 'enquiry',
        fullName: 'Xavier Spoofed',
        email: 'x@example.test',
        consent: true,
        consentText: catalogue.consent_text,
      },
    });
    expect(evilOrigin.status()).toBe(403);
    await page.goto(`/c/${key}`);
    await slowExpect(
      page.getByRole('paragraph').filter({ hasText: 'Standard burial' }),
    ).toBeVisible();
    await page.getByLabel('Your name').fill('Lerato Visitor (fictional)');
    await page.getByLabel('Phone number').fill('083 000 0303');
    await page.getByLabel('Message (optional)').fill('Do you have double graves in Section B?');
    await page.getByRole('checkbox').check();
    await page.waitForTimeout(3000); // a person takes longer than the minimum fill time
    await shot(page, 'web-enquiry-form');
    await page.getByRole('button', { name: 'Send' }).click();
    await slowExpect(page.getByText(/We have received your enquiry/)).toBeVisible();
    const enquiry = await one<{ reference: string; source: string; status: string }>(
      `/rest/v1/cemetery_public_enquiries?org_id=eq.${orgId}&select=reference,source,status`,
    );
    expect(enquiry).toMatchObject({ source: 'hosted_form', status: 'new' });

    await page.goto(`/c/${key}/portal`);
    await page.getByLabel(/Phone number or e-mail/).fill('082 000 0202');
    await page.getByLabel(/Reference of a grave/).fill('A-002');
    await page.getByRole('button', { name: 'Send me a code' }).click();
    const codeText = await slowExpect(page.getByText(/Your code is/))
      .toBeVisible()
      .then(() => page.getByText(/Your code is/).innerText());
    const code = codeText.match(/\d{6}/)![0];
    await page.getByLabel('6-digit code').fill(code);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await slowExpect(page.getByRole('heading', { name: 'Sipho Demo-Mthembu' })).toBeVisible();
    await expect(page.getByText('A-002').first()).toBeVisible();
    await expect(page.getByText('A-001')).toHaveCount(0); // someone else's grave
    const ledgerBefore = (
      await sr<unknown[]>(`/rest/v1/cemetery_ledger_payments?purchaser_id=eq.${holderId}&select=id`)
    ).length;
    await page.getByRole('button', { name: 'Simulate a successful payment' }).first().click();
    await slowExpect(page.getByText(/TEST PAYMENT ONLY/)).toBeVisible();
    await shot(page, 'portal-test-payment');
    const ledgerAfter = (
      await sr<unknown[]>(`/rest/v1/cemetery_ledger_payments?purchaser_id=eq.${holderId}&select=id`)
    ).length;
    expect(ledgerAfter).toBe(ledgerBefore);
    const maintBalance = await one<{ outstanding: number }>(
      `/rest/v1/cemetery_invoice_balances?invoice_id=eq.${maintInvoice.id}&select=outstanding`,
    );
    expect(Number(maintBalance.outstanding)).toBe(300);
    const mock = await one<{ is_mock: boolean; outcome: string }>(
      `/rest/v1/cemetery_portal_mock_payments?purchaser_id=eq.${holderId}&select=is_mock,outcome`,
    );
    expect(mock).toEqual({ is_mock: true, outcome: 'mock_succeeded' });
    await page.getByRole('button', { name: 'Sign out' }).click();
    await slowExpect(page.getByRole('button', { name: 'Send me a code' })).toBeVisible();
    evidence.public = {
      enquiry: enquiry.reference,
      catalogue_package_total: 14500,
      evil_origin_status: evilOrigin.status(),
      portal_mock_payment: mock,
      ledger_unchanged: ledgerBefore === ledgerAfter,
    };

    // ================= Staff UI: dashboard and linked records =================
    await page.goto('/cemetery/operations');
    await slowExpect(page.getByRole('heading', { name: 'Cemetery operations' })).toBeVisible();
    await expect(page.getByText('Website enquiries')).toBeVisible();
    await shot(page, 'ops-dashboard');
    await page.goto(`/cemetery/finance/invoices/${graveInvoiceId}`);
    await slowExpect(page.getByRole('link', { name: /Sale GS-/ })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Grave A-002' })).toBeVisible();
    await page.goto(`/cemetery/sales/${saleId}`);
    await slowExpect(
      page.getByRole('link', { name: `Invoice ${graveInvoice.number}` }),
    ).toBeVisible();
    await expect(page.getByRole('link', { name: `Burial booking ${req.reference}` })).toBeVisible();
    await page.goto(`/cemetery/purchasers/${holderId}`);
    await slowExpect(
      page.getByRole('link', { name: `Invoice ${maintInvoice.number}` }),
    ).toBeVisible();
    await expect(page.getByText('Death certificate (fictional test file)')).toBeVisible();
    await page.goto('/cemetery/documents');
    await slowExpect(page.getByRole('link', { name: fin.document.number })).toBeVisible();
    await page.goto('/cemetery/website');
    await slowExpect(page.getByText('Lerato Visitor (fictional)')).toBeVisible();
    await shot(page, 'website-enquiries');

    // ================= Audit trail (PII-free) =================
    const audit = await sr<{ entity_type: string; before: unknown; after: unknown }[]>(
      `/rest/v1/audit_events?org_id=eq.${orgId}&select=entity_type,before,after&limit=5000`,
    );
    const byType: Record<string, number> = {};
    for (const e of audit) byType[e.entity_type] = (byType[e.entity_type] ?? 0) + 1;
    for (const t of [
      'cemetery_sites',
      'cemetery_public_enquiries',
      'cemetery_portal_sessions',
      'cemetery_portal_mock_payments',
    ]) {
      expect(byType[t], `audit rows for ${t}`).toBeGreaterThan(0);
    }
    const auditText = JSON.stringify(audit.map((e) => [e.before, e.after]));
    for (const pii of [
      '+27820000202',
      'sipho.demo@example.test',
      '+27830000303',
      'Lerato Visitor',
    ]) {
      expect(auditText, `audit must not contain ${pii}`).not.toContain(pii);
    }
    evidence.audit_rows_by_entity = byType;

    shared.layoutPages = [
      '/cemetery/operations',
      `/cemetery/sales/${saleId}`,
      `/cemetery/purchasers/${holderId}`,
      `/cemetery/finance/invoices/${graveInvoiceId}`,
      '/cemetery/calendar',
      '/cemetery/website',
      `/c/${key}`,
      `/c/${key}/portal`,
    ];
    shared.principal = principal;
    evidence.users = {
      principal: principal.email.replace(/@.*/, '@…'),
      second_manager: 'created',
      accountant: 'created',
    };
    fs.writeFileSync(path.join(OUT, 'evidence.json'), JSON.stringify(evidence, null, 2));
    await b.dispose();
    await c.dispose();
  });
  test('phone and tablet layouts of the demo records do not scroll sideways', async ({ page }) => {
    test.setTimeout(1_800_000);
    if (!shared.principal) {
      // Run on its own (-g layouts): reuse the newest demo records already in the local database.
      const holder = await one<{ id: string; org_id: string }>(
        '/rest/v1/cemetery_purchasers?full_name=eq.Sipho%20Demo-Mthembu&select=id,org_id&order=created_at.desc&limit=1',
      );
      test.skip(!holder, 'needs the records created by the demo test');
      const sale = await one<{ id: string }>(
        `/rest/v1/cemetery_sales?holder_purchaser_id=eq.${holder.id}&select=id&limit=1`,
      );
      const inv = await one<{ id: string }>(
        `/rest/v1/cemetery_invoices?sale_id=eq.${sale.id}&source=eq.quote&select=id&limit=1`,
      );
      const key = (
        await one<{ public_key: string }>(
          `/rest/v1/cemetery_public_settings?org_id=eq.${holder.org_id}&select=public_key`,
        )
      ).public_key;
      const member = await one<{ user_id: string }>(
        `/rest/v1/organization_members?org_id=eq.${holder.org_id}&role=eq.principal&select=user_id`,
      );
      const user = await sr<{ email: string }>(`/auth/v1/admin/users/${member.user_id}`);
      shared.principal = { id: member.user_id, email: user.email, password: 'TestPassw0rd!23' };
      shared.layoutPages = [
        '/cemetery/operations',
        `/cemetery/sales/${sale.id}`,
        `/cemetery/purchasers/${holder.id}`,
        `/cemetery/finance/invoices/${inv.id}`,
        '/cemetery/calendar',
        '/cemetery/website',
        `/c/${key}`,
        `/c/${key}/portal`,
      ];
    }
    await signIn(page.request, shared.principal!.email, shared.principal!.password);
    // ================= Phone and tablet layouts =================
    const layoutPages = shared.layoutPages;
    const layout: Record<string, Record<string, number>> = {};
    for (const [label, size] of [
      ['phone', { width: 390, height: 844 }],
      ['tablet', { width: 820, height: 1180 }],
    ] as const) {
      await page.setViewportSize(size);
      for (const url of layoutPages) {
        await page.goto(url);
        // Not 'networkidle': the dev server keeps a live connection open, so it never settles.
        await page.waitForLoadState('load');
        await slowExpect(page.locator('h1').first()).toBeVisible();
        const overflow = await page.evaluate(
          () => document.documentElement.scrollWidth - window.innerWidth,
        );
        (layout[url] ??= {})[label] = overflow;
        expect(
          overflow,
          `${url} scrolls sideways on a ${label} (${overflow}px)`,
        ).toBeLessThanOrEqual(1);
      }
      await page.goto('/cemetery/operations');
      await shot(page, `layout-${label}-operations`);
    }
    const file = path.join(OUT, 'evidence.json');
    const saved = (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf-8')) : {}) as Record<
      string,
      unknown
    >;
    saved.layout_horizontal_overflow_px = layout;
    fs.writeFileSync(file, JSON.stringify(saved, null, 2));
  });
});
