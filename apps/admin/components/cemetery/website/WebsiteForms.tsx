'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { ErrorBox, Field, inputClass, sendJson } from '@/components/cemetery/formBits';

// Staff forms for the public website and holder portal (migrations 200/201): the publish switches, the client-approved
// consent wording, the allowed website origins, key rotation and enquiry handling.

export type SettingsValue = {
  enabled: boolean;
  publish_prices: boolean;
  publish_availability: boolean;
  accept_enquiries: boolean;
  accept_reservation_requests: boolean;
  published_cemetery_ids: string[];
  published_package_codes: string[];
  enquiry_consent_text: string | null;
  allowed_origins: string[];
  enquiry_retention_days: number | null;
  portal_enabled: boolean;
  portal_show_burials: boolean;
  mock_payments_enabled: boolean;
};

const DEFAULTS: SettingsValue = {
  enabled: false,
  publish_prices: false,
  publish_availability: false,
  accept_enquiries: false,
  accept_reservation_requests: false,
  published_cemetery_ids: [],
  published_package_codes: [],
  enquiry_consent_text: null,
  allowed_origins: [],
  enquiry_retention_days: null,
  portal_enabled: false,
  portal_show_burials: false,
  mock_payments_enabled: false,
};

function Toggle({
  label,
  hint,
  checked,
  onChange,
  disabled,
}: {
  label: string;
  hint?: string;
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <label className="flex items-start gap-2 py-1.5 text-sm">
      <input
        type="checkbox"
        className="mt-0.5 h-4 w-4"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
      />
      <span>
        <span className="text-foreground">{label}</span>
        {hint ? <span className="block text-[11px] text-muted-foreground">{hint}</span> : null}
      </span>
    </label>
  );
}

