import { NextResponse, type NextRequest } from 'next/server';
import PDFDocument from 'pdfkit';
import { parseJson, jsonError } from '@/lib/smartUtility/http';
import { requireCemeteryApi, cemeteryNotFound, UUID } from '@/lib/cemetery/http';
import { cemeteryDbError } from '@/lib/cemetery/errors';
import { revokeSchema } from '@/lib/cemetery/documents';

type RouteParams = { params: Promise<{ id: string }> };

function renderPdf(input: {
  heading: string;
  number: string;
  organisation: string;
  body: string;
  issuedAt: string;
  status: string;
}): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4',
      margin: 56,
      info: { Title: `${input.heading} ${input.number}` },
    });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    doc.fontSize(11).fillColor('#555').text(input.organisation, { align: 'left' });
    doc.moveDown(1.5);
    doc.fontSize(18).fillColor('#000').text(input.heading, { align: 'center' });
    doc.fontSize(11).text(input.number, { align: 'center' });
    doc.moveDown(2);
    doc.fontSize(11).text(input.body, { align: 'left', lineGap: 4 });
    doc.moveDown(3);
    doc.fontSize(9).fillColor('#555').text(`Issued ${input.issuedAt}`);
    if (input.status !== 'issued') {
      doc
        .moveDown(0.5)
        .fontSize(12)
        .fillColor('#b00020')
        .text(input.status === 'revoked' ? 'REVOKED' : 'SUPERSEDED');
    }
    doc.end();
  });
}

/** GET /api/v1/cemetery/rights-documents/:id — the issued document as a PDF (accountant+), rendered from the wording
 * and snapshot frozen at issue time. */
export async function GET(_request: NextRequest, { params }: RouteParams) {
  const { id } = await params;
  if (!UUID.test(id)) return cemeteryNotFound('Document');
  const auth = await requireCemeteryApi('read');
  if ('response' in auth) return auth.response;
  const { data: d } = await auth.supabase
    .from('cemetery_rights_documents')
    .select(
      'number, kind, snapshot, rendered_body, status, issued_at, cemetery_document_templates(title)',
    )
    .eq('id', id)
    .maybeSingle();
  if (!d) return cemeteryNotFound('Document');
  const snapshot = d.snapshot as Record<string, string>;
  const template = d.cemetery_document_templates as unknown as { title: string } | null;
  try {
    const pdf = await renderPdf({
      heading:
        template?.title ??
        (d.kind === 'final' ? 'Grant of burial rights' : 'Provisional grant of burial rights'),
      number: d.number,
      organisation: snapshot.organisation_name ?? '',
      body: d.rendered_body,
      issuedAt: String(d.issued_at).slice(0, 10),
      status: d.status,
    });
    return new NextResponse(new Uint8Array(pdf), {
      status: 200,
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `inline; filename="${d.number}.pdf"`,
        'Cache-Control': 'private, no-store',
      },
    });
  } catch {
    return jsonError(500, 'pdf_failed', 'Could not produce the PDF.');
  }
}

/** POST /api/v1/cemetery/rights-documents/:id — revoke an issued document with a reason (manager+). */
export async function POST(request: NextRequest, { params }: RouteParams) {
  const { id } = await params;
  if (!UUID.test(id)) return cemeteryNotFound('Document');
  const auth = await requireCemeteryApi('manage');
  if ('response' in auth) return auth.response;
  const parsed = await parseJson(request, revokeSchema);
  if ('response' in parsed) return parsed.response;
  const { error } = await auth.supabase.rpc('cemetery_revoke_rights_document', {
    p_document_id: id,
    p_reason: parsed.data.reason,
  });
  if (error) return cemeteryDbError(error, 'Could not revoke the document.', 'rights.revoke');
  return NextResponse.json({ revoked: true });
}
