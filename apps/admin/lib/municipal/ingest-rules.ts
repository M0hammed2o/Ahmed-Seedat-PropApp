// Pure ingestion rules (no I/O), shared by ingest.ts and unit tests.

export type IngestFailureReason =
  | 'unsupported_type'
  | 'content_mismatch'
  | 'too_large'
  | 'scan_refused'
  | 'scan_unavailable'
  | 'storage_failed'
  | 'insert_failed';

/** Failures worth retrying later (a service was down), as opposed to a file that will never be accepted. */
export function isTransientIngestFailure(reason: IngestFailureReason): boolean {
  return reason === 'scan_unavailable' || reason === 'storage_failed' || reason === 'insert_failed';
}

/**
 * The file's first bytes must match the declared type. A renamed executable or HTML page declared as
 * application/pdf is refused before it reaches the scanner, storage or OCR.
 */
export function contentMatchesType(bytes: Uint8Array, mimeType: string): boolean {
  const starts = (sig: number[]) =>
    bytes.length >= sig.length && sig.every((b, i) => bytes[i] === b);
  switch (mimeType) {
    case 'application/pdf':
      // "%PDF-" within the first 1 KB (some generators prepend a few bytes, which readers accept).
      return Buffer.from(bytes.subarray(0, 1024)).toString('latin1').includes('%PDF-');
    case 'image/png':
      return starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    case 'image/jpeg':
      return starts([0xff, 0xd8, 0xff]);
    default:
      return false;
  }
}
