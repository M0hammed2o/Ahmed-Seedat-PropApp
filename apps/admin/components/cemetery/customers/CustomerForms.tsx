'use client';

import { useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/Button';
import { ErrorBox, Field, inputClass, sendJson, todayIso } from '@/components/cemetery/formBits';
import {
  type CONSENT_CHANNELS,
  CONSENT_PURPOSES,
  CONSENT_PURPOSE_LABEL,
  PERSON_ROLES,
  PERSON_ROLE_LABEL,
  TRANSFER_REASONS,
} from '@/lib/cemetery/customerTerms';

// Client forms for the customer profile (migration 192). The database enforces the rules.

type FieldErrors = Record<string, string[]>;

/** Add a family member / beneficiary / representative to a rights holder. */
export function PersonForm({ purchaserId }: { purchaserId: string }) {
  const router = useRouter();
  const [fullName, setFullName] = useState('');
  const [relationship, setRelationship] = useState('');
  const [roles, setRoles] = useState<string[]>(['family']);
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');
  const [language, setLanguage] = useState<'en' | 'zu'>('en');
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setFieldErrors({});
    setBusy(true);
    const r = await sendJson(`/api/v1/cemetery/purchasers/${purchaserId}/people`, 'POST', {
      fullName,
      relationship: relationship || null,
      roles,
      phone: phone || null,
      email: email || null,
      preferredLanguage: language,
    });
    setBusy(false);
    if (!r.ok) {
      setError(r.message);
      setFieldErrors(r.fieldErrors);
      return;
    }
    setFullName('');
    setRelationship('');
    setPhone('');
    setEmail('');
    setRoles(['family']);
    router.refresh();
  }

  return (
    <form onSubmit={submit} className="space-y-3">
      <ErrorBox message={error} />
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="Full name" error={fieldErrors.fullName}>
          <input
            required
            value={fullName}
            onChange={(e) => setFullName(e.target.value)}
            className={inputClass}
          />
        </Field>
        <Field label="Relationship" error={fieldErrors.relationship}>
          <input
            value={relationship}
            onChange={(e) => setRelationship(e.target.value)}
            className={inputClass}
          />
        </Field>
        <Field label="Language">
          <select
            value={language}
            onChange={(e) => setLanguage(e.target.value as 'en' | 'zu')}
            className={inputClass}
          >
            <option value="en">English</option>
            <option value="zu">isiZulu</option>
          </select>
        </Field>
        <Field label="Mobile number" error={fieldErrors.phone}>
          <input
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
            inputMode="tel"
            className={inputClass}
          />
        </Field>
        <Field label="E-mail" error={fieldErrors.email}>
          <input
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            inputMode="email"
            className={inputClass}
          />
        </Field>
      </div>
      <fieldset className="text-xs">
        <legend className="text-muted-foreground">Roles</legend>
        <div className="mt-1 flex flex-wrap gap-3">
          {PERSON_ROLES.map((r) => (
            <label key={r} className="flex items-center gap-1">
              <input
                type="checkbox"
                checked={roles.includes(r)}
                onChange={(e) =>
                  setRoles((s) => (e.target.checked ? [...s, r] : s.filter((x) => x !== r)))
                }
              />
              {PERSON_ROLE_LABEL[r]}
            </label>
          ))}
        </div>
        {fieldErrors.roles?.length ? (
          <span className="text-destructive">{fieldErrors.roles[0]}</span>
        ) : null}
      </fieldset>
      <Button type="submit" size="sm" disabled={busy}>
        {busy ? 'Adding…' : 'Add person'}
      </Button>
    </form>
  );
}

/** Archive or restore a person. */
export function ArchivePersonButton({
  personId,
  archived,
}: {
  personId: string;
  archived: boolean;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
      disabled={busy}
      className="text-xs text-muted-foreground underline-offset-2 hover:underline disabled:opacity-50"
      onClick={async () => {
        setBusy(true);
        await sendJson(`/api/v1/cemetery/people/${personId}`, 'PATCH', { archived: !archived });
        setBusy(false);
        router.refresh();
      }}
    >
      {archived ? 'Restore' : 'Archive'}
    </button>
  );
}