export function WebsiteSettingsForm({
  initial,
  cemeteries,
  canManage,
}: {
  initial: SettingsValue | null;
  cemeteries: { id: string; name: string }[];
  canManage: boolean;
}) {
  const router = useRouter();
  const [v, setV] = useState<SettingsValue>(initial ?? DEFAULTS);
  const [codes, setCodes] = useState((initial?.published_package_codes ?? []).join(', '));
  const [origins, setOrigins] = useState((initial?.allowed_origins ?? []).join('\n'));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string[]>>({});
  const [saved, setSaved] = useState(false);
  const set = <K extends keyof SettingsValue>(k: K, value: SettingsValue[K]) => {
    setSaved(false);
    setV((old) => ({ ...old, [k]: value }));
  };

  async function save() {
    setBusy(true);
    setError(null);
    const res = await sendJson('/api/v1/cemetery/public-settings', 'PUT', {
      enabled: v.enabled,
      publishPrices: v.publish_prices,
      publishAvailability: v.publish_availability,
      acceptEnquiries: v.accept_enquiries,
      acceptReservationRequests: v.accept_reservation_requests,
      publishedCemeteryIds: v.published_cemetery_ids,
      publishedPackageCodes: codes
        .split(/[\s,]+/)
        .map((c) => c.trim())
        .filter(Boolean),
      enquiryConsentText: v.enquiry_consent_text,
      allowedOrigins: origins
        .split(/\s+/)
        .map((o) => o.trim())
        .filter(Boolean),
      enquiryRetentionDays: v.enquiry_retention_days,
      portalEnabled: v.portal_enabled,
      portalShowBurials: v.portal_show_burials,
      mockPaymentsEnabled: v.mock_payments_enabled,
    });
    setBusy(false);
    setFieldErrors(res.fieldErrors);
    if (!res.ok) {
      setError(res.message);
      return;
    }
    setSaved(true);
    router.refresh();
  }

  const off = !canManage;
  return (
    <div className="space-y-4">
      <div className="grid gap-4 md:grid-cols-2">
        <fieldset className="space-y-1">
          <legend className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            Website
          </legend>
          <Toggle
            label="Website connection switched on"
            checked={v.enabled}
            onChange={(x) => set('enabled', x)}
            disabled={off}
          />
          <Toggle
            label="Publish package prices"
            hint="Prices come from each cemetery's active price book."
            checked={v.publish_prices}
            onChange={(x) => set('publish_prices', x)}
            disabled={off}
          />
          <Toggle
            label="Publish how many graves are available"
            hint="Counts per section only; never grave numbers or names."
            checked={v.publish_availability}
            onChange={(x) => set('publish_availability', x)}
            disabled={off}
          />
          <Toggle
            label="Accept enquiries"
            checked={v.accept_enquiries}
            onChange={(x) => set('accept_enquiries', x)}
            disabled={off}
          />
          <Toggle
            label="Accept reservation requests"
            hint="A request reserves nothing; staff decide."
            checked={v.accept_reservation_requests}
            onChange={(x) => set('accept_reservation_requests', x)}
            disabled={off}
          />
        </fieldset>
        <fieldset className="space-y-1">
          <legend className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            Rights-holder portal
          </legend>
          <Toggle
            label="Portal switched on"
            hint="Holders sign in with their recorded phone or e-mail, a grave reference and a one-time code."
            checked={v.portal_enabled}
            onChange={(x) => set('portal_enabled', x)}
            disabled={off}
          />
          <Toggle
            label="Show burial details to holders"
            hint="Needs your client's privacy (POPIA) decision. Off by default."
            checked={v.portal_show_burials}
            onChange={(x) => set('portal_show_burials', x)}
            disabled={off}
          />
          <Toggle
            label="Allow TEST payments (demonstration only)"
            hint="Records a labelled test payment. No money moves and no balance changes. Real online payment is not available."
            checked={v.mock_payments_enabled}
            onChange={(x) => set('mock_payments_enabled', x)}
            disabled={off}
          />
        </fieldset>
      </div>

      <fieldset>
        <legend className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
          Published cemeteries
        </legend>
        <div className="flex flex-wrap gap-x-4">
          {cemeteries.map((c) => (
            <Toggle
              key={c.id}
              label={c.name}
              checked={v.published_cemetery_ids.includes(c.id)}
              disabled={off}
              onChange={(x) =>
                set(
                  'published_cemetery_ids',
                  x
                    ? [...v.published_cemetery_ids, c.id]
                    : v.published_cemetery_ids.filter((id) => id !== c.id),
                )
              }
            />
          ))}
        </div>
      </fieldset>

      <div className="grid gap-4 md:grid-cols-2">
        <Field
          label="Published package codes"
          hint="Comma-separated, e.g. STD, DOUBLE"
          error={fieldErrors.publishedPackageCodes}
        >
          <input
            className={inputClass}
            value={codes}
            disabled={off}
            onChange={(e) => setCodes(e.target.value)}
          />
        </Field>
        <Field
          label="Website addresses allowed to call the API"
          hint="One per line, https only, e.g. https://www.example.co.za"
          error={fieldErrors.allowedOrigins}
        >
          <textarea
            className={inputClass}
            rows={2}
            value={origins}
            disabled={off}
            onChange={(e) => setOrigins(e.target.value)}
          />
        </Field>
      </div>
      <Field
        label="Consent wording shown on the enquiry form"
        hint="Must be the wording your client has approved (POPIA). The exact text is stored with every enquiry."
        error={fieldErrors.enquiryConsentText}
      >
        <textarea
          className={inputClass}
          rows={3}
          disabled={off}
          value={v.enquiry_consent_text ?? ''}
          onChange={(e) => set('enquiry_consent_text', e.target.value || null)}
        />
      </Field>
      <Field
        label="Remove personal details from finished enquiries after (days)"
        hint="Leave empty until your client chooses a retention period; nothing is removed meanwhile."
        error={fieldErrors.enquiryRetentionDays}
        className="max-w-xs"
      >
        <input
          className={inputClass}
          type="number"
          min={30}
          max={3650}
          disabled={off}
          value={v.enquiry_retention_days ?? ''}
          onChange={(e) =>
            set('enquiry_retention_days', e.target.value ? Number(e.target.value) : null)
          }
        />
      </Field>
      <ErrorBox message={error} />
      {canManage ? (
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={save}
            disabled={busy}
            className="inline-flex h-9 items-center rounded-xl bg-primary px-4 text-[13px] font-semibold text-primary-foreground disabled:opacity-60"
          >
            {busy ? 'Saving…' : 'Save website settings'}
          </button>
          {saved ? <span className="text-xs text-muted-foreground">Saved.</span> : null}
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">
          Only a manager or principal can change these settings.
        </p>
      )}
    </div>
  );
}

