import { inflateRawSync } from 'node:zlib';
import { ScrapeError } from '../guard/errors.js';

// A small read-only ZIP reader for Office files (.docx and .xlsx are
// ZIP archives of XML parts). It exists so file parsing needs no extra
// dependency, and so the limits are PageGlean's own: an uploaded file
// is untrusted input, and a ZIP can expand far past its uploaded size.
// Every entry is checked before it is inflated: entry count, declared
// uncompressed size per entry and in total, and the expansion ratio.
// The inflated bytes are then checked against the declared size and
// the entry's CRC, so a header that lies about its size is caught by
// the size check even when the ratio check passed on the lie.
//
// Only the two compression methods Office files use are read: stored
// (0) and deflate (8). Encrypted entries and ZIP64 archives are
// refused by name rather than half read.

export interface ZipLimits {
  maxEntries: number;
  maxEntryBytes: number;
  maxTotalBytes: number;
  // The most an entry may expand relative to its compressed size,
  // once it is big enough for the ratio to mean anything.
  maxRatio: number;
}

export const DEFAULT_ZIP_LIMITS: ZipLimits = {
  maxEntries: 2000,
  maxEntryBytes: 32 * 1024 * 1024,
  maxTotalBytes: 64 * 1024 * 1024,
  maxRatio: 200,
};

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc = (CRC_TABLE[(crc ^ byte) & 0xff] as number) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function fail(message: string): ScrapeError {
  return new ScrapeError('PARSE_FAILED', message, 422);
}

// Reads a ZIP archive into a map of entry name to bytes. Directory
// entries are skipped. Entry names with backslashes are normalised to
// forward slashes, the form Office part names use. A name that tries
// to climb out of the archive ("../") is refused: nothing here writes
// to disk, but a part name like that is not an Office file.
export function readZip(data: Buffer, limits: ZipLimits = DEFAULT_ZIP_LIMITS): Map<string, Buffer> {
  // The end of central directory record sits in the last 64 KB plus
  // its own 22 bytes, after an optional archive comment.
  const searchFrom = Math.max(0, data.length - (65536 + 22));
  let eocd = -1;
  for (let i = data.length - 22; i >= searchFrom; i -= 1) {
    if (data.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd === -1) {
    throw fail('The file looks like a ZIP-based Office file but its archive directory could not be found. The file may be damaged.');
  }
  const entryCount = data.readUInt16LE(eocd + 10);
  const directorySize = data.readUInt32LE(eocd + 12);
  const directoryOffset = data.readUInt32LE(eocd + 16);
  if (entryCount === 0xffff || directorySize === 0xffffffff || directoryOffset === 0xffffffff) {
    throw fail('This ZIP archive uses ZIP64, which PageGlean does not read. Save the document in a current Office format and send it again.');
  }
  if (entryCount > limits.maxEntries) {
    throw fail(`The archive holds ${entryCount} entries, more than the limit of ${limits.maxEntries}. PageGlean will not open it.`);
  }
  if (directoryOffset + directorySize > data.length) {
    throw fail('The archive directory points past the end of the file. The file may be damaged.');
  }

  const entries = new Map<string, Buffer>();
  let totalBytes = 0;
  let cursor = directoryOffset;
  for (let index = 0; index < entryCount; index += 1) {
    if (cursor + 46 > data.length || data.readUInt32LE(cursor) !== 0x02014b50) {
      throw fail('The archive directory is damaged, so the file could not be read.');
    }
    const flags = data.readUInt16LE(cursor + 8);
    const method = data.readUInt16LE(cursor + 10);
    const expectedCrc = data.readUInt32LE(cursor + 16);
    const compressedSize = data.readUInt32LE(cursor + 20);
    const uncompressedSize = data.readUInt32LE(cursor + 24);
    const nameLength = data.readUInt16LE(cursor + 28);
    const extraLength = data.readUInt16LE(cursor + 30);
    const commentLength = data.readUInt16LE(cursor + 32);
    const localOffset = data.readUInt32LE(cursor + 42);
    const rawName = data.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8');
    cursor += 46 + nameLength + extraLength + commentLength;

    const name = rawName.replace(/\\/g, '/');
    if (name.endsWith('/')) continue;
    if (name.startsWith('/') || name.split('/').includes('..')) {
      throw fail('The archive holds an entry whose name climbs outside the archive, so PageGlean will not open it.');
    }
    if (flags & 0x1) {
      throw fail('The archive is encrypted. PageGlean does not ask for archive passwords; send an unencrypted copy.');
    }
    if (method !== 0 && method !== 8) {
      throw fail(`The archive uses compression method ${method}, which PageGlean does not read. Office files use stored or deflate entries.`);
    }
    if (uncompressedSize > limits.maxEntryBytes) {
      throw fail(`One part of the file expands to ${uncompressedSize} bytes, more than the limit of ${limits.maxEntryBytes}. PageGlean will not open it.`);
    }
    totalBytes += uncompressedSize;
    if (totalBytes > limits.maxTotalBytes) {
      throw fail(`The file expands to more than ${limits.maxTotalBytes} bytes in total. PageGlean will not open it.`);
    }
    if (uncompressedSize > 1024 * 1024 && compressedSize > 0 && uncompressedSize / compressedSize > limits.maxRatio) {
      throw fail('One part of the file expands at a ratio PageGlean treats as a zip bomb, so the file was not opened.');
    }

    // The local header repeats the name and may carry its own extra
    // field, so the data start is read from it, not assumed.
    if (localOffset + 30 > data.length || data.readUInt32LE(localOffset) !== 0x04034b50) {
      throw fail('The archive is damaged: an entry header could not be found.');
    }
    const localNameLength = data.readUInt16LE(localOffset + 26);
    const localExtraLength = data.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > data.length) {
      throw fail('The archive is damaged: an entry runs past the end of the file.');
    }
    const compressed = data.subarray(dataStart, dataEnd);
    let bytes: Buffer;
    try {
      bytes = method === 0 ? Buffer.from(compressed) : inflateRawSync(compressed, { maxOutputLength: limits.maxEntryBytes });
    } catch {
      throw fail('A part of the file could not be decompressed. The file may be damaged, or a part expands past the size limit.');
    }
    if (bytes.length !== uncompressedSize) {
      throw fail('A part of the file decompressed to a different size than its header declares, so the file was not trusted.');
    }
    if (crc32(bytes) !== expectedCrc) {
      throw fail('A part of the file failed its checksum, so the file was not trusted.');
    }
    entries.set(name, bytes);
  }
  return entries;
}

export function isZip(data: Buffer): boolean {
  return data.length >= 4 && data.readUInt32LE(0) === 0x04034b50;
}
