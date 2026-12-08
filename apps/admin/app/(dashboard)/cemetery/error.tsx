'use client';

import Link from 'next/link';
import { useEffect } from 'react';

/** Error boundary for the cemetery screens: keeps the app shell and navigation, explains, and offers a retry. */
export default function CemeteryError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error('[cemetery] page error', error);
  }, [error]);

  return (
    <div role="alert" className="panel mx-auto max-w-md space-y-3 p-6 text-center">
      <h1 className="font-display text-lg font-bold text-foreground">
        This cemetery screen could not load
      </h1>
      <p className="text-sm text-muted-foreground">
        Nothing was changed. Try again; if it keeps happening, note the time and contact support
        {error.digest ? ` (reference ${error.digest})` : ''}.
      </p>
      <div className="flex justify-center gap-3">
        <button
          type="button"
          onClick={reset}
          className="inline-flex h-9 items-center rounded-xl bg-primary px-4 text-[13px] font-semibold text-primary-foreground"
        >
          Try again
        </button>
        <Link
          href="/cemetery/operations"
          className="inline-flex h-9 items-center rounded-xl border border-border px-4 text-[13px] font-medium text-foreground"
        >
          Cemetery operations
        </Link>
      </div>
    </div>
  );
}
