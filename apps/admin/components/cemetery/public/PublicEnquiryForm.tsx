'use client';

import { useMemo, useRef, useState } from 'react';
import { ErrorBox, Field, inputClass, sendJson } from '@/components/cemetery/formBits';

// Hosted enquiry / reservation-request form (migration 200). Posts same-origin to /api/v1/public/cemetery/enquiries.
// The hidden "website" field is a honeypot and the elapsed time is checked server-side; neither is a secret.

type CemeteryOption = {
  id: string;
  name: string;
  sections: { code: string; name: string }[];
  packages: { code: string; name: string }[];
};

export function PublicEnquiryForm({
  publicKey,
  consentText,
  acceptsEnquiries,
  acceptsReservations,
  cemeteries,
}: {
  publicKey: string;
  consentText: string;
  acceptsEnquiries: boolean;
  acceptsReservations: boolean;
  cemeteries: CemeteryOption[];
}) {
  const openedAt = useRef(Date.now());
  const [kind, setKind] = useState<'enquiry' | 'reservation_request'>(
    acceptsEnquiries ? 'enquiry' : 'reservation_request',
  );
  const [f, setF] = useState({
    fullName: '',
    phone: '',
    email: '',
    preferredChannel: 'phone',
    cemeteryId: cemeteries.length === 1 ? cemeteries[0]!.id : '',
    sectionCode: '',
    packageCode: '',
    gravesWanted: '1',
    message: '',
    website: '',
  });
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string[]>>({});
  const [done, setDone] = useState<string | null>(null);
  const cemetery = useMemo(
    () => cemeteries.find((c) => c.id === f.cemeteryId),
    [cemeteries, f.cemeteryId],
  );
  const set = (k: keyof typeof f, v: string) => setF((o) => ({ ...o, [k]: v }));

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const res = await sendJson<{ reference: string | null }>(
      '/api/v1/public/cemetery/enquiries',
      'POST',
      {
        key: publicKey,
        kind,
        fullName: f.fullName,
        phone: f.phone || null,
        email: f.email || null,
        preferredChannel: f.preferredChannel,
        cemeteryId: f.cemeteryId || null,
        sectionCode: kind === 'reservation_request' ? f.sectionCode || null : null,
        packageCode: f.packageCode || null,
        gravesWanted: kind === 'reservation_request' ? Number(f.gravesWanted) : null,
        message: f.message || null,
        consent,
        consentText,
        website: f.website,
        elapsedMs: Date.now() - openedAt.current,
      },
    );
    setBusy(false);
    setFieldErrors(res.fieldErrors);
    if (!res.ok) {
      setError(res.message);
      return;
    }
    setDone(res.data?.reference ?? 'received');
  }

  if (done) {
    return (
      <div role="status" className="space-y-1 text-sm">
        <p className="font-semibold text-foreground">
          Thank you. We have received your {kind === 'enquiry' ? 'enquiry' : 'request'}.
        </p>
        {done !== 'received' ? (
          <p className="text-muted-foreground">Your reference is {done}.</p>
        ) : null}
        <p className="text-muted-foreground">
          {kind === 'reservation_request'
            ? 'Nothing has been reserved yet. Cemetery staff will contact you to confirm a grave.'
            : 'Cemetery staff will contact you.'}
        </p>
      </div>
    );
  }

  return (
    <form onSubmit={submit} className="space-y-3" noValidate>
      <h2 className="font-display text-lg font-semibold text-foreground">
        {kind === 'enquiry' ? 'Send an enquiry' : 'Request a grave reservation'}
      </h2>
      {acceptsEnquiries && acceptsReservations ? (
        <div className="flex gap-2 text-sm" role="radiogroup" aria-label="Type of request">
          {(['enquiry', 'reservation_request'] as const).map((k) => (
            <label key={k} className="flex items-center gap-1.5">
              <input type="radio" name="kind" checked={kind === k} onChange={() => setKind(k)} />
              {k === 'enquiry' ? 'Enquiry' : 'Reservation request'}
            </label>
          ))}
        </div>
      ) : null}
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Your name" error={fieldErrors.fullName}>
          <input
            className={inputClass}
            value={f.fullName}
            onChange={(e) => set('fullName', e.target.value)}
            autoComplete="name"
            required
          />
        </Field>
        <Field label="How should we contact you?">
          <select
            className={inputClass}
            value={f.preferredChannel}
            onChange={(e) => set('preferredChannel', e.target.value)}
          >
            <option value="phone">Phone call</option>
            <option value="whatsapp">WhatsApp</option>
            <option value="sms">SMS</option>
            <option value="email">E-mail</option>
          </select>
        </Field>
        <Field label="Phone number" error={fieldErrors.phone}>
          <input
            className={inputClass}
            value={f.phone}
            onChange={(e) => set('phone', e.target.value)}
            autoComplete="tel"
            inputMode="tel"
          />
        </Field>
        <Field label="E-mail address" error={fieldErrors.email}>
          <input
            className={inputClass}
            value={f.email}
            onChange={(e) => set('email', e.target.value)}
            autoComplete="email"
            type="email"
          />
        </Field>
        {cemeteries.length > 1 ? (
          <Field label="Cemetery">
            <select
              className={inputClass}
              value={f.cemeteryId}
              onChange={(e) => set('cemeteryId', e.target.value)}
            >
              <option value="">Any</option>
              {cemeteries.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </Field>
        ) : null}
        {cemetery && cemetery.packages.length > 0 ? (
          <Field label="Package (optional)">
            <select
              className={inputClass}
              value={f.packageCode}
              onChange={(e) => set('packageCode', e.target.value)}
            >
              <option value="">Not sure yet</option>
              {cemetery.packages.map((p) => (
                <option key={p.code} value={p.code}>
                  {p.name}
                </option>
              ))}
            </select>
          </Field>
        ) : null}
        {kind === 'reservation_request' && cemetery ? (
          <>
            {cemetery.sections.length > 0 ? (
              <Field label="Preferred section (optional)">
                <select
                  className={inputClass}
                  value={f.sectionCode}
                  onChange={(e) => set('sectionCode', e.target.value)}
                >
                  <option value="">No preference</option>
                  {cemetery.sections.map((s) => (
                    <option key={s.code} value={s.code}>
                      {s.name}
                    </option>
                  ))}
                </select>
              </Field>
            ) : null}
            <Field label="Number of graves">
              <input
                className={inputClass}
                type="number"
                min={1}
                max={20}
                value={f.gravesWanted}
                onChange={(e) => set('gravesWanted', e.target.value)}
              />
            </Field>
          </>
        ) : null}
      </div>
      <Field label="Message (optional)" error={fieldErrors.message}>
        <textarea
          className={inputClass}
          rows={3}
          value={f.message}
          onChange={(e) => set('message', e.target.value)}
        />
      </Field>
      <div aria-hidden="true" className="absolute -left-[9999px] h-0 w-0 overflow-hidden">
        <label>
          Website
          <input
            tabIndex={-1}
            autoComplete="off"
            value={f.website}
            onChange={(e) => set('website', e.target.value)}
          />
        </label>
      </div>
      <label className="flex items-start gap-2 text-sm">
        <input
          type="checkbox"
          className="mt-0.5 h-4 w-4"
          checked={consent}
          onChange={(e) => setConsent(e.target.checked)}
        />
        <span className="text-foreground">{consentText}</span>
      </label>
      {fieldErrors.consent?.length ? (
        <p className="text-xs text-destructive">{fieldErrors.consent[0]}</p>
      ) : null}
      <ErrorBox message={error} />
      <button
        type="submit"
        disabled={busy}
        className="inline-flex h-10 w-full items-center justify-center rounded-xl bg-primary px-4 text-sm font-semibold text-primary-foreground disabled:opacity-60 sm:w-auto"
      >
        {busy ? 'Sending…' : 'Send'}
      </button>
    </form>
  );
}
