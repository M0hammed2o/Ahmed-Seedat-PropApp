'use client';

import { useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/Button';
import {
  ErrorBox,
  Field,
  inputClass,
  parseAmount,
  sendJson,
  todayIso,
} from '@/components/cemetery/formBits';
import { formatZar } from '@/lib/cemetery/terms';
import {
  PRICE_CATEGORIES,
  PRICE_CATEGORY_LABEL,
  type TAX_TREATMENTS,
  type PriceItemRow,
} from '@/lib/cemetery/pricing';

// Client forms for the pricing catalogue screens (migration 191). The database enforces every rule; these forms
// only collect input and show the database's answer.

type FieldErrors = Record<string, string[]>;

/** VAT treatment for the organisation. */
export function PricingSettingsForm({
  initial,
  canManage,
}: {
  initial: { vatRegistered: boolean; vatRate: number; pricesIncludeVat: boolean };
  canManage: boolean;
}) {
  const router = useRouter();
  const [vatRegistered, setVatRegistered] = useState(initial.vatRegistered);
  const [vatRate, setVatRate] = useState(String(initial.vatRate));
  const [pricesIncludeVat, setPricesIncludeVat] = useState(initial.pricesIncludeVat);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setSaved(false);
    const rate = parseAmount(vatRate);
    if (!Number.isFinite(rate) || rate < 0 || rate > 100)
      return setError('Enter a VAT rate from 0 to 100.');
    setBusy(true);
    const r = await sendJson('/api/v1/cemetery/pricing/settings', 'PUT', {
      vatRegistered,
      vatRate: rate,
      pricesIncludeVat,
    });
    setBusy(false);
    if (!r.ok) return setError(r.message);
    setSaved(true);
    router.refresh();
  }

  return (
    <form onSubmit={submit} className="space-y-3">
      <ErrorBox message={error} />
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={vatRegistered}
          disabled={!canManage}
          onChange={(e) => setVatRegistered(e.target.checked)}
        />
        The organisation is VAT registered
      </label>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="VAT rate (%)">
          <input
            inputMode="decimal"
            value={vatRate}
            disabled={!canManage || !vatRegistered}
            onChange={(e) => setVatRate(e.target.value)}
            className={inputClass}
          />
        </Field>
        <Field label="Catalogue prices">
          <select
            value={pricesIncludeVat ? 'incl' : 'excl'}
            disabled={!canManage || !vatRegistered}
            onChange={(e) => setPricesIncludeVat(e.target.value === 'incl')}
            className={inputClass}
          >
            <option value="incl">Include VAT</option>
            <option value="excl">Exclude VAT (added on top)</option>
          </select>
        </Field>
      </div>
      <p className="text-[11px] text-muted-foreground">
        Active price books keep the VAT treatment they were activated with. Changes here apply to
        drafts and to books activated later.
      </p>
      {canManage ? (
        <div className="flex items-center gap-3">
          <Button type="submit" size="sm" disabled={busy}>
            {busy ? 'Saving…' : 'Save VAT settings'}
          </Button>
          {saved ? <span className="text-xs text-muted-foreground">Saved.</span> : null}
        </div>
      ) : null}
    </form>
  );
}

/** Create a draft price book for a cemetery. */
export function NewPriceBookForm({ cemeteries }: { cemeteries: { id: string; name: string }[] }) {
  const router = useRouter();
  const [cemeteryId, setCemeteryId] = useState(cemeteries[0]?.id ?? '');
  const [name, setName] = useState('');
  const [validFrom, setValidFrom] = useState(todayIso());
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setFieldErrors({});
    setBusy(true);
    const r = await sendJson<{ book: { id: string } }>('/api/v1/cemetery/pricing/books', 'POST', {
      cemeteryId,
      name,
      validFrom,
    });
    setBusy(false);
    if (!r.ok || !r.data) {
      setError(r.message);
      setFieldErrors(r.fieldErrors);
      return;
    }
    router.push(`/cemetery/pricing/${r.data.book.id}`);
  }

  return (
    <form onSubmit={submit} className="space-y-3">
      <ErrorBox message={error} />
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="Cemetery" error={fieldErrors.cemeteryId}>
          <select
            value={cemeteryId}
            onChange={(e) => setCemeteryId(e.target.value)}
            className={inputClass}
          >
            {cemeteries.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Name" error={fieldErrors.name} hint="For example: 2027 prices">
          <input
            required
            value={name}
            onChange={(e) => setName(e.target.value)}
            className={inputClass}
          />
        </Field>
        <Field label="Prices apply from" error={fieldErrors.validFrom}>
          <input
            type="date"
            required
            value={validFrom}
            onChange={(e) => setValidFrom(e.target.value)}
            className={inputClass}
          />
        </Field>
      </div>
      <Button type="submit" size="sm" disabled={busy || !cemeteryId}>
        {busy ? 'Creating…' : 'Create draft price book'}
      </Button>
    </form>
  );
}

