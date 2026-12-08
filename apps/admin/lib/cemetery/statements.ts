import { z } from 'zod';

// Monthly customer statements (migration 207). Shapes shared by the API routes and the staff page.

export const runStatementsSchema = z.object({
  /** The month to state, as YYYY-MM. It must have ended (checked by the database). */
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Choose a month'),
  dryRun: z.boolean().default(true),
});

export interface StatementRunSummary {
  dry_run: boolean;
  period: string;
  statements: number;
  by_channel: Partial<Record<'sms' | 'whatsapp' | 'email' | 'print', number>>;
  already_produced: number;
  /** Customers who already have a statement for a later month (migration 210). */
  skipped_later_statement?: number;
  run_id: string | null;
}

export interface StatementDeliveryRow {
  statement_id: string;
  purchaser_id: string;
  full_name: string;
  closing_balance: number;
  channel: 'sms' | 'whatsapp' | 'email' | 'print';
  delivery: string | null;
  fallback_channel: 'sms' | 'email' | 'print' | null;
  fallback_delivery: string | null;
  needs_print: boolean;
}

export const CHANNEL_LABEL: Record<string, string> = {
  sms: 'SMS',
  whatsapp: 'WhatsApp',
  email: 'E-mail',
  print: 'Print / post',
};

/** The previous calendar month in South Africa (UTC+2), as YYYY-MM. */
export function previousMonth(now: number = Date.now()): string {
  const d = new Date(now + 2 * 3_600_000);
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() - 1);
  return d.toISOString().slice(0, 7);
}
