import { NextResponse, type NextRequest } from 'next/server';
import { parseJson, jsonError } from '@/lib/smartUtility/http';
import { requireCemeteryApi, cemeteryNotFound, UUID } from '@/lib/cemetery/http';
import { cemeteryDbError } from '@/lib/cemetery/errors';
import { packageSchema } from '@/lib/cemetery/pricing';

type RouteParams = { params: Promise<{ id: string }> };

/** POST /api/v1/cemetery/pricing/books/:id/packages — create a package with its lines in a draft book (manager+).
 * If any line is refused, the package is removed again (drafts allow that), so no half-built package remains. */
export async function POST(request: NextRequest, { params }: RouteParams) {
  const { id } = await params;
  if (!UUID.test(id)) return cemeteryNotFound('Price book');
  const auth = await requireCemeteryApi('manage');
  if ('response' in auth) return auth.response;
  const parsed = await parseJson(request, packageSchema);
  if ('response' in parsed) return parsed.response;
  const d = parsed.data;
  const { supabase, ctx } = auth;

  const { data: items, error: iErr } = await supabase
    .from('cemetery_price_items')
    .select('id, code')
    .eq('price_book_id', id)
    .in(
      'code',
      d.lines.map((l) => l.itemCode),
    );
  if (iErr)
    return cemeteryDbError(iErr, 'Could not read the price book.', 'pricing.packages.items');
  const byCode = new Map((items ?? []).map((i) => [i.code as string, i.id as string]));
  const missing = d.lines.find((l) => !byCode.has(l.itemCode));
  if (missing)
    return jsonError(
      400,
      'cemetery_price_item_not_found',
      `This price book has no item ${missing.itemCode}.`,
    );

  const { data: pkg, error } = await supabase
    .from('cemetery_packages')
    .insert({
      org_id: ctx.orgId,
      price_book_id: id,
      code: d.code,
      name: d.name,
      description: d.description,
      sort_order: d.sortOrder,
    })
    .select('id')
    .single();
  if (error) {
    if (error.code === '23505')
      return jsonError(
        409,
        'duplicate_code',
        'This price book already has a package with that code.',
      );
    if (error.code === '23503') return cemeteryNotFound('Price book');
    return cemeteryDbError(error, 'Could not create the package.', 'pricing.packages.create');
  }
  const { error: lErr } = await supabase.from('cemetery_package_items').insert(
    d.lines.map((l) => ({
      org_id: ctx.orgId,
      package_id: pkg.id,
      price_item_id: byCode.get(l.itemCode),
      quantity: l.quantity,
      is_optional: l.optional,
    })),
  );
  if (lErr) {
    await supabase.from('cemetery_packages').delete().eq('id', pkg.id);
    return cemeteryDbError(lErr, 'Could not add the package lines.', 'pricing.packages.lines');
  }
  return NextResponse.json({ package: pkg }, { status: 201 });
}