/** Lifecycle buttons for one book: activate / withdraw / close / retire / copy. */
export function PriceBookActions({
  bookId,
  status,
  validFrom,
  validTo,
}: {
  bookId: string;
  status: 'draft' | 'active' | 'retired';
  validFrom: string;
  validTo: string | null;
}) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copyName, setCopyName] = useState('');
  const [copyFrom, setCopyFrom] = useState(todayIso());
  const [closeOn, setCloseOn] = useState(validTo ?? '');
  const today = todayIso();

  async function act(body: Record<string, unknown>, confirmText?: string) {
    if (confirmText && !window.confirm(confirmText)) return;
    setError(null);
    setBusy(true);
    const r = await sendJson<{ book?: { id: string } }>(
      `/api/v1/cemetery/pricing/books/${bookId}/actions`,
      'POST',
      body,
    );
    setBusy(false);
    if (!r.ok) return setError(r.message);
    if (body.action === 'copy' && r.data?.book) router.push(`/cemetery/pricing/${r.data.book.id}`);
    else router.refresh();
  }

  async function close(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    const r = await sendJson(`/api/v1/cemetery/pricing/books/${bookId}`, 'PATCH', {
      validTo: closeOn,
    });
    setBusy(false);
    if (!r.ok) return setError(r.message);
    router.refresh();
  }

  return (
    <div className="space-y-3">
      <ErrorBox message={error} />
      <div className="flex flex-wrap gap-2">
        {status === 'draft' ? (
          <Button
            size="sm"
            disabled={busy}
            onClick={() =>
              act(
                { action: 'activate' },
                'Activate this price book? Its items and packages are then frozen and it cannot start before today.',
              )
            }
          >
            Activate
          </Button>
        ) : null}
        {status === 'active' && validFrom > today ? (
          <Button
            size="sm"
            variant="secondary"
            disabled={busy}
            onClick={() => act({ action: 'withdraw' })}
          >
            Withdraw to draft
          </Button>
        ) : null}
        {status === 'active' && validFrom <= today ? (
          <Button
            size="sm"
            variant="destructive"
            disabled={busy}
            onClick={() =>
              act(
                { action: 'retire' },
                'Retire this price book? It ends today and cannot be used again.',
              )
            }
          >
            Retire (ends today)
          </Button>
        ) : null}
      </div>
      {status === 'active' ? (
        <form onSubmit={close} className="flex flex-wrap items-end gap-2">
          <Field label="Close on (last day prices apply)">
            <input
              type="date"
              required
              min={today}
              max={validTo ?? undefined}
              value={closeOn}
              onChange={(e) => setCloseOn(e.target.value)}
              className={inputClass}
            />
          </Field>
          <Button type="submit" size="sm" variant="secondary" disabled={busy}>
            Set end date
          </Button>
        </form>
      ) : null}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          act({ action: 'copy', name: copyName, validFrom: copyFrom });
        }}
        className="flex flex-wrap items-end gap-2"
      >
        <Field label="Copy into a new draft named">
          <input
            required
            value={copyName}
            onChange={(e) => setCopyName(e.target.value)}
            className={inputClass}
          />
        </Field>
        <Field label="applying from">
          <input
            type="date"
            required
            value={copyFrom}
            onChange={(e) => setCopyFrom(e.target.value)}
            className={inputClass}
          />
        </Field>
        <Button type="submit" size="sm" variant="secondary" disabled={busy}>
          Copy
        </Button>
      </form>
    </div>
  );
}

