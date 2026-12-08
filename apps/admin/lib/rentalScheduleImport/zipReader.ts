// Bounded, read-only ZIP reader for uploaded .xlsx workbooks (TD-103).
//
// Why not pizzip/JSZip here: they inflate an entry in one go and trust the sizes the archive
// declares, so a 5 MB upload whose entries lie about their size can still expand to whatever
// fits in memory (a "zip bomb"). This reader parses the central directory itself and inflates
// with Node's built-in zlib using `maxOutputLength`, so zlib stops producing output the moment
// a per-entry or per-workbook byte budget is exceeded -- the limit is enforced by the inflater,
// not by a size field the uploader controls. The inflated length and CRC-32 must then match the
// central directory, so an archive that lies about either is rejected.
//
// Deliberately unsupported (an Excel .xlsx never needs them): ZIP64, multi-disk archives,
// encryption, and compression methods other than stored (0) and deflate (8). Nothing is ever
// written to disk, so entry names are only lookup keys; duplicates are rejected as ambiguous.

import { inflateRawSync } from 'node:zlib';

export const ZIP_LIMITS = {
  /** Entries in the central directory. A typical workbook has 10-40. */
  maxEntries: 500,
  /** Inflated bytes of any single entry. */
  maxEntryBytes: 8 * 1024 * 1024,
  /** Inflated bytes of all entries read from one archive, together. */
  maxTotalBytes: 32 * 1024 * 1024,
  maxNameBytes: 1024,
} as const;

export type ZipErrorCode =
  | 'not_a_zip'
  | 'unsupported_archive'
  | 'encrypted_archive'
  | 'too_many_entries'
  | 'part_too_large'
  | 'workbook_too_large'
  | 'malformed_archive';

export class ZipReadError extends Error {
  constructor(
    message: string,
    readonly code: ZipErrorCode,
  ) {
    super(message);
    this.name = 'ZipReadError';
  }
}

