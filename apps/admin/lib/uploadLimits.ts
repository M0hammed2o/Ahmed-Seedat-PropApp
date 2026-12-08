import { NextResponse } from 'next/server';

// TD-116 (interim). `proxy.ts` matches every route, so Next.js buffers at most
// `experimental.proxyClientMaxBodySize` of each request body (10 MB by default, not configured in
// next.config.ts) and silently truncates the rest before a route handler runs. A larger upload then fails
// with a misleading "not multipart" error, whatever limit the route itself declares. Until uploads move off
// the request body (direct-to-storage, see TECHNICAL_DEBT_REGISTER.md TD-116), every upload route:
//   - refuses a request whose declared Content-Length exceeds what Next delivers, before reading it, with a
//     clear message (these requests already failed; nothing that works today is refused), and
//   - caps the file itself at the same 10 MiB. A file whose body (file plus multipart envelope) still fits is
//     delivered whole and accepted, exactly as before; one whose body does not fit is caught by the check above.
//     (Independent review, 2026-12-08: a lower file cap refused files of 10.0-10.48 MB that worked before.)

/** Next's default `proxyClientMaxBodySize`: the most of a request body a route handler can receive. */
export const MAX_REQUEST_BODY_BYTES = 10 * 1024 * 1024;

/** The largest file an upload route accepts; the envelope is accounted for by the body check. */
export const MAX_UPLOAD_FILE_BYTES = MAX_REQUEST_BODY_BYTES;

export const MAX_UPLOAD_FILE_LABEL = '10 MB';

/**
 * A 413 response when the request declares a body larger than Next will deliver, otherwise null. Requests
 * without a Content-Length (chunked) are left to the route's own parsing, which reports them as unreadable.
 */
export function isOversizedUpload(request: Request): boolean {
  const declared = Number(request.headers.get('content-length'));
  return Number.isFinite(declared) && declared > MAX_REQUEST_BODY_BYTES;
}

export function oversizedUploadResponse(request: Request): NextResponse | null {
  if (!isOversizedUpload(request)) return null;
  return NextResponse.json(
    {
      error: {
        code: 'file_too_large',
        message: `This upload is larger than ${MAX_UPLOAD_FILE_LABEL}, the current maximum file size.`,
      },
    },
    { status: 413 },
  );
}
