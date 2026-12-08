import { z } from 'zod';
import type { SupabaseClient } from '@supabase/supabase-js';

// Pricing catalogue (migration 191): request schemas and read helpers shared by the /api/v1/cemetery/pricing routes
// and the /cemetery/pricing pages. Every rule (draft-only edits, activation checks, quote arithmetic) is enforced in
// the database; these schemas only give early, field-level answers.

export const PRICE_CATEGORIES = [
  'grave',
  'opening',
  'preparation',
  'burial_service',
  'maintenance',
  'product',
  'administration',
  'other',
] as const;
export const TAX_TREATMENTS = ['standard', 'zero_rated', 'exempt'] as const;

export const PRICE_CATEGORY_LABEL: Record<(typeof PRICE_CATEGORIES)[number], string> = {
  grave: 'Grave / rights',
  opening: 'Grave opening',
  preparation: 'Area preparation',
  burial_service: 'Burial service',
  maintenance: 'Maintenance',
  product: 'Product',
  administration: 'Administration',
  other: 'Other',
};

const code = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9][A-Z0-9_-]{0,29}$/, 'Use up to 30 capital letters, digits, _ or -');
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date (YYYY-MM-DD)');
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .nullable()
    .transform((v) => (v ? v : null));

export const pricingSettingsSchema = z.object({
  vatRegistered: z.boolean(),
  vatRate: z.number().min(0).max(100),
  pricesIncludeVat: z.boolean(),
});

export const priceBookCreateSchema = z.object({
  cemeteryId: z.guid(),
  name: z.string().trim().min(1).max(120),
  validFrom: isoDate,
  notes: optionalText(2000),
});

export const priceBookUpdateSchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    validFrom: isoDate.optional(),
    validTo: isoDate.nullable().optional(),
    notes: optionalText(2000),
  })
  .refine((d) => Object.keys(d).length > 0, 'Nothing to change');

export const priceBookActionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('activate') }),
  z.object({ action: z.literal('retire') }),
  z.object({ action: z.literal('withdraw') }),
  z.object({
    action: z.literal('copy'),
    name: z.string().trim().min(1).max(120),
    validFrom: isoDate,
  }),
]);

export const priceItemSchema = z
  .object({
    code,
    name: z.string().trim().min(1).max(160),
    description: optionalText(1000),
    category: z.enum(PRICE_CATEGORIES),
    basis: z.enum(['fixed', 'percent']),
    amount: z.number().min(0).max(100_000_000).nullable().optional(),
    percent: z.number().gt(0).max(100).nullable().optional(),
    percentOf: z.array(code).max(20).nullable().optional(),
    isDiscount: z.boolean().default(false),
    taxTreatment: z.enum(TAX_TREATMENTS).default('standard'),
    unitLabel: optionalText(40),
    sortOrder: z.number().int().min(0).max(100_000).default(0),
  })
  .superRefine((d, ctx) => {
    if (d.basis === 'fixed' && (d.amount === null || d.amount === undefined))
      ctx.addIssue({ code: 'custom', path: ['amount'], message: 'Enter the amount' });
    if (d.basis === 'percent') {
      if (!d.percent)
        ctx.addIssue({ code: 'custom', path: ['percent'], message: 'Enter the percentage' });
      if (!d.percentOf?.length)
        ctx.addIssue({
          code: 'custom',
          path: ['percentOf'],
          message: 'Choose the items the percentage is taken from',
        });
    }
  });

export type PriceItemInput = z.infer<typeof priceItemSchema>;

export function priceItemRow(d: PriceItemInput) {
  const fixed = d.basis === 'fixed';
  return {
    code: d.code,
    name: d.name,
    description: d.description,
    category: d.category,
    basis: d.basis,
    amount: fixed ? d.amount : null,
    percent: fixed ? null : d.percent,
    percent_of: fixed ? null : d.percentOf,
    is_discount: d.isDiscount,
    tax_treatment: d.taxTreatment,
    unit_label: d.unitLabel,
    sort_order: d.sortOrder,
  };
}

export const packageSchema = z.object({
  code,
  name: z.string().trim().min(1).max(160),
  description: optionalText(2000),
  sortOrder: z.number().int().min(0).max(100_000).default(0),
  lines: z
    .array(
      z.object({
        itemCode: code,
        quantity: z.number().gt(0).max(10_000).default(1),
        optional: z.boolean().default(false),
      }),
    )
    .min(1, 'Add at least one item')
    .max(100)
    .refine(
      (l) => new Set(l.map((x) => x.itemCode)).size === l.length,
      'An item can appear once per package',
    ),
});