/** Record a consent decision (grant or withdrawal). */
export function ConsentForm({
  purchaserId,
  people,
}: {
  purchaserId: string;
  people: { id: string; full_name: string }[];
}) {
  const router = useRouter();
  const [subject, setSubject] = useState('');
  const [channel, setChannel] = useState<(typeof CONSENT_CHANNELS)[number]>('sms');
  const [purpose, setPurpose] = useState<(typeof CONSENT_PURPOSES)[number]>('reminders');
  const [granted, setGranted] = useState(true);
  const [source, setSource] = useState('paper_form');
  const [evidence, setEvidence] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    const r = await sendJson(`/api/v1/cemetery/purchasers/${purchaserId}/consents`, 'POST', {
      personId: subject || null,
      channel,
      purpose,
      granted,
      source,
      evidence: evidence || null,
    });
    setBusy(false);
    if (!r.ok) return setError(r.message);
    setEvidence('');
    router.refresh();
  }

  return (
    <form onSubmit={submit} className="space-y-3">
      <ErrorBox message={error} />
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="For">
          <select
            value={subject}
            onChange={(e) => setSubject(e.target.value)}
            className={inputClass}
          >
            <option value="">The rights holder</option>
            {people.map((p) => (
              <option key={p.id} value={p.id}>
                {p.full_name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Channel">
          <select
            value={channel}
            onChange={(e) => setChannel(e.target.value as (typeof CONSENT_CHANNELS)[number])}
            className={inputClass}
          >
            <option value="sms">SMS</option>
            <option value="whatsapp">WhatsApp</option>
            <option value="email">E-mail</option>
          </select>
        </Field>
        <Field label="Purpose">
          <select
            value={purpose}
            onChange={(e) => setPurpose(e.target.value as (typeof CONSENT_PURPOSES)[number])}
            className={inputClass}
          >
            {CONSENT_PURPOSES.map((p) => (
              <option key={p} value={p}>
                {CONSENT_PURPOSE_LABEL[p]}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Decision">
          <select
            value={granted ? 'yes' : 'no'}
            onChange={(e) => setGranted(e.target.value === 'yes')}
            className={inputClass}
          >
            <option value="yes">Consents</option>
            <option value="no">Does not consent / withdraws</option>
          </select>
        </Field>
        <Field label="How it was given">
          <select value={source} onChange={(e) => setSource(e.target.value)} className={inputClass}>
            <option value="paper_form">Signed paper form</option>
            <option value="staff">Told a staff member</option>
            <option value="web">Website</option>
            <option value="whatsapp">WhatsApp</option>
            <option value="sms">SMS</option>
          </select>
        </Field>
        <Field label="Evidence (optional)" hint="e.g. form number">
          <input
            value={evidence}
            onChange={(e) => setEvidence(e.target.value)}
            className={inputClass}
          />
        </Field>
      </div>
      <Button type="submit" size="sm" disabled={busy}>
        {busy ? 'Recording…' : 'Record decision'}
      </Button>
    </form>
  );
}

/** Request a transfer of one grave's rights. */
export function TransferRequestForm({
  sales,
  candidates,
}: {
  sales: { id: string; label: string }[];
  candidates: { id: string; full_name: string }[];
}) {
  const router = useRouter();
  const [saleId, setSaleId] = useState(sales[0]?.id ?? '');
  const [toId, setToId] = useState('');
  const [reason, setReason] = useState<(typeof TRANSFER_REASONS)[number]>('inheritance');
  const [effectiveDate, setEffectiveDate] = useState(todayIso());
  const [notes, setNotes] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    const r = await sendJson(`/api/v1/cemetery/sales/${saleId}/transfers`, 'POST', {
      toPurchaserId: toId,
      reason,
      effectiveDate,
      notes: notes || null,
    });
    setBusy(false);
    if (!r.ok) return setError(r.message);
    setNotes('');
    router.refresh();
  }

  return (
    <form onSubmit={submit} className="space-y-3">
      <ErrorBox message={error} />
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Grave">
          <select value={saleId} onChange={(e) => setSaleId(e.target.value)} className={inputClass}>
            {sales.map((s) => (
              <option key={s.id} value={s.id}>
                {s.label}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Transfer to">
          <select
            required
            value={toId}
            onChange={(e) => setToId(e.target.value)}
            className={inputClass}
          >
            <option value="">Choose a rights holder…</option>
            {candidates.map((c) => (
              <option key={c.id} value={c.id}>
                {c.full_name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Reason">
          <select
            value={reason}
            onChange={(e) => setReason(e.target.value as (typeof TRANSFER_REASONS)[number])}
            className={inputClass}
          >
            {TRANSFER_REASONS.map((r) => (
              <option key={r} value={r}>
                {r.charAt(0).toUpperCase() + r.slice(1)}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Effective date">
          <input
            type="date"
            max={todayIso()}
            value={effectiveDate}
            onChange={(e) => setEffectiveDate(e.target.value)}
            className={inputClass}
          />
        </Field>
        <Field label="Notes (documents seen)" className="sm:col-span-2">
          <input value={notes} onChange={(e) => setNotes(e.target.value)} className={inputClass} />
        </Field>
      </div>
      <p className="text-[11px] text-muted-foreground">
        A different manager must approve the request before the rights holder changes.
      </p>
      <Button type="submit" size="sm" disabled={busy || !saleId}>
        {busy ? 'Requesting…' : 'Request transfer'}
      </Button>
    </form>
  );
}

/** Approve / reject / cancel a requested transfer. */
export function TransferDecision({ transferId }: { transferId: string }) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function decide(decision: 'approve' | 'reject' | 'cancel') {
    if (
      decision === 'approve' &&
      !window.confirm('Approve this transfer? The rights holder changes immediately.')
    )
      return;
    setError(null);
    setBusy(true);
    const r = await sendJson(`/api/v1/cemetery/transfers/${transferId}`, 'POST', { decision });
    setBusy(false);
    if (!r.ok) return setError(r.message);
    router.refresh();
  }

  return (
    <div className="space-y-2">
      <ErrorBox message={error} />
      <div className="flex flex-wrap gap-2">
        <Button size="sm" disabled={busy} onClick={() => decide('approve')}>
          Approve
        </Button>
        <Button size="sm" variant="secondary" disabled={busy} onClick={() => decide('reject')}>
          Reject
        </Button>
        <Button size="sm" variant="secondary" disabled={busy} onClick={() => decide('cancel')}>
          Cancel request
        </Button>
      </div>
    </div>
  );
}
