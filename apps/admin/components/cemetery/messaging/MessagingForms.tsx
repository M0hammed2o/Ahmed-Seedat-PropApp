'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/Button';
import { ErrorBox, Field, inputClass, sendJson } from '@/components/cemetery/formBits';

// Messaging inbox and settings forms (migration 197).

export function ReplyForm({ conversationId }: { conversationId: string }) {
  const router = useRouter();
  const [body, setBody] = useState('');
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <form
      onSubmit={async (e) => {
        e.preventDefault();
        setError(null);
        setNote(null);
        setBusy(true);
        const r = await sendJson<{ message: { status: string; block_reason: string | null } }>(
          '/api/v1/cemetery/messages',
          'POST',
          {
            conversationId,
            body,
            idempotencyKey: `staff-${conversationId}-${Date.now()}`,
          },
        );
        setBusy(false);
        if (!r.ok || !r.data) return setError(r.message);
        if (r.data.message.status === 'blocked')
          setNote(`Not sent: ${r.data.message.block_reason}`);
        setBody('');
        router.refresh();
      }}
      className="space-y-2"
    >
      <ErrorBox message={error} />
      {note ? <p className="text-xs text-destructive">{note}</p> : null}
      <textarea
        required
        rows={3}
        value={body}
        onChange={(e) => setBody(e.target.value)}
        className={inputClass}
        placeholder="Reply…"
      />
      <Button type="submit" size="sm" disabled={busy}>
        {busy ? 'Queuing…' : 'Send reply'}
      </Button>
    </form>
  );
}