export const quoteSchema = z
  .object({
    items: z
      .array(z.object({ code, quantity: z.number().gt(0).max(10_000).default(1) }))
      .max(100)
      .default([]),
    packages: z
      .array(z.object({ code, optional: z.array(code).max(100).default([]) }))
      .max(20)
      .default([]),
  })
  .refine((d) => d.items.length + d.packages.length > 0, 'Choose at least one item or package');

export interface PriceBookSummary {
  id: string;
  cemetery_id: string;
  name: string;
  status: 'draft' | 'active' | 'retired';
  valid_from: string;
  valid_to: string | null;
  activated_at: string | null;
  vat_registered: boolean | null;
  vat_rate: number | null;
  prices_include_vat: boolean | null;
}

export interface PriceItemRow {
  id: string;
  code: string;
  name: string;
  description: string | null;
  category: (typeof PRICE_CATEGORIES)[number];
  basis: 'fixed' | 'percent';
  amount: number | null;
  percent: number | null;
  percent_of: string[] | null;
  is_discount: boolean;
  tax_treatment: (typeof TAX_TREATMENTS)[number];
  unit_label: string | null;
  sort_order: number;
}

export interface PackageRow {
  id: string;
  code: string;
  name: string;
  description: string | null;
  lines: {
    id: string;
    item_code: string;
    item_name: string;
    quantity: number;
    is_optional: boolean;
  }[];
}

const BOOK_COLUMNS =
  'id, cemetery_id, name, status, valid_from, valid_to, activated_at, vat_registered, vat_rate, prices_include_vat';

export async function loadPriceBooks(supabase: SupabaseClient, cemeteryId?: string) {
  let q = supabase
    .from('cemetery_price_books')
    .select(BOOK_COLUMNS)
    .order('valid_from', { ascending: false });
  if (cemeteryId) q = q.eq('cemetery_id', cemeteryId);
  const { data, error } = await q;
  if (error) throw new Error(`price books: ${error.message}`);
  return (data ?? []) as PriceBookSummary[];
}

export async function loadPriceBook(supabase: SupabaseClient, id: string) {
  const { data: book, error } = await supabase
    .from('cemetery_price_books')
    .select(`${BOOK_COLUMNS}, notes`)
    .eq('id', id)
    .maybeSingle();
  if (error) throw new Error(`price book: ${error.message}`);
  if (!book) return null;
  const [{ data: items, error: iErr }, { data: packages, error: pErr }] = await Promise.all([
    supabase
      .from('cemetery_price_items')
      .select(
        'id, code, name, description, category, basis, amount, percent, percent_of, is_discount, tax_treatment, unit_label, sort_order',
      )
      .eq('price_book_id', id)
      .order('sort_order')
      .order('code'),
    supabase
      .from('cemetery_packages')
      .select(
        'id, code, name, description, cemetery_package_items(id, quantity, is_optional, cemetery_price_items(code, name))',
      )
      .eq('price_book_id', id)
      .order('sort_order')
      .order('code'),
  ]);
  if (iErr) throw new Error(`price items: ${iErr.message}`);
  if (pErr) throw new Error(`packages: ${pErr.message}`);
  type RawPackage = {
    id: string;
    code: string;
    name: string;
    description: string | null;
    cemetery_package_items: {
      id: string;
      quantity: number;
      is_optional: boolean;
      cemetery_price_items: { code: string; name: string } | null;
    }[];
  };
  return {
    book: book as PriceBookSummary & { notes: string | null },
    items: (items ?? []).map((i) => ({
      ...i,
      amount: i.amount === null ? null : Number(i.amount),
      percent: i.percent === null ? null : Number(i.percent),
    })) as PriceItemRow[],
    packages: ((packages ?? []) as unknown as RawPackage[]).map((p) => ({
      id: p.id,
      code: p.code,
      name: p.name,
      description: p.description,
      lines: p.cemetery_package_items
        .map((l) => ({
          id: l.id,
          item_code: l.cemetery_price_items?.code ?? '',
          item_name: l.cemetery_price_items?.name ?? '',
          quantity: Number(l.quantity),
          is_optional: l.is_optional,
        }))
        .sort((a, b) => a.item_code.localeCompare(b.item_code)),
    })) as PackageRow[],
  };
}

export async function loadPricingSettings(supabase: SupabaseClient, orgId: string) {
  const { data, error } = await supabase
    .from('cemetery_pricing_settings')
    .select('vat_registered, vat_rate, prices_include_vat')
    .eq('org_id', orgId)
    .maybeSingle();
  if (error) throw new Error(`pricing settings: ${error.message}`);
  return {
    vatRegistered: data?.vat_registered ?? false,
    vatRate: data ? Number(data.vat_rate) : 15,
    pricesIncludeVat: data?.prices_include_vat ?? true,
    configured: Boolean(data),
  };
}
