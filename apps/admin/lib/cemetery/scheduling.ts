import { z } from 'zod';
import type { SupabaseClient } from '@supabase/supabase-js';

// Burial scheduling (migration 194): request schemas and read helpers. All rules (hours, notice, capacity, site and
// resource conflicts, approval vs automatic mode) are enforced by the database functions.

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date (YYYY-MM-DD)');
const hhmm = z.string().regex(/^\d{2}:\d{2}$/, 'Use HH:MM');
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .nullable()
    .transform((v) => (v ? v : null));
const code = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9][A-Z0-9_-]{0,29}$/);

/** Local SAST date + HH:MM → ISO timestamp with the +02:00 offset (South Africa has no daylight saving). */
export function sastToIso(date: string, time: string): string {
  return `${date}T${time}:00+02:00`;
}

export const bookingCreateSchema = z.object({
  cemeteryId: z.guid(),
  date: isoDate,
  time: hhmm,
  durationMinutes: z.number().int().min(15).max(480).optional().nullable(),
  deceasedName: z.string().trim().min(1).max(200),
  dateOfDeath: isoDate.optional().nullable(),
  contactName: z.string().trim().min(1).max(200),
  contactPhone: optionalText(40),
  funeralUndertaker: optionalText(200),
  siteId: z.guid().optional().nullable(),
  saleId: z.guid().optional().nullable(),
  purchaserId: z.guid().optional().nullable(),
  urgent: z.boolean().default(false),
  urgentReason: optionalText(500),
  priceBookId: z.guid().optional().nullable(),
  selection: z
    .object({
      items: z.array(z.object({ code, quantity: z.number().gt(0).default(1) })).default([]),
      packages: z.array(z.object({ code, optional: z.array(code).default([]) })).default([]),
    })
    .optional()
    .nullable(),
  resourceIds: z.array(z.guid()).max(10).optional().nullable(),
  notes: optionalText(2000),
  idempotencyKey: z.string().trim().min(8).max(120).optional().nullable(),
});

export const bookingActionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('approve'), reason: optionalText(1000) }),
  z.object({ action: z.literal('decline'), reason: z.string().trim().min(3).max(1000) }),
  z.object({ action: z.literal('cancel'), reason: z.string().trim().min(3).max(1000) }),
  z.object({
    action: z.literal('reschedule'),
    date: isoDate,
    time: hhmm,
    reason: z.string().trim().min(3).max(1000),
  }),
  z.object({ action: z.literal('complete'), burialId: z.guid().optional().nullable() }),
]);

export const scheduleSettingsSchema = z.object({
  cemeteryId: z.guid(),
  schedulingMode: z.enum(['approval', 'automatic']),
  slotMinutes: z.number().int().min(15).max(480),
  minNoticeHours: z.number().int().min(0).max(720),
  maxAdvanceDays: z.number().int().min(1).max(730),
  autoTasks: z.boolean(),
  hours: z
    .array(
      z.object({
        weekday: z.number().int().min(0).max(6),
        opens: hhmm,
        closes: hhmm,
        capacity: z.number().int().min(1).max(50),
      }),
    )
    .max(7)
    .refine((h) => new Set(h.map((x) => x.weekday)).size === h.length, 'One row per weekday')
    .refine((h) => h.every((x) => x.closes > x.opens), 'Closing time must be after opening time'),
});

export const exceptionSchema = z
  .object({
    cemeteryId: z.guid(),
    onDate: isoDate,
    closed: z.boolean(),
    opens: hhmm.optional().nullable(),
    closes: hhmm.optional().nullable(),
    capacity: z.number().int().min(1).max(50).optional().nullable(),
    reason: z.string().trim().min(1).max(200),
  })
  .refine((d) => d.closed || (d.opens && d.closes && d.closes > d.opens), {
    message: 'Give opening and closing times for an open day',
    path: ['opens'],
  });

export const resourceSchema = z.object({
  cemeteryId: z.guid(),
  name: z.string().trim().min(1).max(120),
  kind: z.enum(['crew', 'equipment', 'venue']),
});

export const taskCreateSchema = z.object({
  cemeteryId: z.guid(),
  title: z.string().trim().min(1).max(200),
  kind: z
    .enum(['grave_opening', 'preparation', 'closing', 'maintenance', 'other'])
    .default('other'),
  dueAt: z.string().min(10),
  assignedTo: z.guid().optional().nullable(),
  bookingId: z.guid().optional().nullable(),
  notes: optionalText(2000),
});

export const taskUpdateSchema = z.object({
  status: z.enum(['open', 'done', 'cancelled']).optional().nullable(),
  assignedTo: z.guid().optional().nullable(),
  clearAssignee: z.boolean().default(false),
});

export interface BookingRow {
  id: string;
  cemetery_id: string;
  reference: string;
  site_id: string | null;
  purchaser_id: string | null;
  deceased_name: string;
  contact_name: string;
  contact_phone_e164: string | null;
  funeral_undertaker: string | null;
  starts_at: string;
  ends_at: string;
  status: 'requested' | 'confirmed' | 'completed' | 'cancelled' | 'declined';
  source: 'staff' | 'web' | 'whatsapp' | 'sms';
  urgent: boolean;
  urgent_reason: string | null;
  invoice_id: string | null;
  notes: string | null;
  decision_reason: string | null;
}

export async function loadBookings(
  supabase: SupabaseClient,
  cemeteryId: string,
  fromIso: string,
  toIso: string,
) {
  const { data, error } = await supabase
    .from('cemetery_burial_bookings')
    .select(
      'id, cemetery_id, reference, site_id, purchaser_id, deceased_name, contact_name, contact_phone_e164, funeral_undertaker, starts_at, ends_at, status, source, urgent, urgent_reason, invoice_id, notes, decision_reason',
    )
    .eq('cemetery_id', cemeteryId)
    .gte('starts_at', fromIso)
    .lt('starts_at', toIso)
    .order('starts_at');
  if (error) throw new Error(`bookings: ${error.message}`);
  return (data ?? []) as BookingRow[];
}

export async function loadPendingRequests(supabase: SupabaseClient, cemeteryId: string) {
  const { data, error } = await supabase
    .from('cemetery_burial_bookings')
    .select(
      'id, cemetery_id, reference, site_id, purchaser_id, deceased_name, contact_name, contact_phone_e164, funeral_undertaker, starts_at, ends_at, status, source, urgent, urgent_reason, invoice_id, notes, decision_reason',
    )
    .eq('cemetery_id', cemeteryId)
    .eq('status', 'requested')
    .order('starts_at');
  if (error) throw new Error(`requests: ${error.message}`);
  return (data ?? []) as BookingRow[];
}

/** SAST wall-clock HH:MM of a timestamp. */
export function sastTime(iso: string): string {
  return new Date(new Date(iso).getTime() + 2 * 3600_000).toISOString().slice(11, 16);
}

/** SAST calendar date of a timestamp. */
export function sastDateOf(iso: string): string {
  return new Date(new Date(iso).getTime() + 2 * 3600_000).toISOString().slice(0, 10);
}
