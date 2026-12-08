'use client';

import { useEffect, useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/Button';
import { ErrorBox, Field, inputClass, sendJson, todayIso } from '@/components/cemetery/formBits';

// Client forms for burial scheduling (migration 194). The database enforces hours, notice, capacity and conflicts.

type Option = { id: string; label: string };
type Slot = { starts_at: string; ends_at: string; remaining: number };

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const sastHHMM = (iso: string) =>
  new Date(new Date(iso).getTime() + 2 * 3600_000).toISOString().slice(11, 16);
function newKey() {
  return `ui-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Staff booking with live availability for the chosen day. */
export function BookingForm({
  cemeteryId,
  sites,
  holders,
  resources,
  priceBookId,
  priceItems,
}: {
  cemeteryId: string;
  sites: Option[];
  holders: Option[];
  resources: Option[];
  priceBookId: string | null;
  priceItems: { code: string; name: string }[];
}) {
  const router = useRouter();
  const [date, setDate] = useState(todayIso());
  const [slots, setSlots] = useState<Slot[]>([]);
  const [time, setTime] = useState('');
  const [deceasedName, setDeceasedName] = useState('');
  const [contactName, setContactName] = useState('');
  const [contactPhone, setContactPhone] = useState('');
  const [undertaker, setUndertaker] = useState('');
  const [siteId, setSiteId] = useState('');
  const [purchaserId, setPurchaserId] = useState('');
  const [chosenResources, setChosenResources] = useState<string[]>([]);
  const [items, setItems] = useState<string[]>([]);
  const [urgent, setUrgent] = useState(false);
  const [urgentReason, setUrgentReason] = useState('');
  const [key, setKey] = useState(newKey);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    fetch(`/api/v1/cemetery/availability?cemeteryId=${cemeteryId}&date=${date}`)
      .then((r) => r.json())
      .then((j) => {
        if (live) setSlots((j.slots ?? []) as Slot[]);
      })
      .catch(() => live && setSlots([]));
    return () => {
      live = false;
    };
  }, [cemeteryId, date]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    const r = await sendJson<{ booking: { booking_id: string; reference: string } }>(
      '/api/v1/cemetery/bookings',
      'POST',
      {
        cemeteryId,
        date,
        time,
        deceasedName,
        contactName,
        contactPhone: contactPhone || null,
        funeralUndertaker: undertaker || null,
        siteId: siteId || null,
        purchaserId: purchaserId || null,
        resourceIds: chosenResources,
        urgent,
        urgentReason: urgent ? urgentReason : null,
        priceBookId: items.length && priceBookId ? priceBookId : null,
        selection: items.length
          ? { items: items.map((code) => ({ code, quantity: 1 })), packages: [] }
          : null,
        idempotencyKey: key,
      },
    );
    setBusy(false);
    if (!r.ok) return setError(r.message);
    setKey(newKey());
    setDeceasedName('');
    setContactName('');
    setContactPhone('');
    setTime('');
    router.refresh();
  }

  return (
    <form onSubmit={submit} className="space-y-3">
      <ErrorBox message={error} />
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="Date">
          <input
            type="date"
            required
            value={date}
            onChange={(e) => setDate(e.target.value)}
            className={inputClass}
          />
        </Field>
        <Field
          label="Time"
          hint={urgent ? 'Urgent: any time may be entered' : `${slots.length} open slot(s)`}
        >
          {urgent ? (
            <input
              type="time"
              required
              value={time}
              onChange={(e) => setTime(e.target.value)}
              className={inputClass}
            />
          ) : (
            <select
              required
              value={time}
              onChange={(e) => setTime(e.target.value)}
              className={inputClass}
            >
              <option value="">Choose…</option>
              {slots.map((s) => (
                <option key={s.starts_at} value={sastHHMM(s.starts_at)}>
                  {sastHHMM(s.starts_at)} ({s.remaining} place{s.remaining === 1 ? '' : 's'} left)
                </option>
              ))}
            </select>
          )}
        </Field>
        <Field label="Grave site">
          <select value={siteId} onChange={(e) => setSiteId(e.target.value)} className={inputClass}>
            <option value="">Not yet chosen</option>
            {sites.map((s) => (
              <option key={s.id} value={s.id}>
                {s.label}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Name of the deceased">
          <input
            required
            value={deceasedName}
            onChange={(e) => setDeceasedName(e.target.value)}
            className={inputClass}
          />
        </Field>
        <Field label="Family contact">
          <input
            required
            value={contactName}
            onChange={(e) => setContactName(e.target.value)}
            className={inputClass}
          />
        </Field>
        <Field label="Contact mobile">
          <input
            value={contactPhone}
            onChange={(e) => setContactPhone(e.target.value)}
            inputMode="tel"
            className={inputClass}
          />
        </Field>
        <Field label="Funeral undertaker">
          <input
            value={undertaker}
            onChange={(e) => setUndertaker(e.target.value)}
            className={inputClass}
          />
        </Field>
        <Field label="Bill to (rights holder)">
          <select
            value={purchaserId}
            onChange={(e) => setPurchaserId(e.target.value)}
            className={inputClass}
          >
            <option value="">No invoice</option>
            {holders.map((h) => (
              <option key={h.id} value={h.id}>
                {h.label}
              </option>
            ))}
          </select>
        </Field>
      </div>
      {purchaserId && priceBookId ? (
        <fieldset className="text-xs">
          <legend className="text-muted-foreground">Services to invoice on confirmation</legend>
          <div className="mt-1 flex flex-wrap gap-3">
            {priceItems.map((i) => (
              <label key={i.code} className="flex items-center gap-1">
                <input
                  type="checkbox"
                  checked={items.includes(i.code)}
                  onChange={(e) =>
                    setItems((s) =>
                      e.target.checked ? [...s, i.code] : s.filter((c) => c !== i.code),
                    )
                  }
                />
                {i.code} · {i.name}
              </label>
            ))}
          </div>
        </fieldset>
      ) : null}
      {resources.length ? (
        <fieldset className="text-xs">
          <legend className="text-muted-foreground">Crew / resources</legend>
          <div className="mt-1 flex flex-wrap gap-3">
            {resources.map((r) => (
              <label key={r.id} className="flex items-center gap-1">
                <input
                  type="checkbox"
                  checked={chosenResources.includes(r.id)}
                  onChange={(e) =>
                    setChosenResources((s) =>
                      e.target.checked ? [...s, r.id] : s.filter((x) => x !== r.id),
                    )
                  }
                />
                {r.label}
              </label>
            ))}
          </div>
        </fieldset>
      ) : null}
      <div className="flex flex-wrap items-end gap-3">
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={urgent} onChange={(e) => setUrgent(e.target.checked)} />
          Urgent burial (outside normal hours or notice)
        </label>
        {urgent ? (
          <Field label="Reason" className="min-w-[16rem] flex-1">
            <input
              required
              value={urgentReason}
              onChange={(e) => setUrgentReason(e.target.value)}
              className={inputClass}
            />
          </Field>
        ) : null}
      </div>
      <Button type="submit" size="sm" disabled={busy || !time}>
        {busy ? 'Booking…' : 'Book burial'}
      </Button>
    </form>
  );
}

/** Approve / decline / reschedule / cancel / complete one booking. */
export function BookingActions({
  bookingId,
  status,
  startsAt,
}: {
  bookingId: string;
  status: string;
  startsAt: string;
}) {
  const router = useRouter();
  const [mode, setMode] = useState<'none' | 'decline' | 'cancel' | 'reschedule'>('none');
  const [reason, setReason] = useState('');
  const [date, setDate] = useState(
    new Date(new Date(startsAt).getTime() + 2 * 3600_000).toISOString().slice(0, 10),
  );
  const [time, setTime] = useState(sastHHMM(startsAt));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function act(body: Record<string, unknown>) {
    setError(null);
    setBusy(true);
    const r = await sendJson(`/api/v1/cemetery/bookings/${bookingId}/actions`, 'POST', body);
    setBusy(false);
    if (!r.ok) return setError(r.message);
    setMode('none');
    setReason('');
    router.refresh();
  }

  if (status !== 'requested' && status !== 'confirmed') return null;
  return (
    <div className="space-y-2">
      <ErrorBox message={error} />
      <div className="flex flex-wrap gap-2">
        {status === 'requested' ? (
          <>
            <Button size="sm" disabled={busy} onClick={() => act({ action: 'approve' })}>
              Approve
            </Button>
            <Button
              size="sm"
              variant="secondary"
              disabled={busy}
              onClick={() => setMode('decline')}
            >
              Decline
            </Button>
          </>
        ) : null}
        <Button size="sm" variant="secondary" disabled={busy} onClick={() => setMode('reschedule')}>
          Reschedule
        </Button>
        <Button size="sm" variant="secondary" disabled={busy} onClick={() => setMode('cancel')}>
          Cancel
        </Button>
        {status === 'confirmed' && new Date(startsAt) <= new Date() ? (
          <Button
            size="sm"
            variant="secondary"
            disabled={busy}
            onClick={() => act({ action: 'complete' })}
          >
            Mark completed
          </Button>
        ) : null}
      </div>
      {mode !== 'none' ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            act(
              mode === 'reschedule'
                ? { action: 'reschedule', date, time, reason }
                : { action: mode, reason },
            );
          }}
          className="flex flex-wrap items-end gap-2"
        >
          {mode === 'reschedule' ? (
            <>
              <Field label="New date">
                <input
                  type="date"
                  value={date}
                  onChange={(e) => setDate(e.target.value)}
                  className={inputClass}
                />
              </Field>
              <Field label="New time">
                <input
                  type="time"
                  value={time}
                  onChange={(e) => setTime(e.target.value)}
                  className={inputClass}
                />
              </Field>
            </>
          ) : null}
          <Field label="Reason" className="min-w-[14rem] flex-1">
            <input
              required
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              className={inputClass}
            />
          </Field>
          <Button type="submit" size="sm" disabled={busy}>
            Confirm
          </Button>
        </form>
      ) : null}
    </div>
  );
}

/** Booking settings and weekly hours. */
export function ScheduleSettingsForm({
  cemeteryId,
  initial,
}: {
  cemeteryId: string;
  initial: {
    schedulingMode: 'approval' | 'automatic';
    slotMinutes: number;
    minNoticeHours: number;
    maxAdvanceDays: number;
    autoTasks: boolean;
    hours: { weekday: number; opens: string; closes: string; capacity: number }[];
  };
}) {
  const router = useRouter();
  const [mode, setMode] = useState(initial.schedulingMode);
  const [slotMinutes, setSlotMinutes] = useState(String(initial.slotMinutes));
  const [notice, setNotice] = useState(String(initial.minNoticeHours));
  const [horizon, setHorizon] = useState(String(initial.maxAdvanceDays));
  const [autoTasks, setAutoTasks] = useState(initial.autoTasks);
  const [hours, setHours] = useState(() =>
    WEEKDAYS.map((_, w) => {
      const h = initial.hours.find((x) => x.weekday === w);
      return {
        weekday: w,
        on: Boolean(h),
        opens: h?.opens ?? '08:00',
        closes: h?.closes ?? '16:00',
        capacity: String(h?.capacity ?? 1),
      };
    }),
  );
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setSaved(false);
    setBusy(true);
    const r = await sendJson('/api/v1/cemetery/schedule/settings', 'PUT', {
      cemeteryId,
      schedulingMode: mode,
      slotMinutes: Number(slotMinutes),
      minNoticeHours: Number(notice),
      maxAdvanceDays: Number(horizon),
      autoTasks,
      hours: hours
        .filter((h) => h.on)
        .map((h) => ({
          weekday: h.weekday,
          opens: h.opens.slice(0, 5),
          closes: h.closes.slice(0, 5),
          capacity: Number(h.capacity),
        })),
    });
    setBusy(false);
    if (!r.ok) return setError(r.message);
    setSaved(true);
    router.refresh();
  }

  return (
    <form onSubmit={submit} className="space-y-4">
      <ErrorBox message={error} />
      <div className="grid gap-3 sm:grid-cols-4">
        <Field label="Customer requests" hint="Website, WhatsApp and SMS">
          <select
            value={mode}
            onChange={(e) => setMode(e.target.value as 'approval' | 'automatic')}
            className={inputClass}
          >
            <option value="approval">Staff approve every request</option>
            <option value="automatic">Confirm automatically when free</option>
          </select>
        </Field>
        <Field label="Slot length (minutes)">
          <input
            inputMode="numeric"
            value={slotMinutes}
            onChange={(e) => setSlotMinutes(e.target.value)}
            className={inputClass}
          />
        </Field>
        <Field label="Minimum notice (hours)">
          <input
            inputMode="numeric"
            value={notice}
            onChange={(e) => setNotice(e.target.value)}
            className={inputClass}
          />
        </Field>
        <Field label="Book up to (days ahead)">
          <input
            inputMode="numeric"
            value={horizon}
            onChange={(e) => setHorizon(e.target.value)}
            className={inputClass}
          />
        </Field>
      </div>
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={autoTasks}
          onChange={(e) => setAutoTasks(e.target.checked)}
        />
        Create opening, preparation and closing tasks for each confirmed burial
      </label>
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="text-left text-xs text-muted-foreground">
            <tr>
              <th className="py-1 pr-2">Day</th>
              <th className="py-1 pr-2">Burials</th>
              <th className="py-1 pr-2">From</th>
              <th className="py-1 pr-2">Until</th>
              <th className="py-1">Burials per slot</th>
            </tr>
          </thead>
          <tbody>
            {hours.map((h, i) => (
              <tr key={h.weekday} className="border-t border-border">
                <td className="py-1 pr-2">{WEEKDAYS[h.weekday]}</td>
                <td className="py-1 pr-2">
                  <input
                    type="checkbox"
                    aria-label={`Burials on ${WEEKDAYS[h.weekday]}`}
                    checked={h.on}
                    onChange={(e) =>
                      setHours((s) =>
                        s.map((x, j) => (j === i ? { ...x, on: e.target.checked } : x)),
                      )
                    }
                  />
                </td>
                <td className="py-1 pr-2">
                  <input
                    type="time"
                    disabled={!h.on}
                    value={h.opens.slice(0, 5)}
                    onChange={(e) =>
                      setHours((s) =>
                        s.map((x, j) => (j === i ? { ...x, opens: e.target.value } : x)),
                      )
                    }
                    className="rounded border border-border bg-transparent px-1"
                  />
                </td>
                <td className="py-1 pr-2">
                  <input
                    type="time"
                    disabled={!h.on}
                    value={h.closes.slice(0, 5)}
                    onChange={(e) =>
                      setHours((s) =>
                        s.map((x, j) => (j === i ? { ...x, closes: e.target.value } : x)),
                      )
                    }
                    className="rounded border border-border bg-transparent px-1"
                  />
                </td>
                <td className="py-1">
                  <input
                    inputMode="numeric"
                    disabled={!h.on}
                    value={h.capacity}
                    onChange={(e) =>
                      setHours((s) =>
                        s.map((x, j) => (j === i ? { ...x, capacity: e.target.value } : x)),
                      )
                    }
                    className="w-16 rounded border border-border bg-transparent px-1"
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="flex items-center gap-3">
        <Button type="submit" size="sm" disabled={busy}>
          {busy ? 'Saving…' : 'Save booking rules'}
        </Button>
        {saved ? <span className="text-xs text-muted-foreground">Saved.</span> : null}
      </div>
    </form>
  );
}

/** Close a day or change its hours. */
export function ExceptionForm({ cemeteryId }: { cemeteryId: string }) {
  const router = useRouter();
  const [onDate, setOnDate] = useState(todayIso());
  const [closed, setClosed] = useState(true);
  const [opens, setOpens] = useState('08:00');
  const [closes, setCloses] = useState('12:00');
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    const r = await sendJson('/api/v1/cemetery/schedule/exceptions', 'POST', {
      cemeteryId,
      onDate,
      closed,
      opens: closed ? null : opens,
      closes: closed ? null : closes,
      reason,
    });
    setBusy(false);
    if (!r.ok) return setError(r.message);
    setReason('');
    router.refresh();
  }
  return (
    <form onSubmit={submit} className="flex flex-wrap items-end gap-2">
      <ErrorBox message={error} />
      <Field label="Date">
        <input
          type="date"
          value={onDate}
          onChange={(e) => setOnDate(e.target.value)}
          className={inputClass}
        />
      </Field>
      <Field label="That day">
        <select
          value={closed ? 'closed' : 'open'}
          onChange={(e) => setClosed(e.target.value === 'closed')}
          className={inputClass}
        >
          <option value="closed">Closed</option>
          <option value="open">Different hours</option>
        </select>
      </Field>
      {!closed ? (
        <>
          <Field label="From">
            <input
              type="time"
              value={opens}
              onChange={(e) => setOpens(e.target.value)}
              className={inputClass}
            />
          </Field>
          <Field label="Until">
            <input
              type="time"
              value={closes}
              onChange={(e) => setCloses(e.target.value)}
              className={inputClass}
            />
          </Field>
        </>
      ) : null}
      <Field label="Reason" className="min-w-[12rem] flex-1">
        <input
          required
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          className={inputClass}
        />
      </Field>
      <Button type="submit" size="sm" disabled={busy}>
        Save
      </Button>
    </form>
  );
}

/** Add a crew / equipment / venue. */
export function ResourceForm({ cemeteryId }: { cemeteryId: string }) {
  const router = useRouter();
  const [name, setName] = useState('');
  const [kind, setKind] = useState('crew');
  const [error, setError] = useState<string | null>(null);
  return (
    <form
      onSubmit={async (e) => {
        e.preventDefault();
        setError(null);
        const r = await sendJson('/api/v1/cemetery/resources', 'POST', { cemeteryId, name, kind });
        if (!r.ok) return setError(r.message);
        setName('');
        router.refresh();
      }}
      className="flex flex-wrap items-end gap-2"
    >
      <ErrorBox message={error} />
      <Field label="Name">
        <input
          required
          value={name}
          onChange={(e) => setName(e.target.value)}
          className={inputClass}
        />
      </Field>
      <Field label="Kind">
        <select value={kind} onChange={(e) => setKind(e.target.value)} className={inputClass}>
          <option value="crew">Crew</option>
          <option value="equipment">Equipment</option>
          <option value="venue">Venue</option>
        </select>
      </Field>
      <Button type="submit" size="sm">
        Add
      </Button>
    </form>
  );
}

/** Create a staff task. */
export function TaskForm({ cemeteryId, staff }: { cemeteryId: string; staff: Option[] }) {
  const router = useRouter();
  const [title, setTitle] = useState('');
  const [kind, setKind] = useState('other');
  const [due, setDue] = useState(`${todayIso()}T16:00`);
  const [assignedTo, setAssignedTo] = useState('');
  const [error, setError] = useState<string | null>(null);
  return (
    <form
      onSubmit={async (e) => {
        e.preventDefault();
        setError(null);
        const r = await sendJson('/api/v1/cemetery/tasks', 'POST', {
          cemeteryId,
          title,
          kind,
          dueAt: `${due}:00+02:00`,
          assignedTo: assignedTo || null,
        });
        if (!r.ok) return setError(r.message);
        setTitle('');
        router.refresh();
      }}
      className="flex flex-wrap items-end gap-2"
    >
      <ErrorBox message={error} />
      <Field label="Task" className="min-w-[12rem] flex-1">
        <input
          required
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          className={inputClass}
        />
      </Field>
      <Field label="Kind">
        <select value={kind} onChange={(e) => setKind(e.target.value)} className={inputClass}>
          <option value="grave_opening">Grave opening</option>
          <option value="preparation">Preparation</option>
          <option value="closing">Closing</option>
          <option value="maintenance">Maintenance</option>
          <option value="other">Other</option>
        </select>
      </Field>
      <Field label="Due">
        <input
          type="datetime-local"
          value={due}
          onChange={(e) => setDue(e.target.value)}
          className={inputClass}
        />
      </Field>
      <Field label="Assign to">
        <select
          value={assignedTo}
          onChange={(e) => setAssignedTo(e.target.value)}
          className={inputClass}
        >
          <option value="">Unassigned</option>
          {staff.map((s) => (
            <option key={s.id} value={s.id}>
              {s.label}
            </option>
          ))}
        </select>
      </Field>
      <Button type="submit" size="sm">
        Add task
      </Button>
    </form>
  );
}

export function TaskDoneButton({ taskId }: { taskId: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
      disabled={busy}
      className="text-xs text-primary underline-offset-2 hover:underline disabled:opacity-50"
      onClick={async () => {
        setBusy(true);
        await sendJson(`/api/v1/cemetery/tasks/${taskId}`, 'PATCH', { status: 'done' });
        setBusy(false);
        router.refresh();
      }}
    >
      Mark done
    </button>
  );
}