/** Add an item to a draft book. */
export function PriceItemForm({ bookId, items }: { bookId: string; items: PriceItemRow[] }) {
  const router = useRouter();
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [category, setCategory] = useState<(typeof PRICE_CATEGORIES)[number]>('grave');
  const [basis, setBasis] = useState<'fixed' | 'percent'>('fixed');
  const [amount, setAmount] = useState('');
  const [percent, setPercent] = useState('');
  const [percentOf, setPercentOf] = useState<string[]>([]);
  const [isDiscount, setIsDiscount] = useState(false);
  const [taxTreatment, setTaxTreatment] = useState<(typeof TAX_TREATMENTS)[number]>('standard');
  const [unitLabel, setUnitLabel] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [busy, setBusy] = useState(false);
  const fixedItems = items.filter((i) => i.basis === 'fixed');

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setFieldErrors({});
    setBusy(true);
    const r = await sendJson(`/api/v1/cemetery/pricing/books/${bookId}/items`, 'POST', {
      code,
      name,
      category,
      basis,
      amount: basis === 'fixed' ? parseAmount(amount) : null,
      percent: basis === 'percent' ? parseAmount(percent) : null,
      percentOf: basis === 'percent' ? percentOf : null,
      isDiscount,
      taxTreatment,
      unitLabel: unitLabel || null,
      sortOrder: (items.length + 1) * 10,
    });
    setBusy(false);
    if (!r.ok) {
      setError(r.message);
      setFieldErrors(r.fieldErrors);
      return;
    }
    setCode('');
    setName('');
    setAmount('');
    setPercent('');
    setPercentOf([]);
    setIsDiscount(false);
    router.refresh();
  }

  return (
    <form onSubmit={submit} className="space-y-3">
      <ErrorBox message={error} />
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="Code" error={fieldErrors.code} hint="e.g. OPENING">
          <input
            required
            value={code}
            onChange={(e) => setCode(e.target.value.toUpperCase())}
            className={inputClass}
          />
        </Field>
        <Field label="Name" error={fieldErrors.name}>
          <input
            required
            value={name}
            onChange={(e) => setName(e.target.value)}
            className={inputClass}
          />
        </Field>
        <Field label="Category" error={fieldErrors.category}>
          <select
            value={category}
            onChange={(e) => setCategory(e.target.value as (typeof PRICE_CATEGORIES)[number])}
            className={inputClass}
          >
            {PRICE_CATEGORIES.map((c) => (
              <option key={c} value={c}>
                {PRICE_CATEGORY_LABEL[c]}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Priced as">
          <select
            value={basis}
            onChange={(e) => setBasis(e.target.value as 'fixed' | 'percent')}
            className={inputClass}
          >
            <option value="fixed">Fixed amount</option>
            <option value="percent">Percentage of other items</option>
          </select>
        </Field>
        {basis === 'fixed' ? (
          <Field label="Amount (ZAR)" error={fieldErrors.amount}>
            <input
              required
              inputMode="decimal"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              className={inputClass}
            />
          </Field>
        ) : (
          <Field label="Percentage (%)" error={fieldErrors.percent}>
            <input
              required
              inputMode="decimal"
              value={percent}
              onChange={(e) => setPercent(e.target.value)}
              className={inputClass}
            />
          </Field>
        )}
        <Field label="VAT treatment">
          <select
            value={taxTreatment}
            onChange={(e) => setTaxTreatment(e.target.value as (typeof TAX_TREATMENTS)[number])}
            className={inputClass}
          >
            <option value="standard">Standard</option>
            <option value="zero_rated">Zero-rated</option>
            <option value="exempt">Exempt</option>
          </select>
        </Field>
      </div>
      {basis === 'percent' ? (
        <fieldset className="text-xs">
          <legend className="text-muted-foreground">Taken from (fixed-price items)</legend>
          <div className="mt-1 flex flex-wrap gap-3">
            {fixedItems.map((i) => (
              <label key={i.id} className="flex items-center gap-1">
                <input
                  type="checkbox"
                  checked={percentOf.includes(i.code)}
                  onChange={(e) =>
                    setPercentOf((p) =>
                      e.target.checked ? [...p, i.code] : p.filter((c) => c !== i.code),
                    )
                  }
                />
                {i.code}
              </label>
            ))}
            {fixedItems.length === 0 ? <span>Add fixed-price items first.</span> : null}
          </div>
          {fieldErrors.percentOf?.length ? (
            <span className="mt-1 block text-destructive">{fieldErrors.percentOf[0]}</span>
          ) : null}
        </fieldset>
      ) : null}
      <div className="flex flex-wrap items-end gap-4">
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={isDiscount}
            onChange={(e) => setIsDiscount(e.target.checked)}
          />
          This is a discount
        </label>
        <Field label="Unit label (optional)" className="w-48">
          <input
            value={unitLabel}
            onChange={(e) => setUnitLabel(e.target.value)}
            className={inputClass}
          />
        </Field>
        <Button type="submit" size="sm" disabled={busy}>
          {busy ? 'Adding…' : 'Add item'}
        </Button>
      </div>
    </form>
  );
}

/** Create a package from the book's items. */
export function PackageForm({ bookId, items }: { bookId: string; items: PriceItemRow[] }) {
  const router = useRouter();
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [lines, setLines] = useState<
    Record<string, { on: boolean; quantity: string; optional: boolean }>
  >({});
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [busy, setBusy] = useState(false);

  function setLine(
    c: string,
    patch: Partial<{ on: boolean; quantity: string; optional: boolean }>,
  ) {
    setLines((l) => ({
      ...l,
      [c]: { on: false, quantity: '1', optional: false, ...l[c], ...patch },
    }));
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setFieldErrors({});
    const chosen = Object.entries(lines)
      .filter(([, v]) => v.on)
      .map(([itemCode, v]) => ({
        itemCode,
        quantity: parseAmount(v.quantity),
        optional: v.optional,
      }));
    setBusy(true);
    const r = await sendJson(`/api/v1/cemetery/pricing/books/${bookId}/packages`, 'POST', {
      code,
      name,
      lines: chosen,
    });
    setBusy(false);
    if (!r.ok) {
      setError(r.message);
      setFieldErrors(r.fieldErrors);
      return;
    }
    setCode('');
    setName('');
    setLines({});
    router.refresh();
  }

  return (
    <form onSubmit={submit} className="space-y-3">
      <ErrorBox message={error} />
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Package code" error={fieldErrors.code}>
          <input
            required
            value={code}
            onChange={(e) => setCode(e.target.value.toUpperCase())}
            className={inputClass}
          />
        </Field>
        <Field label="Package name" error={fieldErrors.name}>
          <input
            required
            value={name}
            onChange={(e) => setName(e.target.value)}
            className={inputClass}
          />
        </Field>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-xs">
          <thead className="text-left text-muted-foreground">
            <tr>
              <th className="py-1 pr-2">Include</th>
              <th className="py-1 pr-2">Item</th>
              <th className="py-1 pr-2">Quantity</th>
              <th className="py-1">Optional</th>
            </tr>
          </thead>
          <tbody>
            {items.map((i) => {
              const l = lines[i.code];
              return (
                <tr key={i.id} className="border-t border-border">
                  <td className="py-1 pr-2">
                    <input
                      type="checkbox"
                      aria-label={`Include ${i.code}`}
                      checked={Boolean(l?.on)}
                      onChange={(e) => setLine(i.code, { on: e.target.checked })}
                    />
                  </td>
                  <td className="py-1 pr-2">
                    {i.code} · {i.name}
                  </td>
                  <td className="py-1 pr-2">
                    <input
                      inputMode="decimal"
                      aria-label={`Quantity of ${i.code}`}
                      value={l?.quantity ?? '1'}
                      disabled={!l?.on || i.basis === 'percent'}
                      onChange={(e) => setLine(i.code, { quantity: e.target.value })}
                      className="w-16 rounded border border-border bg-transparent px-1"
                    />
                  </td>
                  <td className="py-1">
                    <input
                      type="checkbox"
                      aria-label={`${i.code} is optional`}
                      checked={Boolean(l?.optional)}
                      disabled={!l?.on}
                      onChange={(e) => setLine(i.code, { optional: e.target.checked })}
                    />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {fieldErrors.lines?.length ? (
        <p className="text-xs text-destructive">{fieldErrors.lines[0]}</p>
      ) : null}
      <Button type="submit" size="sm" disabled={busy}>
        {busy ? 'Saving…' : 'Create package'}
      </Button>
    </form>
  );
}

/** Small DELETE button for draft items and packages. */
export function DeleteButton({ url, label }: { url: string; label: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <span className="inline-flex items-center gap-2">
      <button
        type="button"
        disabled={busy}
        className="text-xs text-destructive underline-offset-2 hover:underline disabled:opacity-50"
        onClick={async () => {
          if (!window.confirm(`Remove ${label}?`)) return;
          setBusy(true);
          const r = await sendJson(url, 'DELETE');
          setBusy(false);
          if (!r.ok) return setError(r.message);
          router.refresh();
        }}
      >
        Remove
      </button>
      {error ? <span className="text-[11px] text-destructive">{error}</span> : null}
    </span>
  );
}

interface QuoteResult {
  lines: {
    code: string;
    name: string;
    source: string;
    quantity: number;
    net_amount: number;
    vat_amount: number;
    gross_amount: number;
  }[];
  net_total: number;
  vat_total: number;
  gross_total: number;
  price_book_status: string;
}

/** Price a selection from this book (computes only). */
export function QuotePreview({
  bookId,
  items,
  packages,
}: {
  bookId: string;
  items: PriceItemRow[];
  packages: { code: string; name: string; lines: { item_code: string; is_optional: boolean }[] }[];
}) {
  const [qty, setQty] = useState<Record<string, string>>({});
  const [pkgs, setPkgs] = useState<Record<string, string[] | undefined>>({});
  const [quote, setQuote] = useState<QuoteResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function run(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setQuote(null);
    const selection = {
      items: Object.entries(qty)
        .filter(([, v]) => v && parseAmount(v) > 0)
        .map(([code, v]) => ({ code, quantity: parseAmount(v) })),
      packages: Object.entries(pkgs)
        .filter(([, v]) => v !== undefined)
        .map(([code, optional]) => ({ code, optional: optional ?? [] })),
    };
    setBusy(true);
    const r = await sendJson<{ quote: QuoteResult }>(
      `/api/v1/cemetery/pricing/books/${bookId}/quote`,
      'POST',
      selection,
    );
    setBusy(false);
    if (!r.ok || !r.data) return setError(r.message);
    setQuote(r.data.quote);
  }

  return (
    <form onSubmit={run} className="space-y-3">
      <ErrorBox message={error} />
      {packages.length ? (
        <div className="space-y-2 text-xs">
          <span className="text-muted-foreground">Packages</span>
          {packages.map((p) => {
            const chosen = pkgs[p.code];
            return (
              <div key={p.code} className="flex flex-wrap items-center gap-3">
                <label className="flex items-center gap-1 font-medium">
                  <input
                    type="checkbox"
                    checked={chosen !== undefined}
                    onChange={(e) =>
                      setPkgs((s) => ({ ...s, [p.code]: e.target.checked ? [] : undefined }))
                    }
                  />
                  {p.code} · {p.name}
                </label>
                {chosen !== undefined
                  ? p.lines
                      .filter((l) => l.is_optional)
                      .map((l) => (
                        <label key={l.item_code} className="flex items-center gap-1">
                          <input
                            type="checkbox"
                            checked={chosen.includes(l.item_code)}
                            onChange={(e) =>
                              setPkgs((s) => ({
                                ...s,
                                [p.code]: e.target.checked
                                  ? [...(s[p.code] ?? []), l.item_code]
                                  : (s[p.code] ?? []).filter((c) => c !== l.item_code),
                              }))
                            }
                          />
                          + {l.item_code}
                        </label>
                      ))
                  : null}
              </div>
            );
          })}
        </div>
      ) : null}
      <div className="grid gap-2 sm:grid-cols-3">
        {items.map((i) => (
          <Field key={i.id} label={`${i.code} · ${i.name}`}>
            <input
              inputMode="decimal"
              placeholder="qty"
              value={qty[i.code] ?? ''}
              onChange={(e) => setQty((q) => ({ ...q, [i.code]: e.target.value }))}
              className={inputClass}
            />
          </Field>
        ))}
      </div>
      <Button type="submit" size="sm" variant="secondary" disabled={busy}>
        {busy ? 'Pricing…' : 'Price this selection'}
      </Button>
      {quote ? (
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead className="text-left text-muted-foreground">
              <tr>
                <th className="py-1 pr-2">Line</th>
                <th className="py-1 pr-2">Qty</th>
                <th className="py-1 pr-2 text-right">Excl. VAT</th>
                <th className="py-1 pr-2 text-right">VAT</th>
                <th className="py-1 text-right">Total</th>
              </tr>
            </thead>
            <tbody>
              {quote.lines.map((l) => (
                <tr key={l.code} className="border-t border-border">
                  <td className="py-1 pr-2">
                    {l.code} · {l.name}
                    {l.source !== 'item' ? (
                      <span className="ml-1 text-muted-foreground">
                        ({l.source.replace('package:', '')})
                      </span>
                    ) : null}
                  </td>
                  <td className="py-1 pr-2">{l.quantity}</td>
                  <td className="py-1 pr-2 text-right">
                    {formatZar(Number(l.net_amount), { cents: true })}
                  </td>
                  <td className="py-1 pr-2 text-right">
                    {formatZar(Number(l.vat_amount), { cents: true })}
                  </td>
                  <td className="py-1 text-right">
                    {formatZar(Number(l.gross_amount), { cents: true })}
                  </td>
                </tr>
              ))}
              <tr className="border-t border-border font-semibold">
                <td className="py-1 pr-2" colSpan={2}>
                  Total{quote.price_book_status === 'draft' ? ' (draft prices)' : ''}
                </td>
                <td className="py-1 pr-2 text-right">
                  {formatZar(Number(quote.net_total), { cents: true })}
                </td>
                <td className="py-1 pr-2 text-right">
                  {formatZar(Number(quote.vat_total), { cents: true })}
                </td>
                <td className="py-1 text-right">
                  {formatZar(Number(quote.gross_total), { cents: true })}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      ) : null}
    </form>
  );
}

/** Legal clearance for instalment fees or interest (National Credit Act question for the operator's adviser). */
export function CreditClearanceForm({
  cleared,
  reference,
}: {
  cleared: boolean;
  reference: string | null;
}) {
  const router = useRouter();
  const [ref, setRef] = useState(reference ?? '');
  const [error, setError] = useState<string | null>(null);
  async function save(next: boolean) {
    setError(null);
    const r = await sendJson('/api/v1/cemetery/pricing/credit-clearance', 'PUT', {
      cleared: next,
      reference: next ? ref : null,
    });
    if (!r.ok) return setError(r.message);
    router.refresh();
  }
  return (
    <div className="space-y-2 text-sm">
      <ErrorBox message={error} />
      <p>
        Instalment fees or interest:{' '}
        <span className="font-semibold">{cleared ? `allowed (${reference})` : 'not allowed'}</span>
      </p>
      {cleared ? (
        <Button size="sm" variant="secondary" onClick={() => save(false)}>
          Withdraw clearance
        </Button>
      ) : (
        <div className="flex flex-wrap items-end gap-2">
          <Field label="Legal adviser's written clearance (reference)">
            <input value={ref} onChange={(e) => setRef(e.target.value)} className={inputClass} />
          </Field>
          <Button
            size="sm"
            variant="secondary"
            disabled={ref.trim().length < 3}
            onClick={() => save(true)}
          >
            Record clearance
          </Button>
        </div>
      )}
    </div>
  );
}