interface ZipEntry {
  name: string;
  method: number;
  flags: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const SIG_EOCD64_LOCATOR = 0x07064b50;

let crcTable: Uint32Array | null = null;
function crc32(data: Uint8Array): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) crc = crcTable[(crc ^ data[i]!) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

export class BoundedZip {
  private readonly buf: Buffer;
  private readonly entries = new Map<string, ZipEntry>();
  private inflatedTotal = 0;

  constructor(data: ArrayBuffer | Uint8Array | Buffer) {
    this.buf = Buffer.isBuffer(data)
      ? data
      : data instanceof Uint8Array
        ? Buffer.from(data.buffer, data.byteOffset, data.byteLength)
        : Buffer.from(data);
    this.readCentralDirectory();
  }

  /** Names of every entry, in central-directory order. */
  names(): string[] {
    return [...this.entries.keys()];
  }

  has(name: string): boolean {
    return this.entries.has(name);
  }

  /** Total inflated bytes read so far (for tests and diagnostics). */
  get bytesInflated(): number {
    return this.inflatedTotal;
  }

  private fail(message: string, code: ZipErrorCode = 'malformed_archive'): never {
    throw new ZipReadError(message, code);
  }

  private u16(offset: number): number {
    if (offset < 0 || offset + 2 > this.buf.length) this.fail('Truncated archive');
    return this.buf.readUInt16LE(offset);
  }

  private u32(offset: number): number {
    if (offset < 0 || offset + 4 > this.buf.length) this.fail('Truncated archive');
    return this.buf.readUInt32LE(offset);
  }

  private readCentralDirectory(): void {
    const buf = this.buf;
    if (buf.length < 22 || buf.readUInt32LE(0) !== SIG_LOCAL) {
      this.fail('The file is not a valid .xlsx workbook', 'not_a_zip');
    }
    // End-of-central-directory record: within the last 22 + 65,535 (max comment) bytes.
    let eocd = -1;
    for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
      if (buf.readUInt32LE(i) === SIG_EOCD) {
        eocd = i;
        break;
      }
    }
    if (eocd < 0) this.fail('The file is not a valid .xlsx workbook', 'not_a_zip');
    if (eocd >= 20 && buf.readUInt32LE(eocd - 20) === SIG_EOCD64_LOCATOR) {
      this.fail('ZIP64 archives are not supported', 'unsupported_archive');
    }
    const disk = this.u16(eocd + 4);
    const cdDisk = this.u16(eocd + 6);
    const entriesOnDisk = this.u16(eocd + 8);
    const totalEntries = this.u16(eocd + 10);
    const cdSize = this.u32(eocd + 12);
    const cdOffset = this.u32(eocd + 16);
    if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
      this.fail('ZIP64 archives are not supported', 'unsupported_archive');
    }
    if (disk !== 0 || cdDisk !== 0 || entriesOnDisk !== totalEntries) {
      this.fail('Multi-part archives are not supported', 'unsupported_archive');
    }
    if (totalEntries > ZIP_LIMITS.maxEntries) {
      this.fail('The workbook contains too many parts', 'too_many_entries');
    }
    if (cdOffset + cdSize > eocd) this.fail('Corrupt central directory');

    const decoder = new TextDecoder('utf-8', { fatal: false });
    let p = cdOffset;
    for (let i = 0; i < totalEntries; i++) {
      if (p + 46 > cdOffset + cdSize || this.u32(p) !== SIG_CENTRAL) {
        this.fail('Corrupt central directory');
      }
      const flags = this.u16(p + 8);
      const method = this.u16(p + 10);
      const crc = this.u32(p + 16);
      const compressedSize = this.u32(p + 20);
      const uncompressedSize = this.u32(p + 24);
      const nameLen = this.u16(p + 28);
      const extraLen = this.u16(p + 30);
      const commentLen = this.u16(p + 32);
      const localHeaderOffset = this.u32(p + 42);
      const recordEnd = p + 46 + nameLen + extraLen + commentLen;
      if (recordEnd > cdOffset + cdSize) this.fail('Corrupt central directory');
      if (nameLen === 0 || nameLen > ZIP_LIMITS.maxNameBytes) this.fail('Invalid part name');
      if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff) {
        this.fail('ZIP64 archives are not supported', 'unsupported_archive');
      }
      if (flags & 0x0001 || flags & 0x0040) {
        this.fail('Encrypted workbooks are not supported', 'encrypted_archive');
      }
      if (method !== 0 && method !== 8) {
        this.fail('The workbook uses an unsupported compression method', 'unsupported_archive');
      }
      const name = decoder.decode(buf.subarray(p + 46, p + 46 + nameLen));
      if (name.includes('\0')) this.fail('Invalid part name');
      if (this.entries.has(name)) this.fail('The workbook contains duplicate parts');
      if (localHeaderOffset >= cdOffset) this.fail('Corrupt central directory');
      this.entries.set(name, {
        name,
        method,
        flags,
        crc32: crc,
        compressedSize,
        uncompressedSize,
        localHeaderOffset,
      });
      p = recordEnd;
    }
  }

  /** Inflates one entry within the per-entry and per-archive budgets. Returns null when the
   *  entry does not exist. */
  read(name: string): Buffer | null {
    const entry = this.entries.get(name);
    if (!entry) return null;
    if (entry.uncompressedSize > ZIP_LIMITS.maxEntryBytes) {
      this.fail(`Workbook part ${name} is too large`, 'part_too_large');
    }
    const remaining = ZIP_LIMITS.maxTotalBytes - this.inflatedTotal;
    if (entry.uncompressedSize > remaining) {
      this.fail('The workbook is too large to read', 'workbook_too_large');
    }
    const lh = entry.localHeaderOffset;
    if (this.u32(lh) !== SIG_LOCAL) this.fail('Corrupt local header');
    const dataStart = lh + 30 + this.u16(lh + 26) + this.u16(lh + 28);
    const dataEnd = dataStart + entry.compressedSize;
    if (dataEnd > this.buf.length) this.fail('Truncated archive');
    const compressed = this.buf.subarray(dataStart, dataEnd);

    let out: Buffer;
    if (entry.method === 0) {
      out = compressed;
    } else {
      // The budget is the smaller of the per-entry and the remaining per-archive allowance, NOT
      // the declared size: zlib refuses to produce more than this however the stream is built.
      const budget = Math.max(1, Math.min(ZIP_LIMITS.maxEntryBytes, remaining));
      try {
        out = inflateRawSync(compressed, { maxOutputLength: budget });
      } catch (e) {
        const code = (e as { code?: string }).code;
        if (code === 'ERR_BUFFER_TOO_LARGE' || e instanceof RangeError) {
          this.fail(
            budget < ZIP_LIMITS.maxEntryBytes
              ? 'The workbook is too large to read'
              : `Workbook part ${name} is too large`,
            budget < ZIP_LIMITS.maxEntryBytes ? 'workbook_too_large' : 'part_too_large',
          );
        }
        this.fail(`Workbook part ${name} is corrupt`);
      }
    }
    if (out.length !== entry.uncompressedSize) {
      this.fail(`Workbook part ${name} does not match its declared size`);
    }
    if (crc32(out) !== entry.crc32) this.fail(`Workbook part ${name} failed its integrity check`);
    this.inflatedTotal += out.length;
    return out;
  }
}