export function ConversationControls({
  conversationId,
  state,
  language,
}: {
  conversationId: string;
  state: string;
  language: string;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const set = async (patch: Record<string, string>) => {
    setBusy(true);
    await sendJson(`/api/v1/cemetery/conversations/${conversationId}`, 'PATCH', patch);
    setBusy(false);
    router.refresh();
  };
  return (
    <div className="flex flex-wrap gap-2">
      {state !== 'handover' ? (
        <Button size="sm" disabled={busy} onClick={() => set({ state: 'handover' })}>
          Take over
        </Button>
      ) : (
        <Button
          size="sm"
          variant="secondary"
          disabled={busy}
          onClick={() => set({ state: 'assistant' })}
        >
          Hand back to assistant
        </Button>
      )}
      {state !== 'closed' ? (
        <Button
          size="sm"
          variant="secondary"
          disabled={busy}
          onClick={() => set({ state: 'closed' })}
        >
          Close
        </Button>
      ) : null}
      <Button
        size="sm"
        variant="secondary"
        disabled={busy}
        onClick={() => set({ language: language === 'zu' ? 'en' : 'zu' })}
      >
        Language: {language === 'zu' ? 'isiZulu' : 'English'} (switch)
      </Button>
    </div>
  );
}

export function MessagingSettingsForm({
  initial,
}: {
  initial: {
    smsProvider: string;
    smsSenderId: string;
    smsSecretRef: string;
    whatsappProvider: string;
    whatsappPhoneNumberId: string;
    whatsappDisplayNumber: string;
    whatsappSecretRef: string;
    quietHoursStart: string;
    quietHoursEnd: string;
    assistantEnabled: boolean;
  };
}) {
  const router = useRouter();
  const [s, setS] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const set = (k: keyof typeof s, v: string | boolean) => setS((x) => ({ ...x, [k]: v }));
  return (
    <form
      onSubmit={async (e) => {
        e.preventDefault();
        setError(null);
        setSaved(false);
        const r = await sendJson('/api/v1/cemetery/messaging/settings', 'PUT', {
          ...s,
          smsSenderId: s.smsSenderId || null,
          smsSecretRef: s.smsSecretRef || null,
          whatsappPhoneNumberId: s.whatsappPhoneNumberId || null,
          whatsappDisplayNumber: s.whatsappDisplayNumber || null,
          whatsappSecretRef: s.whatsappSecretRef || null,
        });
        if (!r.ok) return setError(r.message);
        setSaved(true);
        router.refresh();
      }}
      className="space-y-3"
    >
      <ErrorBox message={error} />
      <div className="grid gap-3 sm:grid-cols-3">
        <Field
          label="SMS provider"
          hint="Mock sends nothing; real providers are blocked until verified"
        >
          <select
            value={s.smsProvider}
            onChange={(e) => set('smsProvider', e.target.value)}
            className={inputClass}
          >
            <option value="mock">Mock (test)</option>
            <option value="smsportal">SMSPortal</option>
            <option value="clickatell">Clickatell</option>
            <option value="bulksms">BulkSMS</option>
          </select>
        </Field>
        <Field label="SMS sender id">
          <input
            value={s.smsSenderId}
            onChange={(e) => set('smsSenderId', e.target.value)}
            className={inputClass}
          />
        </Field>
        <Field label="SMS secret name" hint="Name of the server secret, never the secret">
          <input
            value={s.smsSecretRef}
            onChange={(e) => set('smsSecretRef', e.target.value.toUpperCase())}
            className={inputClass}
          />
        </Field>
        <Field label="WhatsApp provider">
          <select
            value={s.whatsappProvider}
            onChange={(e) => set('whatsappProvider', e.target.value)}
            className={inputClass}
          >
            <option value="mock">Mock (test)</option>
            <option value="meta_cloud">Meta WhatsApp Cloud API</option>
          </select>
        </Field>
        <Field label="WhatsApp phone-number id">
          <input
            value={s.whatsappPhoneNumberId}
            onChange={(e) => set('whatsappPhoneNumberId', e.target.value)}
            className={inputClass}
          />
        </Field>
        <Field label="WhatsApp number shown to customers">
          <input
            value={s.whatsappDisplayNumber}
            onChange={(e) => set('whatsappDisplayNumber', e.target.value)}
            placeholder="+27…"
            className={inputClass}
          />
        </Field>
        <Field label="WhatsApp secret name">
          <input
            value={s.whatsappSecretRef}
            onChange={(e) => set('whatsappSecretRef', e.target.value.toUpperCase())}
            className={inputClass}
          />
        </Field>
        <Field label="Quiet hours from">
          <input
            type="time"
            value={s.quietHoursStart.slice(0, 5)}
            onChange={(e) => set('quietHoursStart', e.target.value)}
            className={inputClass}
          />
        </Field>
        <Field label="Quiet hours until">
          <input
            type="time"
            value={s.quietHoursEnd.slice(0, 5)}
            onChange={(e) => set('quietHoursEnd', e.target.value)}
            className={inputClass}
          />
        </Field>
      </div>
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={s.assistantEnabled}
          onChange={(e) => set('assistantEnabled', e.target.checked)}
        />
        Let the assistant answer customer messages (prices, quotes, free dates, maintenance,
        enquiries and booking requests for staff to approve; balances and graves only after the
        customer verifies with a grave they hold; staff on request)
      </label>
      <div className="flex items-center gap-3">
        <Button type="submit" size="sm">
          Save
        </Button>
        {saved ? <span className="text-xs text-muted-foreground">Saved.</span> : null}
      </div>
    </form>
  );
}

export function TemplateEditor({
  templates,
}: {
  templates: { key: string; channel: string; language: string; body: string }[];
}) {
  const router = useRouter();
  const [key, setKey] = useState('payment_reminder');
  const [channel, setChannel] = useState('sms');
  const [language, setLanguage] = useState('en');
  const current = templates.find(
    (t) => t.key === key && t.channel === channel && t.language === language,
  );
  const [body, setBody] = useState(current?.body ?? '');
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const load = (k: string, c: string, l: string) =>
    setBody(templates.find((t) => t.key === k && t.channel === c && t.language === l)?.body ?? '');
  return (
    <form
      onSubmit={async (e) => {
        e.preventDefault();
        setError(null);
        setSaved(false);
        const r = await sendJson('/api/v1/cemetery/messaging/templates', 'PUT', {
          key,
          channel,
          language,
          body,
          active: true,
        });
        if (!r.ok) return setError(r.message);
        setSaved(true);
        router.refresh();
      }}
      className="space-y-3"
    >
      <ErrorBox message={error} />
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="Message">
          <select
            value={key}
            onChange={(e) => {
              setKey(e.target.value);
              load(e.target.value, channel, language);
            }}
            className={inputClass}
          >
            <option value="payment_reminder">Payment reminder</option>
            <option value="booking_reminder">Burial reminder (day before)</option>
            <option value="remembrance">Remembrance (anniversary)</option>
            <option value="post_burial_survey">Post-burial follow-up</option>
            <option value="birthday">Birthday</option>
          </select>
        </Field>
        <Field label="Channel">
          <select
            value={channel}
            onChange={(e) => {
              setChannel(e.target.value);
              load(key, e.target.value, language);
            }}
            className={inputClass}
          >
            <option value="sms">SMS</option>
            <option value="whatsapp">WhatsApp</option>
          </select>
        </Field>
        <Field label="Language">
          <select
            value={language}
            onChange={(e) => {
              setLanguage(e.target.value);
              load(key, channel, e.target.value);
            }}
            className={inputClass}
          >
            <option value="en">English</option>
            <option value="zu">isiZulu</option>
          </select>
        </Field>
      </div>
      <Field
        label="Wording"
        hint="Placeholders: {{organisation}} {{number}} {{amount}} {{due}} {{deceased}} {{time}} {{reference}}. Leave empty to use the built-in default."
      >
        <textarea
          rows={3}
          required
          value={body}
          onChange={(e) => setBody(e.target.value)}
          className={inputClass}
        />
      </Field>
      <div className="flex items-center gap-3">
        <Button type="submit" size="sm">
          Save wording
        </Button>
        {saved ? <span className="text-xs text-muted-foreground">Saved.</span> : null}
      </div>
    </form>
  );
}
