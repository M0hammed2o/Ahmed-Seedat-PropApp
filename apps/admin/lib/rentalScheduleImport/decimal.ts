// Exact decimal arithmetic for rental-schedule reconciliation.
//
// Amounts are held as BigInt micro-units (value x 1,000,000). Six decimal places keep every
// figure a typical schedule produces exact: a VAT-inclusive rental (basic x 1.15) has at most
// four decimals when the basic rent has two, and 15% VAT on expenses likewise. Spreadsheet
// cached values carry binary-float noise (65000.000999999989); parsing rounds that away at the
// sixth decimal, half away from zero, so it never leaks into a total.
//
// Monetary POSTINGS are a separate concern: toCents() applies the platform's half-up rounding
// only at the point a figure would be stored as money. Reconciliation always compares the
// unrounded values.

export type Micro = bigint;

export const MICRO_SCALE = 1_000_000n;
const SCALE_DIGITS = 6;

/** Parses a decimal string (optionally with exponent) into micro-units. Returns null for
 *  blank, whitespace-only or non-numeric input. */
export function parseMicro(input: string | number | null | undefined): Micro | null {
  if (input === null || input === undefined) return null;
  const text = typeof input === 'number' ? String(input) : input.trim();
  if (text === '') return null;
  const match = /^([+-])?(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(text);
  if (!match) return null;
  const [, sign, intPartRaw = '', fracPartRaw = '', expRaw] = match;
  if (intPartRaw === '' && fracPartRaw === '') return null;
  // Third review (F1 follow-up): an exponent is expanded into zeros below, so "1E+100000000" would
  // allocate a 100-million-character string. No amount in a schedule needs an exponent this large.
  if (expRaw && Math.abs(Number(expRaw)) > 40) return null;
  if (intPartRaw.length + fracPartRaw.length > 60) return null;
  let digits = `${intPartRaw}${fracPartRaw}`.replace(/^0+(?=\d)/, '') || '0';
  // Position of the decimal point measured from the right of `digits`.
  let fracLen = fracPartRaw.length - (expRaw ? Number(expRaw) : 0);
  if (fracLen < 0) {
    digits = digits + '0'.repeat(-fracLen);
    fracLen = 0;
  }
  let value: bigint;
  if (fracLen <= SCALE_DIGITS) {
    value = BigInt(digits) * 10n ** BigInt(SCALE_DIGITS - fracLen);
  } else {
    const drop = fracLen - SCALE_DIGITS;
    const divisor = 10n ** BigInt(drop);
    const whole = BigInt(digits);
    value = whole / divisor;
    const remainder = whole % divisor;
    if (remainder * 2n >= divisor) value += 1n; // half away from zero (magnitude only here)
  }
  return sign === '-' ? -value : value;
}

/** Integer division of micro-unit products, rounding half away from zero. */
export function divRound(numerator: bigint, denominator: bigint): bigint {
  if (denominator === 0n) throw new Error('division by zero');
  const negative = numerator < 0n !== denominator < 0n;
  const n = numerator < 0n ? -numerator : numerator;
  const d = denominator < 0n ? -denominator : denominator;
  let q = n / d;
  if ((n % d) * 2n >= d) q += 1n;
  return negative ? -q : q;
}

/** a x b where both are micro-units. */
export function mulMicro(a: Micro, b: Micro): Micro {
  return divRound(a * b, MICRO_SCALE);
}

/** value x percent / 100, both micro-units (percent 15 = 15_000_000n). */
export function percentOf(value: Micro, percent: Micro): Micro {
  return divRound(value * percent, 100n * MICRO_SCALE);
}

export function sumMicro(values: ReadonlyArray<Micro | null | undefined>): Micro {
  let total = 0n;
  for (const v of values) if (v !== null && v !== undefined) total += v;
  return total;
}

export function absMicro(value: Micro): Micro {
  return value < 0n ? -value : value;
}

/** Rounds micro-units to whole cents, half away from zero (the platform's money policy). */
export function toCents(value: Micro): bigint {
  return divRound(value, 10_000n);
}

/** Formats micro-units with a fixed number of decimals (default 2), rounding half away from
 *  zero. Never uses floating point. */
export function formatMicro(value: Micro, decimals = 2): string {
  const dropped = SCALE_DIGITS - decimals;
  const scaled = dropped > 0 ? divRound(value, 10n ** BigInt(dropped)) : value;
  const negative = scaled < 0n;
  const abs = (negative ? -scaled : scaled).toString().padStart(decimals + 1, '0');
  const intPart = decimals > 0 ? abs.slice(0, abs.length - decimals) : abs;
  const frac = decimals > 0 ? `.${abs.slice(abs.length - decimals)}` : '';
  return `${negative && scaled !== 0n ? '-' : ''}${intPart}${frac}`;
}

/** Exact string form with all six decimals, trailing zeros trimmed (for provenance). */
export function exactMicro(value: Micro): string {
  const s = formatMicro(value, SCALE_DIGITS);
  return s.includes('.') ? s.replace(/0+$/, '').replace(/\.$/, '') : s;
}

/** Tolerance used when comparing a displayed figure to a recalculation: half a cent. */
export const HALF_CENT: Micro = 5_000n;
