import { describe, expect, it } from 'vitest';
import {
  MAX_REQUEST_BODY_BYTES,
  MAX_UPLOAD_FILE_BYTES,
  isOversizedUpload,
  oversizedUploadResponse,
} from '../uploadLimits';

// TD-116 (interim): Next delivers at most 10 MiB of a body through proxy.ts; a larger upload must get a clear
// 413 before the route tries to parse a truncated body.
function request(contentLength?: string) {
  return new Request('http://localhost/api/v1/documents', {
    method: 'POST',
    headers: contentLength === undefined ? {} : { 'content-length': contentLength },
  });
}

describe('oversizedUploadResponse', () => {
  it('refuses a declared body larger than Next delivers, with a clear message', async () => {
    const res = oversizedUploadResponse(request(String(MAX_REQUEST_BODY_BYTES + 1)));
    expect(res?.status).toBe(413);
    expect(await res!.json()).toEqual({
      error: {
        code: 'file_too_large',
        message: 'This upload is larger than 10 MB, the current maximum file size.',
      },
    });
  });

  it('lets through a body at the limit, an absent length and a malformed one', () => {
    expect(oversizedUploadResponse(request(String(MAX_REQUEST_BODY_BYTES)))).toBeNull();
    expect(oversizedUploadResponse(request())).toBeNull();
    expect(oversizedUploadResponse(request('abc'))).toBeNull();
  });

  it('refuses nothing that Next delivers whole (independent review, 2026-12-08)', () => {
    // Next truncates only when more than MAX_REQUEST_BODY_BYTES arrive, so any body at or under it is complete;
    // the file cap must not be lower than that, or files that used to work (10.0-10.48 MB) would be refused.
    expect(MAX_REQUEST_BODY_BYTES).toBe(10 * 1024 * 1024);
    expect(MAX_UPLOAD_FILE_BYTES).toBe(MAX_REQUEST_BODY_BYTES);
    expect(isOversizedUpload(request(String(10_485_000 + 621)))).toBe(false);
    expect(isOversizedUpload(request(String(MAX_REQUEST_BODY_BYTES + 1)))).toBe(true);
  });
});
