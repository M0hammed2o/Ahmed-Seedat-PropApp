'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/Button';
import { ErrorBox, Field, inputClass, sendJson } from '@/components/cemetery/formBits';

/** Verified grave locations (migration 215): verify survey coordinates and decide whether holders see them. */
export function LocationVerification({
  cemeteryId,
  surveyCount,
  verifiedCount,
  unverifiedSurveyRefs,
  otherSourceCount,
  publish,
}: {
  cemeteryId: string;
  surveyCount: number;
  verifiedCount: number;
  unverifiedSurveyRefs: string[];
  otherSourceCount: number;
  publish: boolean;
}) {
  const router = useRouter();
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function verify() {
    setBusy(true);
    setError(null);
    setMessage(null);
    const r = await sendJson<{ result: { verified: number } }>(
      `/api/v1/cemetery/cemeteries/${cemeteryId}/location-verification`,
      'POST',
      { references: unverifiedSurveyRefs.slice(0, 5000), note },
    );
    setBusy(false);
    if (!r.ok) return setError(r.message ?? 'The locations were not verified.');
    setMessage(`Verified ${r.data?.result.verified ?? 0} grave location(s).`);
    setNote('');
    router.refresh();
  }

  async function setPublishing(next: boolean) {
    setBusy(true);
    setError(null);
    setMessage(null);
    const r = await sendJson(
      `/api/v1/cemetery/cemeteries/${cemeteryId}/location-publishing`,
      'PUT',
      {
        publish: next,
      },
    );
    setBusy(false);
    if (!r.ok) return setError(r.message ?? 'The setting was not saved.');
    setMessage(
      next
        ? 'Holders now see the verified location of their grave.'
        : 'Locations are hidden from holders.',
    );
    router.refresh();
  }

  return (
    <div className="space-y-3 text-sm" data-testid="location-verification">
      <ErrorBox message={error} />
      {message ? <p role="status">{message}</p> : null}
      <p>
        {surveyCount} grave(s) have survey coordinates; {verifiedCount} verified.
        {otherSourceCount > 0
          ? ` ${otherSourceCount} have drone, phone or manual coordinates, which cannot be verified or shown to customers.`
          : ''}
      </p>
      {unverifiedSurveyRefs.length > 0 ? (
        <div className="flex flex-wrap items-end gap-3">
          <Field label="Survey reference or note (kept in the record)">
            <input
              value={note}
              onChange={(e) => setNote(e.target.value)}
              className={inputClass}
              maxLength={500}
            />
          </Field>
          <Button type="button" size="sm" disabled={busy || !note.trim()} onClick={verify}>
            Verify {unverifiedSurveyRefs.length} survey location(s)
          </Button>
        </div>
      ) : null}
      <div className="flex flex-wrap items-center gap-3">
        <span>
          Customer portal: {publish ? 'showing verified locations' : 'not showing locations'}.
        </span>
        <Button
          type="button"
          size="sm"
          variant="secondary"
          disabled={busy}
          onClick={() => setPublishing(!publish)}
        >
          {publish ? 'Stop showing locations' : 'Show verified locations to holders'}
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">
        Only verify coordinates from a professional survey that you have checked. Moving a
        coordinate removes its verification. Fictional or demonstration coordinates must never be
        verified.
      </p>
    </div>
  );
}
