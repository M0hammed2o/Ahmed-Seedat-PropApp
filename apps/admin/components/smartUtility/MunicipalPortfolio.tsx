'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { Panel } from '@/components/ui/Panel';
import { api, Badge, errorClass, errorMessage, fmtRand, Stat } from './shared';

// Portfolio view of municipal reconciliation (migration 223). Confirmed credit, unapplied payments,
// estimates and agreed-but-missing credits are separate totals and are never added together.

interface Row {
  id: string;
  propertyId: string;
  propertyName: string;
  municipality: string;
  accountNumberMasked: string;
  latestPeriodEnd: string | null;
  latestClosingBalance: string | null;
  awaitingReview: number;
  confirmedCreditCents: number;
  unappliedPaymentCents: number;
  estimatedOverchargeCents: number;
  refundDueCents: number;
  suspectedErrors: number;
  openFindings: number;
  openDisputes: number;
}

interface Totals {
  confirmedCreditCents: number;
  unappliedPaymentCents: number;
  estimatedOverchargeCents: number;
  refundDueCents: number;
  suspectedErrors: number;
  awaitingReview: number;
  openDisputes: number;
}

const r = (c: number) => fmtRand(c / 100);

export function MunicipalPortfolio() {
  const [data, setData] = useState<{ accounts: Row[]; totals: Totals | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    void api('/api/v1/utilities/municipal', 'GET').then((res) => {
      if (!res.ok) setError(errorMessage(res.data, 'Could not load municipal accounts.'));
      else setData(res.data);
    });
  }, []);
  if (error) return <div className={errorClass}>{error}</div>;
  if (!data || data.accounts.length === 0) return null;
  const t = data.totals!;
  return (
    <Panel
      title="Municipal accounts"
      description="From confirmed municipal statements and your recorded payments. Only “confirmed credit” is money the municipality itself shows; the rest are items to follow up."
    >
      <div className="mb-4 grid grid-cols-2 gap-2 md:grid-cols-3 lg:grid-cols-6">
        <Stat label="Confirmed credit" value={r(t.confirmedCreditCents)} />
        <Stat label="Payments not applied" value={r(t.unappliedPaymentCents)} />
        <Stat
          label="Estimated overcharges"
          value={r(t.estimatedOverchargeCents)}
          hint="Estimates, not credit"
        />
        <Stat label="Agreed credit outstanding" value={r(t.refundDueCents)} />
        <Stat label="To investigate" value={String(t.suspectedErrors)} />
        <Stat
          label="Statements to review"
          value={String(t.awaitingReview)}
          hint={`${t.openDisputes} open dispute(s)`}
        />
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-xs text-muted-foreground">
              <th className="py-1">Property</th>
              <th>Account</th>
              <th>Latest balance</th>
              <th>Credit</th>
              <th>Follow-up</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {data.accounts.map((a) => (
              <tr key={a.id} className="border-t border-light-border dark:border-dark-border">
                <td className="py-1">{a.propertyName}</td>
                <td className="text-xs">
                  {a.municipality} {a.accountNumberMasked}
                </td>
                <td>
                  {a.latestClosingBalance === null ? '—' : fmtRand(Number(a.latestClosingBalance))}
                  <div className="text-[11px] text-muted-foreground">
                    {a.latestPeriodEnd ?? 'no confirmed statement'}
                  </div>
                </td>
                <td>
                  {a.confirmedCreditCents ? (
                    <Badge tone="good">{r(a.confirmedCreditCents)}</Badge>
                  ) : (
                    '—'
                  )}
                </td>
                <td className="space-x-1 text-xs">
                  {a.unappliedPaymentCents ? (
                    <Badge tone="warn">{r(a.unappliedPaymentCents)} not applied</Badge>
                  ) : null}
                  {a.estimatedOverchargeCents ? (
                    <Badge tone="warn">~{r(a.estimatedOverchargeCents)} estimated</Badge>
                  ) : null}
                  {a.refundDueCents ? (
                    <Badge tone="bad">{r(a.refundDueCents)} agreed, missing</Badge>
                  ) : null}
                  {a.suspectedErrors ? (
                    <Badge tone="neutral">{a.suspectedErrors} to investigate</Badge>
                  ) : null}
                  {a.awaitingReview ? (
                    <Badge tone="neutral">{a.awaitingReview} to review</Badge>
                  ) : null}
                  {!a.openFindings && !a.awaitingReview ? (
                    <span className="text-muted-foreground">Nothing open</span>
                  ) : null}
                </td>
                <td>
                  <Link
                    className="text-xs underline"
                    href={`/properties/${a.propertyId}?tab=Utilities#municipal-reconciliation`}
                  >
                    Open
                  </Link>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Panel>
  );
}