export function RotateKeyButton() {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <div>
      <button
        type="button"
        disabled={busy}
        onClick={async () => {
          if (
            !window.confirm(
              'Replace the website key? The current key stops working immediately and the website must be updated.',
            )
          )
            return;
          setBusy(true);
          const res = await sendJson('/api/v1/cemetery/public-settings/rotate-key', 'POST');
          setBusy(false);
          if (!res.ok) setError(res.message);
          else router.refresh();
        }}
        className="inline-flex h-8 items-center rounded-lg border border-border px-3 text-xs font-medium text-foreground disabled:opacity-60"
      >
        {busy ? 'Replacing…' : 'Replace key'}
      </button>
      <ErrorBox message={error} />
    </div>
  );
}

export function EnquiryActions({
  id,
  holders,
}: {
  id: string;
  holders: { id: string; full_name: string }[];
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [holder, setHolder] = useState('');
  const [note, setNote] = useState('');

  async function act(status: 'in_progress' | 'converted' | 'closed' | 'spam') {
    setBusy(true);
    setError(null);
    const res = await sendJson(`/api/v1/cemetery/enquiries/${id}`, 'POST', {
      status,
      note: note || null,
      purchaserId: status === 'converted' ? holder || null : null,
    });
    setBusy(false);
    if (!res.ok) setError(res.message);
    else router.refresh();
  }

  const btn =
    'inline-flex h-8 items-center rounded-lg border border-border px-2.5 text-xs font-medium text-foreground disabled:opacity-60';
  return (
    <div className="space-y-2">
      <input
        className={inputClass}
        placeholder="Staff note (optional)"
        value={note}
        onChange={(e) => setNote(e.target.value)}
        aria-label="Staff note"
      />
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className={btn} disabled={busy} onClick={() => act('in_progress')}>
          Working on it
        </button>
        <select
          className="h-8 rounded-lg border border-border bg-transparent px-2 text-xs"
          value={holder}
          onChange={(e) => setHolder(e.target.value)}
          aria-label="Rights holder this enquiry became"
        >
          <option value="">Became holder…</option>
          {holders.map((h) => (
            <option key={h.id} value={h.id}>
              {h.full_name}
            </option>
          ))}
        </select>
        <button
          type="button"
          className={btn}
          disabled={busy || !holder}
          onClick={() => act('converted')}
        >
          Converted
        </button>
        <button type="button" className={btn} disabled={busy} onClick={() => act('closed')}>
          Close
        </button>
        <button type="button" className={btn} disabled={busy} onClick={() => act('spam')}>
          Spam
        </button>
      </div>
      <ErrorBox message={error} />
    </div>
  );
}

export function RevokePortalSessionsButton({ purchaserId }: { purchaserId: string }) {
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <span className="inline-flex items-center gap-2">
      <button
        type="button"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          const res = await sendJson<{ revoked: number }>(
            `/api/v1/cemetery/purchasers/${purchaserId}/portal-sessions`,
            'DELETE',
          );
          setBusy(false);
          setMsg(
            res.ok ? `Signed out of ${res.data?.revoked ?? 0} portal session(s).` : res.message,
          );
        }}
        className="inline-flex h-8 items-center rounded-lg border border-border px-3 text-xs font-medium text-foreground disabled:opacity-60"
      >
        Sign out of the portal everywhere
      </button>
      {msg ? <span className="text-xs text-muted-foreground">{msg}</span> : null}
    </span>
  );
}
