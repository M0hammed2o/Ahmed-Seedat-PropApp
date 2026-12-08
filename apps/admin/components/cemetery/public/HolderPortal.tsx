'use client';

import { useCallback, useEffect, useState } from 'react';
import { ErrorBox, Field, inputClass, sendJson } from '@/components/cemetery/formBits';
import type { PortalOverview } from '@/lib/cemetery/publicSite';
import { formatDate, formatZar } from '@/lib/cemetery/terms';
import { directionsUrl } from '@/lib/cemetery/locations';

// Rights-holder portal (migration 201). The session lives in an httpOnly cookie set by the verify route; this
// component never sees the token. Test payments are labelled as such everywhere and never change a balance.

type Step = 'loading' | 'start' | 'code' | 'signed_in';

const btn =
  'inline-flex h-10 items-center justify-center rounded-xl bg-primary px-4 text-sm font-semibold text-primary-foreground disabled:opacity-60';

export function HolderPortal({ publicKey }: { publicKey: string }) {
  const [step, setStep] = useState<Step>('loading');
  const [contact, setContact] = useState('');
  const [grave, setGrave] = useState('');
  const [challengeId, setChallengeId] = useState('');
  const [code, setCode] = useState('');
  const [info, setInfo] = useState<string | null>(null);
  const [testCode, setTestCode] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [data, setData] = useState<PortalOverview | null>(null);
  const [payNotice, setPayNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    const res = await fetch(`/api/v1/public/cemetery/portal/overview?key=${publicKey}`, {
      cache: 'no-store',
    });
    if (res.ok) {
      setData((await res.json()) as PortalOverview);
      setStep('signed_in');
    } else {
      setData(null);
      setStep('start');
    }
  }, [publicKey]);

  useEffect(() => {
    void load();
  }, [load]);

  async function start(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const res = await sendJson<{ challengeId: string; message: string; testCode?: string }>(
      '/api/v1/public/cemetery/portal/start',
      'POST',
      { key: publicKey, contact, siteReference: grave },
    );
    setBusy(false);
    if (!res.ok || !res.data) {
      setError(res.message);
      return;
    }
    setChallengeId(res.data.challengeId);
    setInfo(res.data.message);
    setTestCode(res.data.testCode ?? null);
    setStep('code');
  }

  async function verify(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const res = await sendJson('/api/v1/public/cemetery/portal/verify', 'POST', {
      key: publicKey,
      challengeId,
      code,
    });
    setBusy(false);
    if (!res.ok) {
      setError(res.message);
      return;
    }
    setCode('');
    await load();
  }

  async function logout() {
    await sendJson(`/api/v1/public/cemetery/portal/logout?key=${publicKey}`, 'POST');
    setData(null);
    setStep('start');
  }

  async function testPay(invoiceId: string, outcome: 'mock_succeeded' | 'mock_failed') {
    setPayNotice(null);
    const res = await sendJson<{ reference: string; notice: string }>(
      '/api/v1/public/cemetery/portal/mock-pay',
      'POST',
      { key: publicKey, invoiceId, outcome },
    );
    if (!res.ok) {
      if (res.status === 401) setStep('start');
      setPayNotice(res.message);
      return;
    }
    setPayNotice(
      `${res.data?.reference}: ${outcome === 'mock_succeeded' ? 'test payment "succeeded"' : 'test payment "failed"'}. ${res.data?.notice}`,
    );
    await load();
  }

  if (step === 'loading') return <p className="text-sm text-muted-foreground">Loading…</p>;

  if (step === 'start' || step === 'code') {
    return (
      <div className="panel mx-auto max-w-md space-y-4 p-5">
        <h1 className="font-display text-xl font-bold text-foreground">Rights-holder sign-in</h1>
        {step === 'start' ? (
          <form onSubmit={start} className="space-y-3">
            <Field label="Phone number or e-mail address on our records">
              <input
                className={inputClass}
                value={contact}
                onChange={(e) => setContact(e.target.value)}
                autoComplete="username"
                required
              />
            </Field>
            <Field
              label="Reference of a grave you hold"
              hint="As shown on your rights document, e.g. A-012"
            >
              <input
                className={inputClass}
                value={grave}
                onChange={(e) => setGrave(e.target.value)}
                required
              />
            </Field>
            <ErrorBox message={error} />
            <button type="submit" disabled={busy} className={`${btn} w-full`}>
              {busy ? 'Sending…' : 'Send me a code'}
            </button>
          </form>
        ) : (
          <form onSubmit={verify} className="space-y-3">
            <p className="text-sm text-muted-foreground">{info}</p>
            {testCode ? (
              <p className="rounded-md border border-amber-500 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:bg-amber-950 dark:text-amber-200">
                TEST ENVIRONMENT: no message was sent. Your code is{' '}
                <strong className="tabular">{testCode}</strong>.
              </p>
            ) : null}
            <Field label="6-digit code">
              <input
                className={inputClass}
                value={code}
                onChange={(e) => setCode(e.target.value)}
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
                required
              />
            </Field>
            <ErrorBox message={error} />
            <div className="flex gap-2">
              <button type="submit" disabled={busy} className={`${btn} flex-1`}>
                {busy ? 'Checking…' : 'Sign in'}
              </button>
              <button
                type="button"
                className="text-sm text-primary hover:underline"
                onClick={() => setStep('start')}
              >
                Start again
              </button>
            </div>
          </form>
        )}
      </div>
    );
  }

  if (!data) return null;
  return (
    <div className="space-y-5">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="font-display text-xl font-bold text-foreground">
            {data.holder.full_name}
          </h1>
          <p className="text-xs text-muted-foreground">
            {[data.holder.phone, data.holder.email].filter(Boolean).join(' · ')}
          </p>
        </div>
        <button type="button" onClick={logout} className="text-sm text-primary hover:underline">
          Sign out
        </button>
      </header>

      <section className="panel p-0">
        <h2 className="px-5 pt-4 text-sm font-semibold text-foreground">Your graves</h2>
        <ul className="divide-y divide-border">
          {data.graves.map((g) => (
            <li
              key={g.sale_number}
              className="flex flex-wrap justify-between gap-2 px-5 py-2.5 text-sm"
            >
              <span>
                <span className="font-medium text-foreground">{g.site_reference}</span>{' '}
                <span className="text-muted-foreground">
                  {g.cemetery} · {g.section} · {g.site_type}
                </span>
                {g.location ? (
                  <>
                    {' '}
                    <a
                      href={directionsUrl(
                        Number(g.location.latitude),
                        Number(g.location.longitude),
                      )}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-primary hover:underline"
                    >
                      Directions to this grave
                    </a>
                  </>
                ) : null}
              </span>
              <span className="tabular text-xs text-muted-foreground">
                {g.sale_number} ·{' '}
                {Number(g.balance_due) > 0
                  ? `${formatZar(Number(g.balance_due), { cents: true })} still due`
                  : 'paid'}
              </span>
            </li>
          ))}
        </ul>
      </section>

      <section className="panel p-0">
        <h2 className="px-5 pt-4 text-sm font-semibold text-foreground">Invoices</h2>
        {data.invoices.length === 0 ? (
          <p className="px-5 py-3 text-sm text-muted-foreground">No invoices.</p>
        ) : (
          <ul className="divide-y divide-border">
            {data.invoices.map((i) => (
              <li key={i.id} className="space-y-1 px-5 py-2.5 text-sm">
                <div className="flex flex-wrap justify-between gap-2">
                  <span className="font-medium text-foreground">{i.number}</span>
                  <span className="tabular text-xs text-muted-foreground">
                    due {formatDate(i.due_date)} · {formatZar(Number(i.total), { cents: true })} ·{' '}
                    {Number(i.outstanding) > 0
                      ? `${formatZar(Number(i.outstanding), { cents: true })} outstanding`
                      : 'paid'}
                  </span>
                </div>
                {Number(i.outstanding) > 0 && data.online_payments.test_mode ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[11px] font-semibold text-amber-900 dark:bg-amber-950 dark:text-amber-200">
                      TEST MODE
                    </span>
                    <button
                      type="button"
                      className="text-xs text-primary hover:underline"
                      onClick={() => testPay(i.id, 'mock_succeeded')}
                    >
                      Simulate a successful payment
                    </button>
                    <button
                      type="button"
                      className="text-xs text-primary hover:underline"
                      onClick={() => testPay(i.id, 'mock_failed')}
                    >
                      Simulate a failed payment
                    </button>
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        )}
        <p className="border-t border-border px-5 py-2.5 text-[11px] text-muted-foreground">
          Online payment is not available yet. Please pay by EFT using the reference on your
          invoice.
        </p>
        {payNotice ? (
          <p role="status" className="border-t border-border px-5 py-2.5 text-xs text-foreground">
            {payNotice}
          </p>
        ) : null}
      </section>

      <div className="grid gap-5 md:grid-cols-2">
        <section className="panel p-0">
          <h2 className="px-5 pt-4 text-sm font-semibold text-foreground">Payments received</h2>
          {data.payments.length === 0 ? (
            <p className="px-5 py-3 text-sm text-muted-foreground">None recorded.</p>
          ) : (
            <ul className="divide-y divide-border">
              {data.payments.map((p) => (
                <li key={p.receipt} className="flex justify-between gap-2 px-5 py-2 text-sm">
                  <span className="text-foreground">{p.receipt}</span>
                  <span className="tabular text-xs text-muted-foreground">
                    {formatDate(p.date)} · {formatZar(Number(p.amount), { cents: true })}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>
        <section className="panel p-0">
          <h2 className="px-5 pt-4 text-sm font-semibold text-foreground">Rights documents</h2>
          {data.rights_documents.length === 0 ? (
            <p className="px-5 py-3 text-sm text-muted-foreground">None issued yet.</p>
          ) : (
            <ul className="divide-y divide-border">
              {data.rights_documents.map((d) => (
                <li key={d.number} className="flex justify-between gap-2 px-5 py-2 text-sm">
                  <span className="text-foreground">
                    {d.number}{' '}
                    <span className="text-xs text-muted-foreground">
                      ({d.kind}, {d.site_reference})
                    </span>
                  </span>
                  <span className="text-xs text-muted-foreground">{formatDate(d.issued_at)}</span>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>

      {data.test_payments.length > 0 ? (
        <section className="panel p-0">
          <h2 className="px-5 pt-4 text-sm font-semibold text-foreground">
            Test payments (no money moved)
          </h2>
          <ul className="divide-y divide-border">
            {data.test_payments.map((t) => (
              <li
                key={t.reference}
                className="flex flex-wrap justify-between gap-2 px-5 py-2 text-xs text-muted-foreground"
              >
                <span>
                  {t.reference} · {t.invoice_number}
                </span>
                <span>
                  {formatZar(Number(t.amount), { cents: true })} · simulated{' '}
                  {t.outcome === 'mock_succeeded' ? 'success' : 'failure'}
                </span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {data.burials ? (
        <section className="panel p-0">
          <h2 className="px-5 pt-4 text-sm font-semibold text-foreground">Burials</h2>
          <ul className="divide-y divide-border">
            {data.burials.map((b, i) => (
              <li key={i} className="flex justify-between gap-2 px-5 py-2 text-sm">
                <span className="text-foreground">{b.deceased_name}</span>
                <span className="text-xs text-muted-foreground">
                  {b.site_reference} · {formatDate(b.burial_date)}
                </span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}
